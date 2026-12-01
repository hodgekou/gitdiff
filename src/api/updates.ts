// Typed wrappers around the Rust commands in src-tauri/src/updater.rs.
import { invoke, Channel } from "@tauri-apps/api/core";

export interface UpdateInfo {
  version: string;
  currentVersion: string;
  notes: string | null;
}

/** `total` is null when the download size is unknown. */
export interface UpdateProgress {
  downloaded: number;
  total: number | null;
}

export interface UpdateStatusSnapshot {
  currentVersion: string;
  cached: UpdateInfo | null;
  busy: boolean;
}

export type UpdateCheckResult =
  | { status: "latest" }
  | { status: "available"; update: UpdateInfo }
  | { status: "ready"; update: UpdateInfo }
  | { status: "offline"; cached: UpdateInfo | null; error: string }
  | { status: "busy" };

export type UpdateDownloadResult =
  | { status: "ready"; update: UpdateInfo }
  | { status: "latest" }
  | { status: "offline"; cached: UpdateInfo | null; error: string }
  | { status: "signatureInvalid"; error: string }
  | { status: "busy" };

export type UpdateInstallResult =
  | { status: "installed" }
  | { status: "gitBusy"; activeOps: number }
  | { status: "offline"; cached: UpdateInfo; error: string }
  | { status: "stale"; update: UpdateInfo }
  | { status: "upToDate" }
  | { status: "cacheInvalid"; update: UpdateInfo; error: string }
  | { status: "noCache" }
  | { status: "busy" };

export const updates = {
  /** Clean obsolete cache and return the current cached update (offline, no network request). */
  status: () => invoke<UpdateStatusSnapshot>("update_status"),
  /** Check remote manifest against the running version and local cache (never installs). */
  check: () => invoke<UpdateCheckResult>("update_check"),
  /** Download and signature-verify the latest compatible full target into the local cache. */
  download: (onProgress: (p: UpdateProgress) => void) => {
    const ch = new Channel<UpdateProgress>();
    ch.onmessage = onProgress;
    return invoke<UpdateDownloadResult>("update_download", { onProgress: ch });
  },
  /** Pre-install re-check, signature verification, Git-op guard, install and restart. */
  install: () => invoke<UpdateInstallResult>("update_install"),
  /** Remove any cached update package from disk. */
  clearCache: () => invoke<boolean>("update_clear_cache"),
};
