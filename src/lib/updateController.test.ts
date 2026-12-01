// Run: node --experimental-strip-types --test src/lib/updateController.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createUpdateController,
  INITIAL_UPDATE_STATE,
  type UpdateControllerDeps,
  type UpdateState,
} from "./updateController.ts";
import { createGitOpGate } from "./gitOpGate.ts";
import type {
  UpdateCheckResult,
  UpdateDownloadResult,
  UpdateInfo,
  UpdateInstallResult,
  UpdateProgress,
  UpdateStatusSnapshot,
} from "../api/updates";

const V1_TO_V4: UpdateInfo = { version: "4.0.0", currentVersion: "1.0.0", notes: "v4 release" };
const V3: UpdateInfo = { version: "3.0.0", currentVersion: "1.0.0", notes: "v3 release" };

function harness(overrides: Partial<UpdateControllerDeps> = {}) {
  let state: UpdateState = { ...INITIAL_UPDATE_STATE };
  let autoUpdate = true;
  let activeOps: string[] = [];
  const gate = createGitOpGate();
  const events: string[] = [];
  let checkCalls = 0;
  let downloadCalls = 0;
  let installCalls = 0;

  const deps: UpdateControllerDeps = {
    getState: () => state,
    setState: (patch) => {
      state = { ...state, ...patch };
    },
    isAutoUpdateEnabled: () => autoUpdate,
    activeGitOps: () => activeOps,
    tryLockGitOpsForUpdate: () => gate.tryLockForUpdate(() => activeOps),
    unlockGitOpsForUpdate: () => gate.unlockForUpdate(),
    status: async (): Promise<UpdateStatusSnapshot> => ({
      currentVersion: "1.0.0",
      cached: null,
      busy: false,
    }),
    check: async (): Promise<UpdateCheckResult> => {
      checkCalls++;
      return { status: "available", update: V1_TO_V4 };
    },
    download: async (onProgress: (p: UpdateProgress) => void): Promise<UpdateDownloadResult> => {
      downloadCalls++;
      onProgress({ downloaded: 50, total: 100 });
      onProgress({ downloaded: 100, total: 100 });
      return { status: "ready", update: V1_TO_V4 };
    },
    install: async (): Promise<UpdateInstallResult> => {
      installCalls++;
      return { status: "installed" };
    },
    clearCache: async () => true,
    confirmInstall: async (u) => {
      events.push(`confirm:${u.version}`);
      return true;
    },
    notifyOfflineRetained: (v) => events.push(`offline:${v}`),
    notifyStalePreparing: (v) => events.push(`stale:${v}`),
    notifyCacheInvalidRecovering: (v) => events.push(`invalid:${v}`),
    notifyGitBusy: (labels, n) => events.push(`gitBusy:${labels.join(",")}:${n ?? ""}`),
    notifyUpToDate: () => events.push("upToDate"),
    notifySignatureInvalid: (e) => events.push(`sigInvalid:${e}`),
    notifyReadyAfterRefresh: (v) => events.push(`readyRefresh:${v}`),
    errMsg: (e) => (e instanceof Error ? e.message : String(e)),
    ...overrides,
  };

  return {
    ctrl: createUpdateController(deps),
    state: () => state,
    gate,
    events,
    counts: () => ({ checkCalls, downloadCalls, installCalls }),
    setAutoUpdate: (v: boolean) => {
      autoUpdate = v;
    },
    setActiveOps: (ops: string[]) => {
      activeOps = ops;
    },
  };
}

test("startup auto-check pre-downloads v1 -> v4 and never installs without user confirmation", async () => {
  const h = harness();
  await h.ctrl.startupCheck();
  assert.equal(h.state().current, "1.0.0");
  assert.equal(h.state().phase, "ready");
  assert.deepEqual(h.state().update, V1_TO_V4);
  assert.deepEqual(h.counts(), { checkCalls: 1, downloadCalls: 1, installCalls: 0 });
  assert.deepEqual(h.events, []);
});

