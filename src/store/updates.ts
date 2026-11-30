// In-app update state (Settings ▸ General, and "Check for Updates…" in the macOS app menu).
import { create } from "zustand";
import { getVersion } from "@tauri-apps/api/app";
import { updates, type UpdateInfo } from "../api/updates";
import { errMsg } from "../api/git";
import { updatePercent } from "../lib/updateProgress";

export type UpdatePhase = "idle" | "checking" | "latest" | "available" | "installing" | "error";

interface UpdateStore {
  /** version of the running app; null until loaded */
  current: string | null;
  phase: UpdatePhase;
  /** the newer release, while phase is "available" or "installing" */
  update: UpdateInfo | null;
  /** download percent while installing; null when the size is unknown */
  percent: number | null;
  error: string | null;
}
export const useUpdates = create<UpdateStore>(() => ({ current: null, phase: "idle", update: null, percent: null, error: null }));

let versionLoading: Promise<void> | null = null;
/** Load the running app's version once (memoised). */
export function loadAppVersion(): Promise<void> {
  versionLoading ??= getVersion().then(
    (current) => useUpdates.setState({ current }),
    () => {},
  );
  return versionLoading;
}

const busy = () => {
  const { phase } = useUpdates.getState();
  return phase === "checking" || phase === "installing";
};

/** Ask the release server whether a newer version exists. */
export async function checkForUpdates(): Promise<void> {
  if (busy()) return;
  useUpdates.setState({ phase: "checking", error: null });
  try {
    const update = await updates.check();
    useUpdates.setState(update ? { phase: "available", update } : { phase: "latest", update: null });
  } catch (e) {
    useUpdates.setState({ phase: "error", error: errMsg(e) });
  }
}

/** Download and install the release found by `checkForUpdates`; the app restarts afterwards. */
export async function installUpdate(): Promise<void> {
  if (busy() || !useUpdates.getState().update) return;
  useUpdates.setState({ phase: "installing", percent: null, error: null });
  try {
    await updates.install((p) => useUpdates.setState({ percent: updatePercent(p.downloaded, p.total) }));
  } catch (e) {
    useUpdates.setState({ phase: "error", error: errMsg(e) });
  }
}
