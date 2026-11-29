// Context-menu builders for sidebar items.
import {
  ArrowDownToLine, ArrowUpFromLine, Check, Copy, Eye, EyeOff, GitBranchPlus, GitMerge, Pencil, CloudDownload, Trash2, Link,
} from "lucide-react";
import { git, type RefInfo, type StashInfo } from "../../api/git";
import { useRepos } from "../../store/repo";
import { useSettings } from "../../store/settings";
import * as ops from "../../store/ops";
import type { MenuItem } from "../ui";

export const REF_MIME = "application/x-gitdiff-ref";

/** Hide/show refs in the graph and reload the log. */
export function setRefsHidden(root: string, fulls: string[], hidden: boolean) {
  const s = useSettings.getState();
  for (const f of fulls) s.setHidden(root, f, hidden);
  void useRepos.getState().refreshLog(root);
}

export function showAllRefs(root: string) {
  const s = useSettings.getState();
  s.set({ hiddenRefs: { ...s.hiddenRefs, [root]: [] } });
  void useRepos.getState().refreshLog(root);
}

const hideItem = (root: string, ref: RefInfo, hidden: boolean): MenuItem => ({
  label: hidden ? "在提交图中显示" : "在提交图中隐藏",
  icon: hidden ? <Eye size={14} /> : <EyeOff size={14} />,
  onClick: () => setRefsHidden(root, [ref.full], !hidden),
});

export function localMenu(root: string, ref: RefInfo, hidden: boolean): MenuItem[] {
  const head = useRepos.getState().repos[root]?.state?.head;
  const cur = head?.branch ?? null;
  return [
    { label: "检出", icon: <Check size={14} />, disabled: ref.isHead, onClick: () => void ops.checkout(root, { ref }) },
    "sep",
    {
      label: "Pull (当前分支)",
      icon: <ArrowDownToLine size={14} />,
      disabled: !ref.isHead || !ref.upstream,
      onClick: () => void ops.pull(root),
    },
    { label: "Push", icon: <ArrowUpFromLine size={14} />, onClick: () => void ops.push(root, ref.name) },
    "sep",
    {
      label: cur ? `合并 ${ref.name} 到 ${cur}` : "合并到当前分支",
      icon: <GitMerge size={14} />,
      disabled: ref.isHead || !cur,
      onClick: () => void ops.merge(root, ref),
    },
    {
      label: cur ? `把 ${cur} rebase 到 ${ref.name}` : "把当前分支 rebase 到此",
      disabled: ref.isHead || !cur,
      onClick: () => void ops.rebase(root, ref),
    },
    "sep",
    { label: "在此新建分支…", icon: <GitBranchPlus size={14} />, onClick: () => void ops.createBranch(root, ref.name) },
    { label: "重命名…", icon: <Pencil size={14} />, onClick: () => void ops.renameBranch(root, ref) },
    { label: "设置上游…", icon: <Link size={14} />, hint: ref.upstream ?? undefined, onClick: () => void ops.setUpstream(root, ref) },
    { label: "删除", icon: <Trash2 size={14} />, danger: true, disabled: ref.isHead, onClick: () => void ops.deleteBranch(root, ref) },
    "sep",
    { label: "复制分支名", icon: <Copy size={14} />, onClick: () => void ops.copy(ref.name, "分支名") },
    hideItem(root, ref, hidden),
  ];
}

export function remoteMenu(root: string, ref: RefInfo, hidden: boolean): MenuItem[] {
  const cur = useRepos.getState().repos[root]?.state?.head.branch ?? null;
  return [
    { label: "检出", icon: <Check size={14} />, onClick: () => void ops.checkout(root, { ref }) },
    "sep",
    {
      label: cur ? `合并 ${ref.name} 到 ${cur}` : "合并到当前分支",
      icon: <GitMerge size={14} />,
      disabled: !cur,
      onClick: () => void ops.merge(root, ref),
    },
    {
      label: cur ? `把 ${cur} rebase 到 ${ref.name}` : "rebase 到此",
      disabled: !cur,
      onClick: () => void ops.rebase(root, ref),
    },
    "sep",
    { label: "删除远程分支", icon: <Trash2 size={14} />, danger: true, onClick: () => void ops.deleteBranch(root, ref) },
    "sep",
    { label: "复制名称", icon: <Copy size={14} />, onClick: () => void ops.copy(ref.name, "分支名") },
    hideItem(root, ref, hidden),
  ];
}

export function remoteNodeMenu(root: string, remote: string, fulls: string[], allHidden: boolean): MenuItem[] {
  return [
    {
      label: `Fetch ${remote}`,
      icon: <CloudDownload size={14} />,
      onClick: () =>
        void ops.run(root, `Fetch ${remote}`, () => git.action(root, { type: "fetch", remote, prune: true }), {
          success: `已 fetch ${remote}`,
          network: true,
        }),
    },
    "sep",
    {
      label: allHidden ? "在提交图中显示全部" : "在提交图中隐藏全部",
      icon: allHidden ? <Eye size={14} /> : <EyeOff size={14} />,
      disabled: fulls.length === 0,
      onClick: () => setRefsHidden(root, fulls, !allHidden),
    },
    { label: "复制名称", icon: <Copy size={14} />, onClick: () => void ops.copy(remote, "remote 名") },
  ];
}

export function stashMenu(root: string, s: StashInfo): MenuItem[] {
  return [
    { label: "Apply", onClick: () => void ops.stashApply(root, s.sha) },
    { label: "Pop", onClick: () => void ops.stashPop(root, s.sha) },
    "sep",
    { label: "删除", icon: <Trash2 size={14} />, danger: true, onClick: () => void ops.stashDrop(root, s.sha) },
  ];
}

export function tagMenu(root: string, ref: RefInfo, hidden: boolean): MenuItem[] {
  const hasRemote = (useRepos.getState().repos[root]?.state?.remotes.length ?? 0) > 0;
  return [
    { label: "检出 (detached)", icon: <Check size={14} />, onClick: () => void ops.checkout(root, { ref }) },
    "sep",
    { label: "推送到 remote", icon: <ArrowUpFromLine size={14} />, disabled: !hasRemote, onClick: () => void ops.pushTag(root, ref) },
    "sep",
    { label: "删除本地标签", icon: <Trash2 size={14} />, danger: true, onClick: () => void ops.deleteTag(root, ref) },
    { label: "删除远程标签", icon: <Trash2 size={14} />, danger: true, disabled: !hasRemote, onClick: () => void ops.deleteRemoteTag(root, ref) },
    "sep",
    { label: "复制名称", icon: <Copy size={14} />, onClick: () => void ops.copy(ref.name, "标签名") },
    hideItem(root, ref, hidden),
  ];
}

/** Menu shown after dropping branch `src` onto local branch `dst`. */
export function dropMenu(root: string, src: RefInfo, dst: RefInfo): MenuItem[] {
  return [
    { label: `合并 ${src.name} 到 ${dst.name}`, icon: <GitMerge size={14} />, onClick: () => void ops.merge(root, src, dst.name) },
    { label: `把 ${dst.name} rebase 到 ${src.name}`, onClick: () => void ops.rebase(root, src, dst.name) },
  ];
}
