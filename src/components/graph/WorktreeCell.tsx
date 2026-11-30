// WORKTREE cell: the worktrees that have this row's commit checked out, as chips.
// A chip is a button: it opens that worktree's tab or goes to it (the tab's own worktree shows its
// uncommitted changes). Chips look nothing like branch pills on purpose: a worktree is a folder,
// a branch is a ref, and the two often carry almost the same name.
import { memo } from "react";
import { FolderGit2 } from "lucide-react";
import type { WorktreeInfo } from "../../api/git";
import { useRepos } from "../../store/repo";
import { useUnread } from "../../store/unread";
import { goToWorktree } from "../../store/worktreeOps";
import { baseName, samePath } from "../../lib/worktree";
import { showMenu } from "../ui";
import { worktreeMenu } from "../sidebar/Worktrees";
import { useT } from "../../i18n";
import { m } from "../../i18n/locales/worktree";

function Chip({ root, wt }: { root: string; wt: WorktreeInfo }) {
  const t = useT(m);
  const tab = useRepos((s) => s.tabs.find((x) => samePath(x, wt.path)) ?? null);
  const unread = useUnread((s) => !!tab && !!s.unread[tab]);
  const name = baseName(wt.path);
  const title = t(wt.prunable ? "chipMissing" : wt.isCurrent ? "chipHere" : tab ? "chipGo" : "chipOpen", { name });
  return (
    <button
      className={`cg-wt${wt.isCurrent ? " here" : ""}${wt.prunable ? " gone" : ""}`}
      title={title}
      // the row underneath must not also react (select / its own context menu)
      onClick={(e) => {
        e.stopPropagation();
        void goToWorktree(root, wt);
      }}
      onDoubleClick={(e) => e.stopPropagation()}
      onContextMenu={(e) => showMenu(e, worktreeMenu(root, wt))}
    >
      <FolderGit2 size={13} className="cg-wt-icon" />
      <span className="cg-wt-name">{name}</span>
      {unread && <span className="wt-dot" />}
    </button>
  );
}

function WorktreeCellImpl({ root, list }: { root: string; list: WorktreeInfo[] }) {
  const t = useT(m);
  const rest = list.slice(1);
  return (
    <>
      <Chip root={root} wt={list[0]} />
      {rest.length > 0 && (
        <button
          className="cg-wt-more"
          title={`${t("chipMore", { n: rest.length })}\n${rest.map((w) => baseName(w.path)).join("\n")}`}
          onClick={(e) => {
            e.stopPropagation();
            showMenu(
              e,
              rest.map((w) => ({ label: baseName(w.path), icon: <FolderGit2 size={16} />, onClick: () => void goToWorktree(root, w) })),
            );
          }}
        >
          +{rest.length}
        </button>
      )}
    </>
  );
}

export const WorktreeCell = memo(WorktreeCellImpl);
