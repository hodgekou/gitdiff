// In-app update state (background auto-check/pre-download, Settings ▸ General, banner, StatusBar, app menus).
import { create } from "zustand";
import { getVersion } from "@tauri-apps/api/app";
import { updates } from "../api/updates";
import { errMsg } from "../api/git";
import { confirmDialog, toast } from "../components/ui";
import { useSettings } from "./settings";
import { activeGitOps, tryLockGitOpsForUpdate, unlockGitOpsForUpdate } from "./ops";
import {
  createUpdateController,
  INITIAL_UPDATE_STATE,
  isUpdateBusy,
  type UpdateNotice,
  type UpdatePhase,
  type UpdateState,
} from "../lib/updateController";
import { m } from "../i18n/locales/settings";

export type { UpdateNotice, UpdatePhase, UpdateState };
export { isUpdateBusy };

export const useUpdates = create<UpdateState>(() => ({ ...INITIAL_UPDATE_STATE }));

let versionLoading: Promise<void> | null = null;
/** Load the running app's version once (memoised). */
export function loadAppVersion(): Promise<void> {
  versionLoading ??= getVersion().then(
    (current) => useUpdates.setState({ current }),
    () => {},
  );
  return versionLoading;
}

const controller = createUpdateController({
  getState: () => useUpdates.getState(),
  setState: (patch) => useUpdates.setState(patch),
  isAutoUpdateEnabled: () => useSettings.getState().autoUpdate,
  activeGitOps,
  tryLockGitOpsForUpdate,
  unlockGitOpsForUpdate,
  status: () => updates.status(),
  check: () => updates.check(),
  download: (onProgress) => updates.download(onProgress),
  install: () => updates.install(),
  clearCache: () => updates.clearCache(),
  confirmInstall: (u) => {
    const current = useUpdates.getState().current ?? u.currentVersion;
    const notes = u.notes?.trim() ? `\n\n${u.notes.trim()}` : "";
    return confirmDialog({
      title: m.t("updateConfirmTitle"),
      message: `${m.t("updateConfirmMsg", { current, version: u.version })}${notes}`,
      okText: m.t("updateInstall"),
    });
  },
  notifyOfflineRetained: (version) => toast.info(m.t("updateOfflineRetained", { version })),
  notifyStalePreparing: (version) => toast.info(m.t("updateStalePreparing", { version })),
  notifyCacheInvalidRecovering: (version) => toast.info(m.t("updateCacheInvalidRecovering", { version })),
  notifyGitBusy: (labels) => {
    const unique = [...new Set(labels.filter(Boolean))];
    toast.info(
      unique.length > 0
        ? m.t("updateGitBusy", { ops: unique.join(m.t("listSep")) })
        : m.t("updateGitBusyGeneric"),
    );
  },
  notifyUpToDate: () => toast.info(m.t("updateLatest")),
  notifySignatureInvalid: (error) => toast.error(m.t("updateSignatureInvalid", { error })),
  notifyReadyAfterRefresh: (version) => toast.ok(m.t("updateReadyRefreshToast", { version })),
  errMsg,
});

/** Hydrate local cached update and, if enabled in settings, check + pre-download in background. */
export function startupUpdateCheck(): Promise<void> {
  return controller.startupCheck();
}

/** Check for updates (`manual: false` for silent background checks). */
export function checkForUpdates(opts: { manual?: boolean } = {}): Promise<void> {
  return controller.check({ manual: opts.manual ?? true });
}

/** Explicitly download and signature-verify the latest compatible update without installing. */
export function downloadUpdate(): Promise<void> {
  return controller.download();
}

/** Confirm with the user, re-check remote, verify signature & Git-op state, then install & restart. */
export function installUpdate(): Promise<void> {
  return controller.installPrepared().then(() => {});
}

/** Dismiss the top "update ready" banner for the current target version (StatusBar & Settings remain accessible). */
export function dismissUpdatePrompt(): void {
  controller.dismissPrompt();
}

/** Clear any locally cached update package. */
export function clearUpdateCache(): Promise<void> {
  return controller.clearCache();
}
