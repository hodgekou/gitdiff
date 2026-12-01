// Pure in-app update state machine & orchestration (no React / Tauri imports, unit-tested).
// Separates background check/download from user-confirmed install, handles stale cache refresh,
// offline cache retention, signature/corruption recovery, Git-op guards, concurrency, and settings.
import type {
  UpdateCheckResult,
  UpdateDownloadResult,
  UpdateInfo,
  UpdateInstallResult,
  UpdateProgress,
  UpdateStatusSnapshot,
} from "../api/updates";
import { updatePercent } from "./updateProgress.ts";

export type UpdatePhase =
  | "idle"
  | "checking"
  | "latest"
  | "available"
  | "downloading"
  | "ready"
  | "verifying"
  | "installing"
  | "error";

export type UpdateNotice =
  | { kind: "offlineRetained"; version: string }
  | { kind: "stalePreparing"; version: string }
  | { kind: "cacheInvalidRecovering"; version: string }
  | { kind: "gitBusy"; labels: string[]; activeOps?: number }
  | { kind: "upToDate" }
  | { kind: "signatureInvalid"; error: string }
  | null;

export interface UpdateState {
  current: string | null;
  phase: UpdatePhase;
  update: UpdateInfo | null;
  percent: number | null;
  error: string | null;
  notice: UpdateNotice;
  dismissedVersion: string | null;
}

export const INITIAL_UPDATE_STATE: UpdateState = {
  current: null,
  phase: "idle",
  update: null,
  percent: null,
  error: null,
  notice: null,
  dismissedVersion: null,
};

export interface UpdateControllerDeps {
  getState: () => UpdateState;
  setState: (patch: Partial<UpdateState>) => void;
  isAutoUpdateEnabled: () => boolean;
  activeGitOps: () => string[];
  /** Synchronously check active Git ops and lock frontend admission before invoking `install()`. */
  tryLockGitOpsForUpdate: () => string[] | null;
  /** Reopen frontend Git-op admission when `install()` does not proceed or fails. */
  unlockGitOpsForUpdate: () => void;
  status: () => Promise<UpdateStatusSnapshot>;
  check: () => Promise<UpdateCheckResult>;
  download: (onProgress: (p: UpdateProgress) => void) => Promise<UpdateDownloadResult>;
  install: () => Promise<UpdateInstallResult>;
  clearCache: () => Promise<boolean>;
  confirmInstall: (update: UpdateInfo) => Promise<boolean>;
  notifyOfflineRetained: (version: string) => void;
  notifyStalePreparing: (version: string) => void;
  notifyCacheInvalidRecovering: (version: string) => void;
  notifyGitBusy: (labels: string[], activeOps?: number) => void;
  notifyUpToDate: () => void;
  notifySignatureInvalid: (error: string) => void;
  notifyReadyAfterRefresh: (version: string) => void;
  errMsg: (e: unknown) => string;
}

export function isUpdateBusy(phase: UpdatePhase): boolean {
  return phase === "checking" || phase === "downloading" || phase === "verifying" || phase === "installing";
}

