// Facts about the machine the backend runs on (OS, git version), loaded once at startup.
import { create } from "zustand";
import { git, errMsg, type SystemInfo } from "../api/git";
import { checkGitVersion, type GitCheck } from "../lib/version";
import { m } from "../i18n/locales/ops";

interface SystemStore {
  info: SystemInfo | null;
  /** null until loaded (or when system_info itself failed: then nothing is claimed) */
  git: GitCheck | null;
  error: string | null;
}
export const useSystem = create<SystemStore>(() => ({ info: null, git: null, error: null }));

let loading: Promise<SystemInfo | null> | null = null;
/** Load system info once (memoised; safe to call from anywhere). */
export function loadSystemInfo(): Promise<SystemInfo | null> {
  if (!loading) {
    loading = git.systemInfo().then(
      (info) => {
        useSystem.setState({ info, git: checkGitVersion(info.gitVersion) });
        return info;
      },
      (e) => {
        useSystem.setState({ error: errMsg(e) });
        return null;
      },
    );
  }
  return loading;
}

/** How to install git on this OS. */
export function gitInstallHint(os: SystemInfo["os"] | undefined): string {
  if (os === "windows") return m.t("gitHintWindows");
  if (os === "macos") return m.t("gitHintMac");
  return m.t("gitHintOther");
}
