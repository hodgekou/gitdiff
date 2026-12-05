import { m as sshMessages } from "../../i18n/locales/ssh";
// Context-menu builders for sidebar items.
import {
  ArrowDownToLine, ArrowUpFromLine, BrushCleaning, Check, Copy, Eye, EyeOff, FolderGit2, GitBranchPlus, GitCompareArrows, GitMerge, Pencil, CloudDownload, Plus, Trash2, Link,
} from "lucide-react";
import { git, type RefInfo, type StashInfo } from "../../api/git";
import { useRepos } from "../../store/repo";
import { useSettings } from "../../store/settings";
import * as ops from "../../store/ops";
import type { MenuItem } from "../ui";
import { m } from "../../i18n/locales/sidebar";
import { m as cm } from "../../i18n/locales/cleanup";
import { openBranchCleanup } from "../BranchCleanupDialog";
import { m as wm } from "../../i18n/locales/worktree";
import { addWorktree } from "../../store/worktreeOps";
import { canCompareTag, compareTag } from "../../store/compare";
import { m as cmpM } from "../../i18n/locales/compare";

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
  label: hidden ? m.t("showInGraph") : m.t("hideInGraph"),
  icon: hidden ? <Eye size={16} /> : <EyeOff size={16} />,
  onClick: () => setRefsHidden(root, [ref.full], !hidden),
});

export function localMenu(root: string, ref: RefInfo, hidden: boolean): MenuItem[] {
  const head = useRepos.getState().repos[root]?.state?.head;
  const cur = head?.branch ?? null;
  return [
    { label: m.t("checkout"), icon: <Check size={16} />, disabled: ref.isHead, onClick: () => void ops.checkout(root, { ref }) },
    "sep",
    {
      label: m.t("pullCurrent"),
      icon: <ArrowDownToLine size={16} />,
      disabled: !ref.isHead || !ref.upstream,
      onClick: () => void ops.pull(root),
    },
    { label: m.t("push"), icon: <ArrowUpFromLine size={16} />, onClick: () => void ops.push(root, ref.name) },
    "sep",
    {
      label: cur ? m.t("mergeInto", { src: ref.name, dst: cur }) : m.t("mergeIntoCurrent"),
      icon: <GitMerge size={16} />,
      disabled: ref.isHead || !cur,
      onClick: () => void ops.merge(root, ref),
    },
    {
      label: cur ? m.t("rebaseOnto", { dst: cur, src: ref.name }) : m.t("rebaseCurrentOntoThis"),
      disabled: ref.isHead || !cur,
      onClick: () => void ops.rebase(root, ref),
    },
    "sep",
    { label: m.t("newBranchHere"), icon: <GitBranchPlus size={16} />, onClick: () => void ops.createBranch(root, ref.name) },
    {
      label: wm.t("menuNewFromBranch", { name: ref.name }),
      icon: <FolderGit2 size={16} />,
      // a branch lives in one worktree at a time: this tab's (HEAD) or another one's
      disabled: ref.isHead || (useRepos.getState().repos[root]?.state?.worktrees ?? []).some((w) => w.branch === ref.name && !w.prunable),
      onClick: () => void addWorktree(root, { branch: ref }),
    },
    { label: m.t("rename"), icon: <Pencil size={16} />, onClick: () => void ops.renameBranch(root, ref) },
    { label: m.t("setUpstream"), icon: <Link size={16} />, hint: ref.upstream ?? undefined, onClick: () => void ops.setUpstream(root, ref) },
    { label: m.t("delete"), icon: <Trash2 size={16} />, danger: true, disabled: ref.isHead, onClick: () => void ops.deleteBranch(root, ref) },
    "sep",
    { label: m.t("copyBranchName"), icon: <Copy size={16} />, onClick: () => void ops.copy(ref.name, m.t("whatBranchName")) },
    hideItem(root, ref, hidden),
  ];
}

export function remoteMenu(root: string, ref: RefInfo, hidden: boolean): MenuItem[] {
  const cur = useRepos.getState().repos[root]?.state?.head.branch ?? null;
  return [
    { label: m.t("checkout"), icon: <Check size={16} />, onClick: () => void ops.checkout(root, { ref }) },
    "sep",
    {
      label: cur ? m.t("mergeInto", { src: ref.name, dst: cur }) : m.t("mergeIntoCurrent"),
      icon: <GitMerge size={16} />,
      disabled: !cur,
      onClick: () => void ops.merge(root, ref),
    },
    {
      label: cur ? m.t("rebaseOnto", { dst: cur, src: ref.name }) : m.t("rebaseOntoThis"),
      disabled: !cur,
      onClick: () => void ops.rebase(root, ref),
    },
    "sep",
    { label: m.t("deleteRemoteBranch"), icon: <Trash2 size={16} />, danger: true, onClick: () => void ops.deleteBranch(root, ref) },
    "sep",
    { label: m.t("copyName"), icon: <Copy size={16} />, onClick: () => void ops.copy(ref.name, m.t("whatBranchName")) },
    hideItem(root, ref, hidden),
  ];
}

