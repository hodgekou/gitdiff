// Typed wrappers around the Rust commands in src-tauri/src/updater.rs.
import { invoke, Channel } from "@tauri-apps/api/core";

export interface UpdateInfo { version: string; currentVersion: string; notes: string | null }
/** `total` is null when the download size is unknown. */
export interface UpdateProgress { downloaded: number; total: number | null }

export const updates = {
  /** The newer release, or null when this is the latest version. */
  check: () => invoke<UpdateInfo | null>("update_check"),
  /** Download and install the newer release; the app restarts when it is done. */
  install: (onProgress: (p: UpdateProgress) => void) => {
    const ch = new Channel<UpdateProgress>();
    ch.onmessage = onProgress;
    return invoke<void>("update_install", { onProgress: ch });
  },
};
