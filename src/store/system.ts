// Facts about the machine the backend runs on (OS, git version), loaded once at startup.
import { create } from "zustand";
import { git, errMsg, type SystemInfo } from "../api/git";
import { checkGitVersion, type GitCheck } from "../lib/version";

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
  if (os === "windows") return "请从 https://git-scm.com/download/win 安装 Git for Windows，然后重启 GitDiff。";
  if (os === "macos") return "请在终端运行 xcode-select --install（或 brew install git）安装 git，然后重启 GitDiff。";
  return "请用系统的包管理器安装 git，然后重启 GitDiff。";
}