export function remoteNodeMenu(root: string, remote: string, fulls: string[], allHidden: boolean): MenuItem[] {
  // Leftover refs/remotes/<name>/* of a remote that is no longer configured can't be edited or removed.
  const configured = useRepos.getState().repos[root]?.state?.remotes.includes(remote) ?? false;
  return [
    {
      label: m.t("fetchRemote", { remote }),
      icon: <CloudDownload size={16} />,
      onClick: () =>
        void ops.run(root, m.t("fetchRemote", { remote }), () => git.action(root, { type: "fetch", remote, prune: true }), {
          success: m.t("fetchedRemote", { remote }),
          network: true,
        }),
    },
    "sep",
    {
      label: allHidden ? m.t("showAllInGraph") : m.t("hideAllInGraph"),
      icon: allHidden ? <Eye size={16} /> : <EyeOff size={16} />,
      disabled: fulls.length === 0,
      onClick: () => setRefsHidden(root, fulls, !allHidden),
    },
    { label: m.t("copyName"), icon: <Copy size={16} />, onClick: () => void ops.copy(remote, m.t("whatRemoteName")) },
    "sep",
    { label: sshMessages.t("pushAccount"), disabled: !configured, onClick: () => void ops.choosePushAccount(root, remote) },
    { label: m.t("editRemote"), icon: <Pencil size={16} />, disabled: !configured, onClick: () => void ops.editRemote(root, remote) },
    { label: m.t("addRemote"), icon: <Plus size={16} />, onClick: () => void ops.addRemote(root) },
    { label: m.t("removeRemote"), icon: <Trash2 size={16} />, danger: true, disabled: !configured, onClick: () => void ops.removeRemote(root, remote) },
  ];
}

/** Context menu of the LOCAL section header. */
export function localSectionMenu(root: string): MenuItem[] {
  return [{ label: cm.t("openMenu"), icon: <BrushCleaning size={16} />, onClick: () => openBranchCleanup(root, "local") }];
}

export function remoteSectionMenu(root: string): MenuItem[] {
  const hasRemote = (useRepos.getState().repos[root]?.state?.remotes.length ?? 0) > 0;
  return [
    { label: m.t("addRemote"), icon: <Plus size={16} />, onClick: () => void ops.addRemote(root) },
    "sep",
    { label: cm.t("openMenu"), icon: <BrushCleaning size={16} />, disabled: !hasRemote, onClick: () => openBranchCleanup(root, "remote") },
  ];
}

export function stashMenu(root: string, s: StashInfo): MenuItem[] {
  return [
    { label: m.t("stashApply"), onClick: () => void ops.stashApply(root, s.sha) },
    { label: m.t("stashPop"), onClick: () => void ops.stashPop(root, s.sha) },
    "sep",
    { label: m.t("delete"), icon: <Trash2 size={16} />, danger: true, onClick: () => void ops.stashDrop(root, s.sha) },
  ];
}

export function tagMenu(root: string, ref: RefInfo, hidden: boolean): MenuItem[] {
  const hasRemote = (useRepos.getState().repos[root]?.state?.remotes.length ?? 0) > 0;
  return [
    { label: m.t("checkoutDetached"), icon: <Check size={16} />, onClick: () => void ops.checkout(root, { ref }) },
    { label: cmpM.t("menu"), icon: <GitCompareArrows size={16} />, disabled: !canCompareTag(root), onClick: () => void compareTag(root, ref) },
    "sep",
    { label: m.t("pushTagToRemote"), icon: <ArrowUpFromLine size={16} />, disabled: !hasRemote, onClick: () => void ops.pushTag(root, ref) },
    "sep",
    { label: m.t("deleteLocalTag"), icon: <Trash2 size={16} />, danger: true, onClick: () => void ops.deleteTag(root, ref) },
    { label: m.t("deleteRemoteTag"), icon: <Trash2 size={16} />, danger: true, disabled: !hasRemote, onClick: () => void ops.deleteRemoteTag(root, ref) },
    "sep",
    { label: m.t("copyName"), icon: <Copy size={16} />, onClick: () => void ops.copy(ref.name, m.t("whatTagName")) },
    hideItem(root, ref, hidden),
  ];
}

/** Menu shown after dropping branch `src` onto local branch `dst`. */
export function dropMenu(root: string, src: RefInfo, dst: RefInfo): MenuItem[] {
  return [
    { label: m.t("mergeInto", { src: src.name, dst: dst.name }), icon: <GitMerge size={16} />, onClick: () => void ops.merge(root, src, dst.name) },
    { label: m.t("rebaseOnto", { dst: dst.name, src: src.name }), onClick: () => void ops.rebase(root, src, dst.name) },
  ];
}
