// Thin bottom bar: repo path + branch on the left; zoom, theme and shortcut help on the right.
import { Download, GitBranch, Keyboard, Monitor, Moon, Sun, ZoomIn } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { useRepos } from "../store/repo";
import { useSettings, type Theme } from "../store/settings";
import { installUpdate, useUpdates } from "../store/updates";
import { shortSha } from "../lib/format";
import { formatKeys, openShortcutHelp } from "./shortcuts";
import { useT } from "../i18n";
import { m } from "../i18n/locales/chrome";
import "../styles/toolbar.css";

const NEXT_THEME: Record<Theme, Theme> = { system: "light", light: "dark", dark: "system" };
const THEME_LABEL = { system: "themeSystem", light: "themeLight", dark: "themeDark" } as const satisfies Record<Theme, string>;

export default function StatusBar() {
  // only what the bar shows (a whole-repo subscription re-rendered it on every selection / status change)
  const repo = useRepos(
    useShallow((s) => {
      const r = s.active ? s.repos[s.active] : undefined;
      if (!r) return null;
      const h = r.state?.head;
      return { root: r.info.root, branch: h?.branch ?? null, sha: h?.sha ?? null, detached: !!h?.detached, hasHead: !!h };
    }),
  );
  const zoom = useSettings((s) => s.zoom);
  const theme = useSettings((s) => s.theme);
  const set = useSettings((s) => s.set);
  const readyVersion = useUpdates((s) => (s.phase === "ready" && s.update ? s.update.version : null));
  const t = useT(m);
  const branch = repo?.hasHead ? (repo.detached || !repo.branch ? (repo.sha ? t("statusDetached", { sha: shortSha(repo.sha) }) : "") : repo.branch) : "";
  const ThemeIcon = theme === "light" ? Sun : theme === "dark" ? Moon : Monitor;

  return (
    <div className="statusbar">
      {repo ? (
        <>
          <span className="stb-path ellipsis selectable" title={repo.root}>{repo.root}</span>
          {branch && (
            <span className="stb-branch">
              <GitBranch size={14} />
              <span className="ellipsis">{branch}</span>
            </span>
          )}
        </>
      ) : (
        <span className="faint">GitDiff</span>
      )}
      <span className="spacer" />
      {readyVersion && (
        <button
          className="stb-btn stb-update"
          title={t("statusUpdateReadyTitle", { version: readyVersion })}
          onClick={() => void installUpdate()}
        >
          <Download size={14} aria-hidden />
          {t("statusUpdateReady", { version: readyVersion })}
        </button>
      )}
      <span
        className="stb-zoom"
        title={t("statusZoomShortcuts", { zoomIn: formatKeys(["mod", "+"]), zoomOut: formatKeys(["mod", "-"]) })}
      >
        <ZoomIn size={15} aria-hidden />
        {Math.round(zoom * 100)}%
      </span>
      <button className="stb-btn" title={t("statusTheme", { theme: t(THEME_LABEL[theme]) })} onClick={() => set({ theme: NEXT_THEME[theme] })}>
        <ThemeIcon size={15} />
        {t(THEME_LABEL[theme])}
      </button>
      <button className="stb-btn" title={t("statusShortcuts", { keys: formatKeys(["mod", "/"]) })} onClick={openShortcutHelp}>
        <Keyboard size={16} />
      </button>
    </div>
  );
}
