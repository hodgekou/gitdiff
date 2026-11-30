// Top tab strip: one tab per open repository.
import { memo, useEffect, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { CircleHelp, Copy, FolderOpen, GitBranch, LoaderCircle, Plus, Settings, X } from "lucide-react";
import { git, errMsg } from "../api/git";
import { useRepos } from "../store/repo";
import { useSettings } from "../store/settings";
import { closeTab, copy } from "../store/ops";
import { basename } from "../lib/format";
import { showMenu, toast } from "./ui";
import { isMac, openSettings, formatKeys } from "./shortcuts";
import { Overlays } from "./SettingsDialog";
import { openInEditorItems } from "./editorMenu";
import { appMenuItems } from "./appMenu";
import { loadRecommendations } from "../store/editors";
import { useT } from "../i18n";
import { m } from "../i18n/locales/chrome";
import "../styles/toolbar.css";

const TAB_MIME = "application/x-gitdiff-tab";
const BAR_HEIGHT = 38; // real px; macOS traffic lights are centred in it (trafficLightPosition.y = 19)
const MAC_INSET = 78; // room for the traffic lights

export default function TabBar() {
  const tabs = useRepos((s) => s.tabs);
  const active = useRepos((s) => s.active);
  const { setActive, moveTab } = useRepos.getState();
  const zoom = useSettings((s) => s.zoom);
  const [drag, setDrag] = useState<number | null>(null);
  const [over, setOver] = useState<number | null>(null);
  const t = useT(m);

  const reveal = (root: string) => git.revealFile(root, "").catch((e) => toast.error(errMsg(e)));
  const tabMenu = (e: React.MouseEvent, root: string) =>
    showMenu(e, [
      { label: m.t("tabClose"), hint: formatKeys(["mod", "W"]), icon: <X size={16} />, onClick: () => void closeTab(root) },
      {
        label: m.t("tabCloseOthers"),
        disabled: tabs.length < 2,
        onClick: () => {
          void (async () => {
            for (const tab of tabs) if (tab !== root) await closeTab(tab);
          })();
        },
      },
      "sep",
      ...openInEditorItems(root, {}, { generic: true }),
      { label: m.t(isMac ? "tabRevealFinder" : "tabRevealExplorer"), icon: <FolderOpen size={16} />, onClick: () => reveal(root) },
      { label: m.t("tabCopyPath"), icon: <Copy size={16} />, onClick: () => copy(root, m.t("tabPathWhat")) },
    ]);

  // The webview is natively zoomed (1 CSS px = `zoom` window points) but the macOS traffic lights are not:
  // divide by zoom so the strip's real height / inset stay 38 / 78 pt and keep lining up with them.
  const style: React.CSSProperties = {
    height: BAR_HEIGHT / zoom,
    paddingLeft: isMac ? MAC_INSET / zoom : 4,
  };

  return (
    <>
    <div className={`tabbar${isMac ? " mac" : ""}`} style={style} data-tauri-drag-region>
      <div className="tabbar-tabs" data-tauri-drag-region>
        {tabs.map((root, i) => {
          return (
            <div
              key={root}
              className={`repo-tab${active === root ? " active" : ""}${over === i && drag !== null && drag !== i ? (drag < i ? " drop-after" : " drop-before") : ""}`}
              title={root}
              draggable
              onDragStart={(e) => {
                e.dataTransfer.setData(TAB_MIME, String(i));
                e.dataTransfer.effectAllowed = "move";
                setDrag(i);
              }}
              onDragOver={(e) => {
                if (drag === null) return;
                e.preventDefault();
                e.dataTransfer.dropEffect = "move";
                if (over !== i) setOver(i);
              }}
              onDrop={(e) => {
                e.preventDefault();
                if (drag !== null && drag !== i) moveTab(drag, i);
                setDrag(null);
                setOver(null);
              }}
              onDragEnd={() => {
                setDrag(null);
                setOver(null);
              }}
              onMouseDown={(e) => {
                if (e.button === 1) e.preventDefault(); // no autoscroll on middle click
              }}
              onAuxClick={(e) => {
                if (e.button === 1) {
                  e.preventDefault();
                  void closeTab(root);
                }
              }}
              onClick={() => setActive(root)}
              onContextMenu={(e) => tabMenu(e, root)}
            >
              <TabLabel root={root} />
              <button
                className="repo-tab-close"
                title={t("tabClose")}
                aria-label={t("tabCloseAria")}
                onMouseDown={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation();
                  void closeTab(root);
                }}
              >
                <X size={14} />
              </button>
            </div>
          );
        })}
        <button
          className={`tabbar-btn${active === null ? " active" : ""}`}
          title={t("tabNew", { keys: formatKeys(["mod", "T"]) })}
          onClick={() => setActive(null)}
        >
          <Plus size={17} />
        </button>
        <div className="tabbar-fill" data-tauri-drag-region />
      </div>
      {/* macOS has these entries in its native app menu (src-tauri/src/menu.rs) */}
      {!isMac && (
        <button
          className="tabbar-btn"
          title={t("tabAppMenu")}
          aria-label={t("tabAppMenu")}
          aria-haspopup="menu"
          onClick={(e) => {
            // open below the button, right-aligned to it by the menu's own edge clamping
            const r = e.currentTarget.getBoundingClientRect();
            showMenu({ clientX: r.left, clientY: r.bottom + 2 }, appMenuItems());
          }}
        >
          <CircleHelp size={17} />
        </button>
      )}
      <button className="tabbar-btn" title={t("tabSettings", { keys: formatKeys(["mod", ","]) })} onClick={() => openSettings()}>
        <Settings size={17} />
      </button>
    </div>
    <Overlays />
    </>
  );
}

/** Icon + name of one tab: subscribes to just that repo's name / busy / loaded flags (not the whole repos map). */
const TabLabel = memo(function TabLabel({ root }: { root: string }) {
  const t = useT(m);
  const { name, busy, unloaded } = useRepos(
    useShallow((s) => {
      const r = s.repos[root];
      // restored at startup and not opened yet, or unloaded after being inactive for long: loads on activation
      return { name: r?.info.name ?? "", busy: !!r?.busy, unloaded: !!r && !r.loaded && !r.loading };
    }),
  );
  // the tab menu's "在 IDE 中打开" names this repo's editor, which depends on its project type
  useEffect(() => {
    void loadRecommendations(root);
  }, [root]);
  return (
    <>
      {busy ? (
        <LoaderCircle size={15} className="spin repo-tab-icon" />
      ) : (
        <GitBranch size={15} className="repo-tab-icon" style={unloaded ? { opacity: 0.5 } : undefined} />
      )}
      <span
        className="repo-tab-name ellipsis"
        style={unloaded ? { opacity: 0.7 } : undefined}
        title={unloaded ? t("tabNotLoaded", { path: root }) : undefined}
      >
        {name || basename(root)}
      </span>
    </>
  );
});