test("respects autoUpdate=false: startup skips network check, manual check does not auto-download", async () => {
  const h = harness();
  h.setAutoUpdate(false);
  await h.ctrl.startupCheck();
  assert.equal(h.state().phase, "idle");
  assert.deepEqual(h.counts(), { checkCalls: 0, downloadCalls: 0, installCalls: 0 });

  await h.ctrl.check({ manual: true });
  assert.equal(h.state().phase, "available");
  assert.deepEqual(h.state().update, V1_TO_V4);
  assert.deepEqual(h.counts(), { checkCalls: 1, downloadCalls: 0, installCalls: 0 });
});

test("autoUpdate toggled off mid-check prevents automatic pre-download", async () => {
  const h = harness({
    check: async () => {
      h.setAutoUpdate(false);
      return { status: "available", update: V1_TO_V4 };
    },
  });
  await h.ctrl.startupCheck();
  assert.equal(h.state().phase, "available");
  assert.equal(h.counts().downloadCalls, 0);
});

test("pre-install re-check: stale v3 cache prepares v4 in background and re-prompts instead of installing v3", async () => {
  let installed = false;
  const h = harness({
    status: async () => ({ currentVersion: "1.0.0", cached: V3, busy: false }),
    check: async () => ({ status: "ready", update: V3 }),
    install: async () => {
      installed = true;
      return { status: "stale", update: V1_TO_V4 };
    },
    download: async (onProgress) => {
      onProgress({ downloaded: 100, total: 100 });
      return { status: "ready", update: V1_TO_V4 };
    },
  });

  await h.ctrl.hydrate();
  h.ctrl.dismissPrompt();
  assert.equal(h.state().dismissedVersion, "3.0.0");

  const outcome = await h.ctrl.installPrepared();
  assert.equal(installed, true);
  assert.equal(outcome, "stale");
  assert.equal(h.state().phase, "ready");
  assert.deepEqual(h.state().update, V1_TO_V4);
  assert.equal(h.state().dismissedVersion, null, "new version must re-prompt");
  assert.deepEqual(h.events, ["confirm:3.0.0", "stale:4.0.0", "readyRefresh:4.0.0"]);
});

test("offline during pre-install re-check retains cache and prompts retry later", async () => {
  const h = harness({
    status: async () => ({ currentVersion: "1.0.0", cached: V1_TO_V4, busy: false }),
    install: async () => ({ status: "offline", cached: V1_TO_V4, error: "dns error" }),
  });

  await h.ctrl.hydrate();
  const outcome = await h.ctrl.installPrepared();
  assert.equal(outcome, "offline");
  assert.equal(h.state().phase, "ready");
  assert.deepEqual(h.state().update, V1_TO_V4);
  assert.deepEqual(h.state().notice, { kind: "offlineRetained", version: "4.0.0" });
  assert.deepEqual(h.events, ["confirm:4.0.0", "offline:4.0.0"]);
});

test("offline during startup retains existing valid cache silently", async () => {
  const h = harness({
    status: async () => ({ currentVersion: "1.0.0", cached: V1_TO_V4, busy: false }),
    check: async () => ({ status: "offline", cached: V1_TO_V4, error: "network down" }),
  });
  await h.ctrl.startupCheck();
  assert.equal(h.state().phase, "ready");
  assert.deepEqual(h.state().update, V1_TO_V4);
  assert.deepEqual(h.events, []);
});

