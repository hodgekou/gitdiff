// Top tab strip: one tab per open repository.
import { memo, useEffect, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { Copy, FolderOpen, GitBranch, LoaderCircle, Plus, Settings, X } from "lucide-react";
import { git, errMsg } from "../api/git";
import { useRepos } from "../store/repo";
import { useSettings } from "../store/settings";
import { closeTab, copy } from "../store/ops";
import { basename } from "../lib/format";
import { showMenu, toast } from "./ui";
import { isMac, openSettings, formatKeys } from "./shortcuts";
import { Overlays } from "./SettingsDialog";
import { openInEditorItems } from "./editorMenu";
import { loadRecommendations } from "../store/editors";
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

  const reveal = (root: string) => git.revealFile(root, "").catch((e) => toast.error(errMsg(e)));
  const tabMenu = (e: React.MouseEvent, root: string) =>
    showMenu(e, [
      { label: "关闭", hint: formatKeys(["mod", "W"]), icon: <X size={14} />, onClick: () => void closeTab(root) },
      {
        label: "关闭其他标签页",
        disabled: tabs.length < 2,
        onClick: () => {
          void (async () => {
            for (const t of tabs) if (t !== root) await closeTab(t);
          })();
        },
      },
      "sep",
      ...openInEditorItems(root, {}, { generic: true }),
      { label: isMac ? "在 Finder 中显示" : "在资源管理器中显示", icon: <FolderOpen size={14} />, onClick: () => reveal(root) },
      { label: "复制路径", icon: <Copy size={14} />, onClick: () => copy(root, "路径") },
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
                title="关闭"
                aria-label="关闭标签页"
                onMouseDown={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation();
                  void closeTab(root);
                }}
              >
                <X size={12} />
              </button>
            </div>
          );
        })}
        <button
          className={`tabbar-btn${active === null ? " active" : ""}`}
          title={`新标签页 (${formatKeys(["mod", "T"])})`}
          onClick={() => setActive(null)}
        >
          <Plus size={15} />
        </button>
        <div className="tabbar-fill" data-tauri-drag-region />
      </div>
      <button className="tabbar-btn" title={`设置 (${formatKeys(["mod", ","])})`} onClick={() => openSettings()}>
        <Settings size={15} />
      </button>
    </div>
    <Overlays />
    </>
  );
}

/** Icon + name of one tab: subscribes to just that repo's name / busy flag (not the whole repos map). */
const TabLabel = memo(function TabLabel({ root }: { root: string }) {
  const { name, busy } = useRepos(
    useShallow((s) => {
      const r = s.repos[root];
      return { name: r?.info.name ?? "", busy: !!r?.busy };
    }),
  );
  // the tab menu's "在 IDE 中打开" names this repo's editor, which depends on its project type
  useEffect(() => {
    void loadRecommendations(root);
  }, [root]);
  return (
    <>
      {busy ? <LoaderCircle size={13} className="spin repo-tab-icon" /> : <GitBranch size={13} className="repo-tab-icon" />}
      <span className="repo-tab-name ellipsis">{name || basename(root)}</span>
    </>
  );
});
