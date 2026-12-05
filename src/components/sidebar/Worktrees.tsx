// Sidebar "worktrees" section: one row per worktree of the repository. A click opens the worktree's
// tab or goes to it; it never changes what another tab shows.
import { memo } from "react";
import { BrushCleaning, Check, Copy, Eraser, ExternalLink, FolderGit2, FolderOpen, Lock, LockOpen, Pencil, Plus, RotateCcw, Trash2 } from "lucide-react";
import { git, errMsg, type WorktreeInfo } from "../../api/git";
import { useRepos } from "../../store/repo";
import { useUnread } from "../../store/unread";
import * as ops from "../../store/ops";
import * as wops from "../../store/worktreeOps";
import { baseName, samePath, worktreeDirName } from "../../lib/worktree";
import { changeCount } from "../graph/model";
import { showMenu, toast, type MenuItem } from "../ui";
import { isMac } from "../shortcuts";
import { useT } from "../../i18n";
import { m } from "../../i18n/locales/worktree";
import { m as cm } from "../../i18n/locales/cleanup";
import { openBranchCleanup } from "../BranchCleanupDialog";

/** Context menu of one worktree (sidebar row and graph chip). */
export function worktreeMenu(root: string, wt: WorktreeInfo): MenuItem[] {
  if (wt.prunable) {
    return [
      { label: m.t("menuRecreate"), icon: <RotateCcw size={16} />, disabled: !wt.branch, onClick: () => void wops.recreateWorktree(root, wt) },
      { label: m.t("menuPrune"), icon: <Eraser size={16} />, onClick: () => void wops.pruneWorktrees(root) },
      "sep",
      { label: m.t("menuCopyPath"), icon: <Copy size={16} />, onClick: () => void ops.copy(wt.path, m.t("pathWhat")) },
    ];
  }
  const here = samePath(wt.path, root);
  const open = !!wops.tabOf(wt.path);
  return [
    here
      ? { label: m.t("menuShowChanges"), icon: <Pencil size={16} />, onClick: () => void wops.goToWorktree(root, wt) }
      : { label: m.t(open ? "menuGo" : "menuOpen"), icon: <ExternalLink size={16} />, onClick: () => void wops.goToWorktree(root, wt) },
    "sep",
    {
      label: m.t(isMac ? "menuRevealFinder" : "menuRevealExplorer"),
      icon: <FolderOpen size={16} />,
      onClick: () => git.revealFile(wt.path, "").catch((e) => toast.error(errMsg(e))),
    },
    { label: m.t("menuCopyPath"), icon: <Copy size={16} />, onClick: () => void ops.copy(wt.path, m.t("pathWhat")) },
    "sep",
    wt.locked
      ? { label: m.t("menuUnlock"), icon: <LockOpen size={16} />, onClick: () => void wops.unlockWorktree(root, wt) }
      : { label: m.t("menuLock"), icon: <Lock size={16} />, disabled: wt.isMain, onClick: () => void wops.lockWorktree(root, wt) },
    {
      label: m.t("menuRemove"),
      icon: <Trash2 size={16} />,
      danger: true,
      disabled: wt.isMain || wt.locked,
      onClick: () => void wops.removeWorktree(root, wt),
    },
  ];
}

/** Context menu of the section header. */
export function worktreeSectionMenu(root: string): MenuItem[] {
  return [
    { label: m.t("add"), icon: <Plus size={16} />, onClick: () => void wops.addWorktree(root) },
    {
      label: m.t("menuPrune"),
      icon: <Eraser size={16} />,
      disabled: !wops.worktreesOf(root).some((w) => w.prunable),
      onClick: () => void wops.pruneWorktrees(root),
    },
    "sep",
    { label: cm.t("openMenu"), icon: <BrushCleaning size={16} />, onClick: () => openBranchCleanup(root, "worktree") },
  ];
}

/** The two per-worktree signals: files not committed yet (a count), and new changes since last looked at (a dot). */
export function WorktreeSignals({ tab }: { tab: string | null }) {
  const t = useT(m);
  const count = useRepos((s) => (tab ? changeCount(s.repos[tab]?.status ?? null) : 0));
  const unread = useUnread((s) => !!tab && !!s.unread[tab]);
  return (
    <>
      {unread && <span className="wt-dot" role="img" aria-label={t("unreadTip")} title={t("unreadTip")} />}
      {count > 0 && (
        <span className="wt-count" title={t("changesTip", { n: count })}>
          {count}
        </span>
      )}
    </>
  );
}

export const WorktreeRow = memo(function WorktreeRow({ root, wt, paddingLeft }: { root: string; wt: WorktreeInfo; paddingLeft: number }) {
  const t = useT(m);
  const tab = useRepos((s) => s.tabs.find((x) => samePath(x, wt.path)) ?? null);
  const name = baseName(wt.path);
  // the branch only when it says more than the folder name already does
  const sub = wt.branch ? (worktreeDirName(wt.branch) === name || wt.branch === name ? "" : wt.branch) : wt.detached ? t("detached") : "";
  const tip = t(wt.prunable ? "rowMissingTip" : wt.isCurrent ? "rowCurrentTip" : tab ? "rowOpenTip" : "rowClosedTip", { path: wt.path });
  return (
    <div
      className={`sb-row sb-wt${wt.isCurrent ? " current" : ""}${wt.prunable ? " missing" : tab ? "" : " closed"}`}
      style={{ paddingLeft }}
      title={wt.branch ? `${tip}\n${wt.branch}` : tip}
      onClick={() => void wops.goToWorktree(root, wt)}
      onContextMenu={(e) => showMenu(e, worktreeMenu(root, wt))}
    >
      {wt.isCurrent ? <Check size={16} className="sb-icon sb-head-icon" /> : <FolderGit2 size={16} className="sb-icon" />}
      <span className="sb-name ellipsis">
        {name}
        {sub && <span className="sb-wt-sub">{sub}</span>}
      </span>
      {wt.isMain && <span className="sb-wt-tag">{t("rowMain")}</span>}
      {wt.prunable ? <span className="sb-wt-tag">{t("missing")}</span> : <WorktreeSignals tab={tab} />}
      {wt.locked && (
        <span className="sb-wt-lock" title={wt.lockReason ? t("lockedTipReason", { reason: wt.lockReason }) : t("lockedTip")}>
          <Lock size={14} />
        </span>
      )}
    </div>
  );
});
