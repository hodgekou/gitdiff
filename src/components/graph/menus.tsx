// Context menus for graph rows and ref pills.
import {
  Archive, ArrowDownToLine, Check, Cherry, Copy, EyeOff, FolderGit2, GitBranch, GitCompareArrows, GitMerge, GitPullRequestArrow,
  Pencil, RotateCcw, Tag, Trash2, Undo2, Upload,
} from "lucide-react";
import type { RefInfo } from "../../api/git";
import { git } from "../../api/git";
import * as ops from "../../store/ops";
import { repos } from "../../store/repo";
import { settings } from "../../store/settings";
import type { MenuItem } from "../ui";
import { groupRefsList, type GraphItem, type RefGroup } from "./model";
import { m } from "../../i18n/locales/graph";
import { m as wm } from "../../i18n/locales/worktree";
import { addWorktree } from "../../store/worktreeOps";
import { canCompareTag, compareTag } from "../../store/compare";
import { m as cmpM } from "../../i18n/locales/compare";

const t = m.t;

const I = 14;

const currentBranch = (root: string) => repos().repos[root]?.state?.head.branch ?? null;
/** State loaded and HEAD has no commit yet (sha null before the first commit). */
const unbornHead = (root: string) => {
  const state = repos().repos[root]?.state;
  return !!state && !state.head.sha;
};

/** Actions for one branch (local or remote). */
export function branchMenu(root: string, ref: RefInfo): MenuItem[] {
  const cur = currentBranch(root);
  const isCur = ref.kind === "local" && ref.isHead;
  const items: MenuItem[] = [
    { label: t("checkoutRef", { name: ref.name }), icon: <Check size={I} />, disabled: isCur, onClick: () => ops.checkout(root, { ref }) },
    {
      label: cur ? t("mergeInto", { source: ref.name, target: cur }) : t("mergeIntoCurrent"),
      icon: <GitMerge size={I} />,
      disabled: isCur || !cur,
      onClick: () => ops.merge(root, ref),
    },
    {
      label: cur ? t("rebaseOnto", { target: cur, source: ref.name }) : t("rebaseCurrentOnto"),
      icon: <GitPullRequestArrow size={I} />,
      disabled: isCur || !cur,
      onClick: () => ops.rebase(root, ref),
    },
  ];
  if (ref.kind === "local") {
    items.push({ label: t("rename"), icon: <Pencil size={I} />, onClick: () => ops.renameBranch(root, ref) });
  }
  if (isCur) {
    items.push({ label: t("push"), icon: <Upload size={I} />, onClick: () => ops.push(root, ref.name) });
  }
  items.push(
    "sep",
    {
      label: t("hideBranch"),
      icon: <EyeOff size={I} />,
      onClick: () => {
        settings().setHidden(root, ref.full, true);
        void repos().refreshLog(root);
      },
    },
    { label: ref.kind === "remote" ? t("deleteRemoteBranch") : t("deleteBranch"), icon: <Trash2 size={I} />, danger: true, disabled: isCur, onClick: () => ops.deleteBranch(root, ref) },
  );
  return items;
}

function tagMenu(root: string, ref: RefInfo): MenuItem[] {
  return [
    { label: cmpM.t("menu"), icon: <GitCompareArrows size={I} />, disabled: !canCompareTag(root), onClick: () => void compareTag(root, ref) },
    { label: t("pushTag"), icon: <Upload size={I} />, onClick: () => ops.pushTag(root, ref) },
    { label: t("deleteTag"), icon: <Trash2 size={I} />, danger: true, onClick: () => ops.deleteTag(root, ref) },
  ];
}

/** One submenu entry per ref on the row. */
function refEntries(root: string, groups: RefGroup[]): MenuItem[] {
  const refs = groups.flatMap(groupRefsList);
  if (refs.length === 0) return [];
  return [
    "sep",
    ...refs.map<MenuItem>((r) => ({
      label: r.name,
      icon: r.kind === "tag" ? <Tag size={I} /> : <GitBranch size={I} />,
      hint: r.isHead ? t("current") : undefined,
      submenu: r.kind === "tag" ? tagMenu(root, r) : branchMenu(root, r),
    })),
  ];
}