test("blocks install while frontend or backend Git operations are running, preserving cache", async () => {
  const h = harness({
    status: async () => ({ currentVersion: "1.0.0", cached: V1_TO_V4, busy: false }),
  });
  await h.ctrl.hydrate();

  // Frontend Git op active -> blocked before confirmation dialog.
  h.setActiveOps(["Push"]);
  const r1 = await h.ctrl.installPrepared();
  assert.equal(r1, "gitBusy");
  assert.equal(h.state().phase, "ready");
  assert.deepEqual(h.events, ["gitBusy:Push:"]);
  assert.equal(h.counts().installCalls, 0);

  // Backend Git op active (TOCTOU race) -> blocked in backend, cache retained.
  h.setActiveOps([]);
  const h2 = harness({
    status: async () => ({ currentVersion: "1.0.0", cached: V1_TO_V4, busy: false }),
    install: async () => ({ status: "gitBusy", activeOps: 2 }),
  });
  await h2.ctrl.hydrate();
  const r2 = await h2.ctrl.installPrepared();
  assert.equal(r2, "gitBusy");
  assert.equal(h2.state().phase, "ready");
  assert.deepEqual(h2.events, ["confirm:4.0.0", "gitBusy::2"]);
});

test("cancelling user confirmation keeps ready state without installing", async () => {
  const h = harness({
    status: async () => ({ currentVersion: "1.0.0", cached: V1_TO_V4, busy: false }),
    confirmInstall: async () => false,
  });
  await h.ctrl.hydrate();
  const outcome = await h.ctrl.installPrepared();
  assert.equal(outcome, "cancelled");
  assert.equal(h.state().phase, "ready");
  assert.equal(h.counts().installCalls, 0);
});

test("corrupted cache during pre-install recovers by re-downloading and re-prompting", async () => {
  let dlCount = 0;
  const h = harness({
    status: async () => ({ currentVersion: "1.0.0", cached: V1_TO_V4, busy: false }),
    install: async () => ({ status: "cacheInvalid", update: V1_TO_V4, error: "checksum mismatch" }),
    download: async () => {
      dlCount++;
      return { status: "ready", update: V1_TO_V4 };
    },
  });
  await h.ctrl.hydrate();
  const outcome = await h.ctrl.installPrepared();
  assert.equal(outcome, "cacheInvalid");
  assert.equal(dlCount, 1);
  assert.equal(h.state().phase, "ready");
  assert.deepEqual(h.events, ["confirm:4.0.0", "invalid:4.0.0", "readyRefresh:4.0.0"]);
});

test("signature failure during download enters error state and notifies user", async () => {
  const h = harness({
    download: async () => ({ status: "signatureInvalid", error: "bad minisign" }),
  });
  await h.ctrl.download();
  assert.equal(h.state().phase, "error");
  assert.deepEqual(h.state().notice, { kind: "signatureInvalid", error: "bad minisign" });
  assert.deepEqual(h.events, ["sigInvalid:bad minisign"]);
});

test("concurrent triggers are deduplicated while a check/download is in flight", async () => {
  let resolveCheck!: (v: UpdateCheckResult) => void;
  let calls = 0;
  const h = harness({
    check: () => {
      calls++;
      return new Promise<UpdateCheckResult>((resolve) => {
        resolveCheck = resolve;
      });
    },
  });
  const p1 = h.ctrl.check({ manual: true });
  const p2 = h.ctrl.check({ manual: true });
  const p3 = h.ctrl.download();
  assert.equal(calls, 1);
  resolveCheck({ status: "latest" });
  await Promise.all([p1, p2, p3]);
  assert.equal(calls, 1);
  assert.equal(h.state().phase, "latest");
});

