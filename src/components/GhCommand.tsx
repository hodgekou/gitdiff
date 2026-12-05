// A copyable gh command line, shared by Settings › GitHub CLI and the Pull Requests hints. GitDiff never runs these
// itself: signing in, out or upgrading gh is left to the user's terminal.
import * as ops from "../store/ops";
import { useT } from "../i18n";
import { m } from "../i18n/locales/pr";
import { isMac } from "./shortcuts";
import "../styles/gh.css";

const isWindows = typeof navigator !== "undefined" && /Win/i.test(navigator.platform || navigator.userAgent);

export const LOGIN_COMMAND = "gh auth login --hostname github.com";

/** gh install command for this platform (null: see cli.github.com). */
export function installCommand(): string | null {
  if (isMac) return "brew install gh";
  if (isWindows) return "winget install --id GitHub.cli";
  return null;
}

/** gh upgrade command for this platform (null: see cli.github.com). */
export function upgradeCommand(): string | null {
  if (isMac) return "brew upgrade gh";
  if (isWindows) return "winget upgrade --id GitHub.cli";
  return null;
}

export function GhCommand({ text }: { text: string }) {
  const t = useT(m);
  return (
    <div className="gh-cmd">
      <code title={text}>{text}</code>
      <button onClick={() => void ops.copy(text)}>{t("copy")}</button>
    </div>
  );
}
