// Context menus for graph rows and ref pills.
import {
  Archive, ArrowDownToLine, Check, Cherry, Copy, EyeOff, GitBranch, GitMerge, GitPullRequestArrow,
  Pencil, RotateCcw, Tag, Trash2, Undo2, Upload,
} from "lucide-react";
import type { RefInfo } from "../../api/git";
import { git } from "../../api/git";
import * as ops from "../../store/ops";
import { repos } from "../../store/repo";
import { settings } from "../../store/settings";
import type { MenuItem } from "../ui";
import { groupRefsList, type GraphItem, type RefGroup } from "./model";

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
    { label: `检出 ${ref.name}`, icon: <Check size={I} />, disabled: isCur, onClick: () => ops.checkout(root, { ref }) },
    {
      label: cur ? `合并 ${ref.name} 到 ${cur}` : "合并到当前分支",
      icon: <GitMerge size={I} />,
      disabled: isCur || !cur,
      onClick: () => ops.merge(root, ref),
    },
    {
      label: cur ? `把 ${cur} rebase 到 ${ref.name}` : "把当前分支 rebase 到此",
      icon: <GitPullRequestArrow size={I} />,
      disabled: isCur || !cur,
      onClick: () => ops.rebase(root, ref),
    },
  ];
  if (ref.kind === "local") {
    items.push({ label: "重命名…", icon: <Pencil size={I} />, onClick: () => ops.renameBranch(root, ref) });
  }
  if (isCur) {
    items.push({ label: "推送", icon: <Upload size={I} />, onClick: () => ops.push(root, ref.name) });
  }
  items.push(
    "sep",
    {
      label: "隐藏此分支",
      icon: <EyeOff size={I} />,
      onClick: () => {
        settings().setHidden(root, ref.full, true);
        void repos().refreshLog(root);
      },
    },
    { label: ref.kind === "remote" ? "删除远程分支…" : "删除…", icon: <Trash2 size={I} />, danger: true, disabled: isCur, onClick: () => ops.deleteBranch(root, ref) },
  );
  return items;
}

function tagMenu(root: string, ref: RefInfo): MenuItem[] {
  return [
    { label: "推送标签", icon: <Upload size={I} />, onClick: () => ops.pushTag(root, ref) },
    { label: "删除标签…", icon: <Trash2 size={I} />, danger: true, onClick: () => ops.deleteTag(root, ref) },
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
      hint: r.isHead ? "当前" : undefined,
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
  await ops.copy(text, "提交信息");
}

export function rowMenu(root: string, item: GraphItem, groups: RefGroup[]): MenuItem[] {
  if (item.kind === "wip") {
    return [
      { label: "Stash 所有改动", icon: <Archive size={I} />, onClick: () => ops.stash(root) },
      { label: "Stash（填写说明）…", icon: <Archive size={I} />, onClick: () => ops.stash(root, true) },
      "sep",
      {
        label: "丢弃所有改动…",
        icon: <Trash2 size={I} />,
        danger: true,
        // Unborn HEAD: discard-all is `git stash push`, which needs a commit.
        disabled: unbornHead(root),
        hint: unbornHead(root) ? "首次提交前无法丢弃全部改动" : undefined,
        onClick: () => ops.discardAll(root),
      },
    ];
  }
  if (item.kind === "stash") {
    const { sha } = item.stash;
    return [
      { label: "应用 Stash", icon: <ArrowDownToLine size={I} />, onClick: () => ops.stashApply(root, sha) },
      { label: "Pop Stash", icon: <Archive size={I} />, onClick: () => ops.stashPop(root, sha) },
      { label: "复制 SHA", icon: <Copy size={I} />, onClick: () => ops.copy(sha, "SHA") },
      "sep",
      { label: "删除 Stash…", icon: <Trash2 size={I} />, danger: true, onClick: () => ops.stashDrop(root, sha) },
    ];
  }
  const c = item.commit;
  const cur = currentBranch(root) ?? "HEAD";
  return [
    { label: "检出此提交", icon: <Check size={I} />, onClick: () => ops.checkout(root, { sha: c.sha }) },
    { label: "在此处新建分支…", icon: <GitBranch size={I} />, onClick: () => ops.createBranch(root, c.sha) },
    { label: "新建标签…", icon: <Tag size={I} />, onClick: () => ops.createTag(root, c.sha) },
    { label: "新建附注标签…", icon: <Tag size={I} />, onClick: () => ops.createTag(root, c.sha, true) },
    "sep",
    { label: "Cherry-pick", icon: <Cherry size={I} />, onClick: () => ops.cherryPick(root, c.sha) },
    { label: "Revert", icon: <Undo2 size={I} />, onClick: () => ops.revert(root, c.sha, c.parents.length > 1) },
    {
      label: `Reset ${cur} 到此提交`,
      icon: <RotateCcw size={I} />,
      submenu: [
        { label: "Soft", hint: "保留暂存区和工作区", onClick: () => ops.reset(root, c.sha, "soft") },
        { label: "Mixed", hint: "保留工作区", onClick: () => ops.reset(root, c.sha, "mixed") },
        { label: "Hard", hint: "丢弃所有改动", danger: true, onClick: () => ops.reset(root, c.sha, "hard") },
      ],
    },
    "sep",
    { label: "复制 SHA", icon: <Copy size={I} />, onClick: () => ops.copy(c.sha, "SHA") },
    { label: "复制提交信息", icon: <Copy size={I} />, onClick: () => void copyMessage(root, c.sha, c.subject) },
    ...refEntries(root, groups),
  ];
}

/** Menu shown when ref `source` is dropped onto the pill of `target`. */
export function dropMenu(root: string, source: RefInfo, target: RefGroup): MenuItem[] {
  const local = target.local;
  const x = source.name;
  const y = local?.name ?? target.label;
  const hint = local ? undefined : "目标不是本地分支";
  return [
    { label: `合并 ${x} 到 ${y}`, icon: <GitMerge size={I} />, disabled: !local, hint, onClick: () => ops.merge(root, source, y) },
    { label: `把 ${y} rebase 到 ${x}`, icon: <GitPullRequestArrow size={I} />, disabled: !local, hint, onClick: () => ops.rebase(root, source, y) },
  ];
}