test("interleaved confirm + install: synchronously closes frontend admission before await install and unlocks on failure", async () => {
  let resolveInstall!: (r: UpdateInstallResult) => void;
  let rejectInstall!: (e: Error) => void;
  const h = harness({
    status: async () => ({ currentVersion: "1.0.0", cached: V1_TO_V4, busy: false }),
    install: () =>
      new Promise<UpdateInstallResult>((resolve, reject) => {
        resolveInstall = resolve;
        rejectInstall = reject;
      }),
  });
  await h.ctrl.hydrate();

  // Simulated frontend entry points guarded by the same gate: queue op, global op, backgroundFetch.
  const tryQueueOp = () => h.gate.canStartGitOp();
  const tryGlobalOp = () => h.gate.canStartGitOp();
  const tryBackgroundFetch = () => h.gate.canStartGitOp();

  // Start installPrepared; pause deterministically while backend `install()` is in flight.
  const pOffline = h.ctrl.installPrepared();
  await Promise.resolve(); // flush confirmInstall microtask
  assert.equal(h.gate.isLockedForUpdate(), true, "gate must lock synchronously before await install()");
  assert.equal(tryQueueOp(), false);
  assert.equal(tryGlobalOp(), false);
  assert.equal(tryBackgroundFetch(), false);

  // Offline response unlocks admission and retains cache.
  resolveInstall({ status: "offline", cached: V1_TO_V4, error: "offline" });
  assert.equal(await pOffline, "offline");
  assert.equal(h.gate.isLockedForUpdate(), false, "gate must unlock after offline");
  assert.equal(tryQueueOp(), true);
  assert.equal(tryGlobalOp(), true);
  assert.equal(tryBackgroundFetch(), true);

  // Thrown error from install() also unlocks admission cleanly.
  const pErr = h.ctrl.installPrepared();
  await Promise.resolve();
  assert.equal(h.gate.isLockedForUpdate(), true);
  rejectInstall(new Error("UAC cancelled"));
  assert.equal(await pErr, "error");
  assert.equal(h.gate.isLockedForUpdate(), false, "gate must unlock after install error");
  assert.equal(h.state().phase, "ready");
});

test("interleaved: Git op started during confirm dialog blocks install and leaves admission open", async () => {
  let resolveConfirm!: (v: boolean) => void;
  let installInvoked = false;
  const h = harness({
    status: async () => ({ currentVersion: "1.0.0", cached: V1_TO_V4, busy: false }),
    confirmInstall: () =>
      new Promise<boolean>((resolve) => {
        resolveConfirm = resolve;
      }),
    install: async () => {
      installInvoked = true;
      return { status: "installed" };
    },
  });
  await h.ctrl.hydrate();

  const pending = h.ctrl.installPrepared();
  // While the confirmation dialog is open, a multi-step Git operation starts.
  h.setActiveOps(["Edit remote"]);
  resolveConfirm(true);
  const outcome = await pending;
  assert.equal(outcome, "gitBusy");
  assert.equal(installInvoked, false);
  assert.equal(h.gate.isLockedForUpdate(), false);
});

test("interleaved: stale refresh unlocks admission during background download; installed keeps gate closed", async () => {
  let lockedDuringDownload: boolean | null = null;
  let resolveDownload!: (r: UpdateDownloadResult) => void;
  const h = harness({
    status: async () => ({ currentVersion: "1.0.0", cached: V3, busy: false }),
    install: async () => ({ status: "stale", update: V1_TO_V4 }),
    download: () => {
      lockedDuringDownload = h.gate.isLockedForUpdate();
      return new Promise<UpdateDownloadResult>((resolve) => {
        resolveDownload = resolve;
      });
    },
  });
  await h.ctrl.hydrate();

  const pStale = h.ctrl.installPrepared();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(lockedDuringDownload, false, "Git ops must be allowed while newer version downloads in background");
  resolveDownload({ status: "ready", update: V1_TO_V4 });
  assert.equal(await pStale, "stale");
  assert.equal(h.gate.isLockedForUpdate(), false);

  // Successful install keeps frontend gate closed through restart/exit.
  const h2 = harness({
    status: async () => ({ currentVersion: "1.0.0", cached: V1_TO_V4, busy: false }),
    install: async () => ({ status: "installed" }),
  });
  await h2.ctrl.hydrate();
  assert.equal(await h2.ctrl.installPrepared(), "installed");
  assert.equal(h2.gate.isLockedForUpdate(), true);
});