export function createUpdateController(deps: UpdateControllerDeps) {
  let inFlight = false;

  async function hydrate(): Promise<void> {
    try {
      const snap = await deps.status();
      const cur = deps.getState();
      const patch: Partial<UpdateState> = { current: snap.currentVersion };
      if (snap.cached && (cur.phase === "idle" || cur.phase === "latest")) {
        patch.phase = "ready";
        patch.update = snap.cached;
        patch.error = null;
        patch.percent = null;
      }
      deps.setState(patch);
    } catch {
      /* backend unavailable (e.g. plain browser preview) */
    }
  }

  async function downloadInternal(opts: { silent: boolean; rePrompt: boolean; notifyWhenReady?: boolean }): Promise<void> {
    const prev = deps.getState();
    const prevReady = prev.phase === "ready" ? prev.update : null;
    deps.setState({ phase: "downloading", percent: null, error: null });
    try {
      const res = await deps.download((p) => {
        deps.setState({ percent: updatePercent(p.downloaded, p.total) });
      });
      if (res.status === "busy") {
        deps.setState(prevReady ? { phase: "ready", update: prevReady, percent: null } : { phase: prev.phase, percent: null });
        return;
      }
      if (res.status === "latest") {
        deps.setState({ phase: "latest", update: null, percent: null, error: null, notice: null, dismissedVersion: null });
        return;
      }
      if (res.status === "ready") {
        const cur = deps.getState();
        const sameDismissed = !opts.rePrompt && cur.dismissedVersion === res.update.version;
        deps.setState({
          phase: "ready",
          update: res.update,
          percent: null,
          error: null,
          notice: null,
          dismissedVersion: sameDismissed ? cur.dismissedVersion : null,
        });
        if (opts.notifyWhenReady) deps.notifyReadyAfterRefresh(res.update.version);
        return;
      }
      if (res.status === "offline") {
        if (res.cached) {
          deps.setState({
            phase: "ready",
            update: res.cached,
            percent: null,
            error: null,
            notice: opts.silent ? null : { kind: "offlineRetained", version: res.cached.version },
          });
          if (!opts.silent) deps.notifyOfflineRetained(res.cached.version);
        } else if (opts.silent) {
          deps.setState({ phase: prev.update ? "available" : "idle", percent: null, error: null });
        } else {
          deps.setState({ phase: "error", percent: null, error: res.error, notice: null });
        }
        return;
      }
      if (res.status === "signatureInvalid") {
        deps.setState({
          phase: "error",
          percent: null,
          error: res.error,
          notice: { kind: "signatureInvalid", error: res.error },
        });
        deps.notifySignatureInvalid(res.error);
      }
    } catch (e) {
      const msg = deps.errMsg(e);
      if (prevReady) {
        deps.setState({ phase: "ready", update: prevReady, percent: null, error: opts.silent ? null : msg });
      } else if (opts.silent) {
        deps.setState({ phase: prev.update ? "available" : "idle", percent: null, error: null });
      } else {
        deps.setState({ phase: "error", percent: null, error: msg, notice: null });
      }
    }
  }

  async function checkInternal(opts: { manual: boolean }): Promise<void> {
    const prev = deps.getState();
    const prevReady = prev.phase === "ready" ? prev.update : null;
    deps.setState({
      phase: "checking",
      error: null,
      notice: opts.manual ? null : prev.notice,
    });
    try {
      const res = await deps.check();
      if (res.status === "busy") {
        deps.setState(prevReady ? { phase: "ready", update: prevReady } : { phase: prev.phase });
        return;
      }
      if (res.status === "latest") {
        deps.setState({ phase: "latest", update: null, percent: null, error: null, notice: null, dismissedVersion: null });
        return;
      }
      if (res.status === "ready") {
        const cur = deps.getState();
        const sameDismissed = !opts.manual && cur.dismissedVersion === res.update.version;
        deps.setState({
          phase: "ready",
          update: res.update,
          percent: null,
          error: null,
          notice: null,
          dismissedVersion: sameDismissed ? cur.dismissedVersion : null,
        });
        return;
      }
      if (res.status === "available") {
        deps.setState({ phase: "available", update: res.update, percent: null, error: null, notice: null });
        // Respect user setting even if toggled off while the check request was in flight.
        if (deps.isAutoUpdateEnabled()) {
          await downloadInternal({ silent: !opts.manual, rePrompt: true });
        }
        return;
      }
      if (res.status === "offline") {
        if (res.cached) {
          deps.setState({
            phase: "ready",
            update: res.cached,
            percent: null,
            error: null,
            notice: opts.manual ? { kind: "offlineRetained", version: res.cached.version } : prev.notice,
          });
          if (opts.manual) deps.notifyOfflineRetained(res.cached.version);
        } else if (opts.manual) {
          deps.setState({ phase: "error", update: null, percent: null, error: res.error, notice: null });
        } else {
          deps.setState({ phase: "idle", update: null, percent: null, error: null });
        }
      }
    } catch (e) {
      const msg = deps.errMsg(e);
      if (prevReady) {
        deps.setState({ phase: "ready", update: prevReady, error: opts.manual ? msg : null });
      } else if (opts.manual) {
        deps.setState({ phase: "error", error: msg, notice: null });
      } else {
        deps.setState({ phase: "idle", error: null });
      }
    }
  }

  /** Run once after startup boot finishes: hydrate local cache, then auto-check if enabled. */
  async function startupCheck(): Promise<void> {
    if (inFlight || isUpdateBusy(deps.getState().phase)) return;
    inFlight = true;
    try {
      await hydrate();
      if (!deps.isAutoUpdateEnabled()) return;
      await checkInternal({ manual: false });
    } finally {
      inFlight = false;
    }
  }

  /** Check for updates (manual or periodic background). */
  async function check(opts: { manual?: boolean } = {}): Promise<void> {
    const manual = opts.manual ?? true;
    if (!manual && !deps.isAutoUpdateEnabled()) return;
    if (inFlight || isUpdateBusy(deps.getState().phase)) return;
    inFlight = true;
    try {
      await checkInternal({ manual });
    } finally {
      inFlight = false;
    }
  }

  /** Explicitly download & cache the latest compatible update (without installing). */
  async function download(): Promise<void> {
    if (inFlight || isUpdateBusy(deps.getState().phase)) return;
    inFlight = true;
    try {
      await downloadInternal({ silent: false, rePrompt: true });
    } finally {
      inFlight = false;
    }
  }

  /**
   * Install a prepared (cached & verified) update after explicit user confirmation:
   * - Refuses while any Git operation is running (frontend + backend guard).
   * - Re-checks remote manifest before installing.
   * - Offline: retains cache and prompts to retry later.
   * - Stale cache: prepares the newer version in background and re-prompts.
   * - Corrupted/invalid cache: cleans it, re-downloads cleanly, and re-prompts.
   */
  async function installPrepared(): Promise<
    "installed" | "cancelled" | "gitBusy" | "offline" | "stale" | "cacheInvalid" | "upToDate" | "busy" | "error"
  > {
    const initial = deps.getState();
    if (inFlight || isUpdateBusy(initial.phase)) return "busy";
    if (initial.phase !== "ready" || !initial.update) return "busy";

    const target = initial.update;
    const busyBefore = deps.activeGitOps();
    if (busyBefore.length > 0) {
      deps.setState({ notice: { kind: "gitBusy", labels: busyBefore }, error: null });
      deps.notifyGitBusy(busyBefore);
      return "gitBusy";
    }

    inFlight = true;
    try {
      const confirmed = await deps.confirmInstall(target);
      if (!confirmed) return "cancelled";

      // Synchronously re-check active Git ops and close frontend business-operation
      // admission before invoking backend `install()`, so no new queue / global /
      // background-fetch op can start while pre-install verification and install run.
      const busyAfter = deps.tryLockGitOpsForUpdate();
      if (busyAfter && busyAfter.length > 0) {
        deps.setState({ notice: { kind: "gitBusy", labels: busyAfter }, error: null });
        deps.notifyGitBusy(busyAfter);
        return "gitBusy";
      }

      let keepLocked = false;
      try {
        deps.setState({ phase: "verifying", error: null, notice: null });
        const res = await deps.install();
        switch (res.status) {
          case "installed":
            keepLocked = true;
            deps.setState({ phase: "installing", error: null, notice: null });
            return "installed";
          case "busy":
            deps.setState({ phase: "ready", update: target });
            return "busy";
          case "gitBusy":
            deps.setState({
              phase: "ready",
              update: target,
              notice: { kind: "gitBusy", labels: [], activeOps: res.activeOps },
            });
            deps.notifyGitBusy([], res.activeOps);
            return "gitBusy";
          case "offline":
            deps.setState({
              phase: "ready",
              update: res.cached,
              notice: { kind: "offlineRetained", version: res.cached.version },
            });
            deps.notifyOfflineRetained(res.cached.version);
            return "offline";
          case "upToDate":
            deps.setState({
              phase: "latest",
              update: null,
              percent: null,
              error: null,
              notice: { kind: "upToDate" },
              dismissedVersion: null,
            });
            deps.notifyUpToDate();
            return "upToDate";
          case "stale":
            // Unlock before background download so normal Git work can continue while
            // the newer version is being prepared.
            deps.unlockGitOpsForUpdate();
            deps.setState({
              phase: "available",
              update: res.update,
              percent: null,
              error: null,
              notice: { kind: "stalePreparing", version: res.update.version },
              dismissedVersion: null,
            });
            deps.notifyStalePreparing(res.update.version);
            await downloadInternal({ silent: false, rePrompt: true, notifyWhenReady: true });
            return "stale";
          case "cacheInvalid":
            deps.unlockGitOpsForUpdate();
            deps.setState({
              phase: "available",
              update: res.update,
              percent: null,
              error: null,
              notice: { kind: "cacheInvalidRecovering", version: res.update.version },
              dismissedVersion: null,
            });
            deps.notifyCacheInvalidRecovering(res.update.version);
            await downloadInternal({ silent: false, rePrompt: true, notifyWhenReady: true });
            return "cacheInvalid";
          case "noCache":
            deps.unlockGitOpsForUpdate();
            deps.setState({ phase: "idle", update: null, percent: null, error: null, notice: null });
            await checkInternal({ manual: true });
            return "error";
        }
        return "error";
      } finally {
        if (!keepLocked) deps.unlockGitOpsForUpdate();
      }
    } catch (e) {
      deps.setState({ phase: "ready", update: target, error: deps.errMsg(e), notice: null });
      return "error";
    } finally {
      inFlight = false;
    }
  }

  function dismissPrompt(): void {
    const v = deps.getState().update?.version ?? null;
    if (v) deps.setState({ dismissedVersion: v });
  }

  async function clearCache(): Promise<void> {
    if (inFlight || isUpdateBusy(deps.getState().phase)) return;
    inFlight = true;
    try {
      const ok = await deps.clearCache();
      if (ok) {
        deps.setState({
          phase: "idle",
          update: null,
          percent: null,
          error: null,
          notice: null,
          dismissedVersion: null,
        });
      }
    } finally {
      inFlight = false;
    }
  }

  return { hydrate, startupCheck, check, download, installPrepared, dismissPrompt, clearCache };
}