async function copyMessage(root: string, sha: string, subject: string) {
  let text = subject;
  try {
    text = (await git.commitDetail(root, sha)).message.trim() || subject;
  } catch {
    /* fall back to the subject */
  }
  await ops.copy(text, t("whatMessage"));
}

export function rowMenu(root: string, item: GraphItem, groups: RefGroup[]): MenuItem[] {
  if (item.kind === "wip") {
    return [
      { label: t("stashAll"), icon: <Archive size={I} />, onClick: () => ops.stash(root) },
      { label: t("stashWithMessage"), icon: <Archive size={I} />, onClick: () => ops.stash(root, true) },
      "sep",
      {
        label: t("discardAll"),
        icon: <Trash2 size={I} />,
        danger: true,
        // Unborn HEAD: discard-all is `git stash push`, which needs a commit.
        disabled: unbornHead(root),
        hint: unbornHead(root) ? t("discardAllUnborn") : undefined,
        onClick: () => ops.discardAll(root),
      },
    ];
  }
  if (item.kind === "stash") {
    const { sha } = item.stash;
    return [
      { label: t("stashApply"), icon: <ArrowDownToLine size={I} />, onClick: () => ops.stashApply(root, sha) },
      { label: t("stashPop"), icon: <Archive size={I} />, onClick: () => ops.stashPop(root, sha) },
      { label: t("copySha"), icon: <Copy size={I} />, onClick: () => ops.copy(sha, t("whatSha")) },
      "sep",
      { label: t("stashDrop"), icon: <Trash2 size={I} />, danger: true, onClick: () => ops.stashDrop(root, sha) },
    ];
  }
  const c = item.commit;
  const cur = currentBranch(root) ?? "HEAD";
  return [
    { label: t("checkoutCommit"), icon: <Check size={I} />, onClick: () => ops.checkout(root, { sha: c.sha }) },
    { label: t("createBranchHere"), icon: <GitBranch size={I} />, onClick: () => ops.createBranch(root, c.sha) },
    { label: wm.t("menuNewFromCommit"), icon: <FolderGit2 size={I} />, onClick: () => void addWorktree(root, { sha: c.sha }) },
    { label: t("createTag"), icon: <Tag size={I} />, onClick: () => ops.createTag(root, c.sha) },
    { label: t("createAnnotatedTag"), icon: <Tag size={I} />, onClick: () => ops.createTag(root, c.sha, true) },
    "sep",
    { label: t("cherryPick"), icon: <Cherry size={I} />, onClick: () => ops.cherryPick(root, c.sha) },
    { label: t("revert"), icon: <Undo2 size={I} />, onClick: () => ops.revert(root, c.sha, c.parents.length > 1) },
    {
      label: t("resetTo", { branch: cur }),
      icon: <RotateCcw size={I} />,
      submenu: [
        { label: t("resetSoft"), hint: t("resetSoftHint"), onClick: () => ops.reset(root, c.sha, "soft") },
        { label: t("resetMixed"), hint: t("resetMixedHint"), onClick: () => ops.reset(root, c.sha, "mixed") },
        { label: t("resetHard"), hint: t("resetHardHint"), danger: true, onClick: () => ops.reset(root, c.sha, "hard") },
      ],
    },
    "sep",
    { label: t("copySha"), icon: <Copy size={I} />, onClick: () => ops.copy(c.sha, t("whatSha")) },
    { label: t("copyMessage"), icon: <Copy size={I} />, onClick: () => void copyMessage(root, c.sha, c.subject) },
    ...refEntries(root, groups),
  ];
}

/** Menu shown when ref `source` is dropped onto the pill of `target`. */
export function dropMenu(root: string, source: RefInfo, target: RefGroup): MenuItem[] {
  const local = target.local;
  const x = source.name;
  const y = local?.name ?? target.label;
  const hint = local ? undefined : t("dropTargetNotLocal");
  return [
    { label: t("mergeInto", { source: x, target: y }), icon: <GitMerge size={I} />, disabled: !local, hint, onClick: () => ops.merge(root, source, y) },
    { label: t("rebaseOnto", { target: y, source: x }), icon: <GitPullRequestArrow size={I} />, disabled: !local, hint, onClick: () => ops.rebase(root, source, y) },
  ];
}
