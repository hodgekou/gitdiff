// Worktree actions: open / go to a worktree's tab, add, remove, lock, clean up.
//
// Every worktree is its own tab (store/repo.ts), so "switching" is opening or activating a tab and
// never changes what another tab shows. Closing a tab keeps the worktree; removing a worktree closes
// its tab.
import { open as openFolder } from "@tauri-apps/plugin-dialog";
import { git, errMsg, type RefInfo, type WorktreeInfo } from "../api/git";
import { repos, useRepos } from "./repo";
import * as ops from "./ops";
import { chooseDialog, confirmDialog, openDialog, toast } from "../components/ui";
import { isAbsolutePath } from "../lib/settingsSchema";
import { baseName, defaultWorktreePath, familyKey, isDirtyRemoveError, samePath } from "../lib/worktree";
import { changeCount } from "../components/graph/model";
import { shortSha } from "../lib/format";
import { m } from "../i18n/locales/worktree";
import { common } from "../i18n/locales/common";
import { m as opsM } from "../i18n/locales/ops";

const EMPTY: WorktreeInfo[] = [];
/** Worktrees of the repository `root` belongs to (empty: no linked worktrees, or not loaded yet). */
export const worktreesOf = (root: string): WorktreeInfo[] => repos().repos[root]?.state?.worktrees ?? EMPTY;

export function tabOf(path: string): string | null {
  return repos().tabs.find((t) => samePath(t, path)) ?? null;
}

/**
 * Where git runs for actions on *another* worktree: the main worktree, which always exists (the
 * target itself may be the directory being deleted).
 */
function runnerFor(root: string): string {
  const r = repos().repos[root];
  return r?.info.mainRoot || worktreesOf(root).find((w) => w.isMain)?.path || root;
}

/** Open tabs of the same repository (they all show its worktree list and branches). */
function familyTabs(root: string): string[] {
  const s = repos();
  const info = s.repos[root]?.info;
  if (!info) return [];
  const key = familyKey(info);
  return s.tabs.filter((t) => {
    const i = s.repos[t]?.info;
    return !!i && familyKey(i) === key;
  });
}
function refreshFamily(root: string) {
  for (const t of familyTabs(root)) void repos().refreshRefs(t);
}

/** Open the worktree in a tab, or go to its tab; the tab's own worktree shows its uncommitted changes. */
export async function goToWorktree(root: string, wt: WorktreeInfo): Promise<void> {
  if (wt.prunable) return missingWorktree(root, wt);
  if (samePath(wt.path, root)) {
    repos().select(root, { kind: "wip" }, true);
    return;
  }
  const open = tabOf(wt.path);
  if (open) useRepos.getState().setActive(open);
  else await useRepos.getState().openRepo(wt.path);
}

// --- add
/** Native folder picker for a new worktree's folder (an empty or new one), opened at `near`. */
async function pickWorktreeFolder(near: string): Promise<string | null> {
  try {
    const r = await openFolder({ directory: true, multiple: false, canCreateDirectories: true, title: m.t("addPathPickTitle"), defaultPath: near || undefined });
    return typeof r === "string" ? r : null;
  } catch (e) {
    toast.error(errMsg(e));
    return null;
  }
}

const BAD_BRANCH = /[\s~^:?*[\\]|\.\.|@\{|^[-/.]|[/.]$|\.lock$/;

/**
 * New worktree. `from.branch`: check that existing local branch out in it; `from.sha`: start at that
 * commit (new branch, or detached when the name is left empty); nothing: a new branch from HEAD.
 */
export async function addWorktree(root: string, from: { branch?: RefInfo; sha?: string } = {}): Promise<boolean> {
  const r = repos().repos[root];
  if (!r) return false;
  const mainRoot = r.info.mainRoot || worktreesOf(root).find((w) => w.isMain)?.path || (r.info.commonDir && samePath(r.info.commonDir, r.info.gitDir) ? root : null);
  const existing = from.branch;
  const start = existing ? existing.name : from.sha ?? r.state?.head.branch ?? r.state?.head.sha ?? "HEAD";
  const startLabel = from.sha ? shortSha(from.sha) : start.length === 40 ? shortSha(start) : start;
  const locals = new Set((r.state?.refs ?? []).filter((x) => x.kind === "local").map((x) => x.name));
  const pathFor = (name: string) => (mainRoot ? defaultWorktreePath(mainRoot, name) : "");

  const res = await openDialog({
    title: existing ? m.t("addFromBranchTitle", { name: existing.name }) : from.sha ? m.t("addFromCommitTitle", { sha: shortSha(from.sha) }) : m.t("addTitle"),
    message: existing ? undefined : mainRoot ? m.t("addPathHint", { path: pathFor(m.t("addBranchPlaceholder")) }) : undefined,
    fields: [
      ...(existing ? [] : [{ key: "branch", label: m.t(from.sha ? "addBranchOptionalLabel" : "addBranchLabel", { start: startLabel }), placeholder: m.t("addBranchPlaceholder") }]),
      {
        key: "path",
        label: m.t("addPathLabel"),
        initial: existing ? pathFor(existing.name) : "",
        placeholder: m.t("addPathPlaceholder"),
        browse: { label: m.t("addPathBrowse"), pick: (cur: string) => pickWorktreeFolder(cur.trim() || (mainRoot ? `${mainRoot}.worktrees` : mainRoot ?? "")) },
      },
    ],
    checks: [{ key: "open", label: m.t("addOpenAfter"), initial: true }],
    okText: common.t("create"),
    validate: (v) => {
      const name = (v.branch ?? "").trim();
      const path = v.path.trim();
      if (!existing) {
        if (!name && !from.sha) return m.t("addErrNoBranch");
        if (name && BAD_BRANCH.test(name)) return m.t("addErrBranchChars");
        if (name && locals.has(name)) return m.t("addErrBranchExists", { name });
      }
      if (path && !isAbsolutePath(path)) return m.t("addErrPathNotAbsolute");
      if (!path && !mainRoot) return m.t("addErrNoMain");
      return null;
    },
  });
  if (!res) return false;
  const name = (res.values.branch ?? "").trim();
  const dirSeed = existing ? existing.name : name || `detached-${startLabel}`;
  const path = res.values.path.trim() || pathFor(dirSeed);
  let created = "";
  const ok = await ops.run(
    root,
    m.t("adding"),
    async () => {
      created = (
        await git.action(root, {
          type: "worktreeAdd",
          path,
          newBranch: existing || !name ? null : name,
          start,
          detach: !existing && !name,
        })
      ).trim();
    },
    // creates a branch at most; nothing this tab's undo history depends on moved
    { success: m.t("added", { name: baseName(path) }), barrier: false },
  );
  if (!ok) return false;
  refreshFamily(root);
  if (res.checks.open) await useRepos.getState().openRepo(created || path);
  return true;
}

// --- remove
/** One removal at a time per worktree (a double click must not start two). */
const removing = new Set<string>();

export async function removeWorktree(root: string, wt: WorktreeInfo): Promise<boolean> {
  const name = baseName(wt.path);
  if (wt.isMain) {
    toast.info(m.t("removeMainRefused"));
    return false;
  }
  if (wt.locked) {
    toast.info(m.t("removeLockedRefused", { name }));
    return false;
  }
  if (removing.has(wt.path)) return false;
  // what an open, loaded tab already knows; git has the last word either way (see the force step)
  const tab = tabOf(wt.path);
  // Before anything is deleted: an operation still running there would lose its directory, and
  // the tab could no longer be kept by answering "cancel" afterwards.
  if (tab && ops.isBusy(tab)) {
    toast.info(m.t("removeBusyRefused", { name, op: repos().repos[tab]?.busy ?? opsM.t("queued") }));
    return false;
  }
  const known = tab ? changeCount(repos().repos[tab]?.status ?? null) : 0;
  const res = await openDialog({
    title: m.t("removeTitle", { name }),
    message: m.t(known > 0 ? "removeMsgDirty" : "removeMsg", { path: wt.path, n: known }),
    checks: wt.branch ? [{ key: "branch", label: m.t("removeAlsoBranch", { branch: wt.branch }), initial: false }] : [],
    okText: m.t("removeOk"),
    danger: true,
  });
  if (!res) return false;
  const runner = runnerFor(root);
  // the dialog was open for a while: an operation may have started meanwhile
  const busyTab = tabOf(wt.path);
  if (busyTab && ops.isBusy(busyTab)) {
    toast.info(m.t("removeBusyRefused", { name, op: repos().repos[busyTab]?.busy ?? opsM.t("queued") }));
    return false;
  }
  removing.add(wt.path);
  try {
    try {
      await ops.trackGlobalGitOp(m.t("removeOk"), () => git.action(runner, { type: "worktreeRemove", path: wt.path, force: false }));
    } catch (e) {
      const detail = errMsg(e);
      if (!isDirtyRemoveError(detail)) {
        toast.error(m.t("removeFailed", { error: detail }));
        return false;
      }
      // Never forced without a second, explicit confirmation: this is the step that loses work.
      const force = await confirmDialog({
        title: m.t("removeForceTitle", { name }),
        message: m.t("removeForceMsg", { detail }),
        okText: m.t("removeForceOk"),
        danger: true,
      });
      if (!force) return false;
      try {
        await ops.trackGlobalGitOp(m.t("removeOk"), () => git.action(runner, { type: "worktreeRemove", path: wt.path, force: true }));
      } catch (e2) {
        toast.error(m.t("removeFailed", { error: errMsg(e2) }));
        return false;
      }
    }
    forgetComments(wt.path);
    const open = tabOf(wt.path);
    // the directory is gone: the tab goes with it, without a question that could keep it
    if (open) await ops.closeTab(open, true);
    let branchGone = false;
    if (wt.branch && res.checks.branch) {
      try {
        // not forced: an unmerged branch stays, and the user is told why
        await ops.trackGlobalGitOp(m.t("removeOk"), () => git.action(runner, { type: "deleteBranch", name: wt.branch!, force: false }));
        branchGone = true;
      } catch (e) {
        toast.info(m.t("branchKept", { branch: wt.branch, error: errMsg(e) }));
      }
    }
    toast.ok(branchGone ? m.t("branchDeleted", { name, branch: wt.branch! }) : m.t("removed", { name }));
    refreshFamily(repos().repos[root] ? root : runner);
    return true;
  } finally {
    removing.delete(wt.path);
  }
}

// --- lock / unlock
async function simple(root: string, fn: () => Promise<unknown>, success: string): Promise<boolean> {
  try {
    await ops.trackGlobalGitOp("Worktree", fn);
  } catch (e) {
    toast.error(m.t("actionFailed", { error: errMsg(e) }));
    return false;
  }
  toast.ok(success);
  refreshFamily(root);
  return true;
}

export async function lockWorktree(root: string, wt: WorktreeInfo): Promise<boolean> {
  const name = baseName(wt.path);
  const res = await openDialog({
    title: m.t("lockTitle", { name }),
    message: m.t("lockMsg"),
    fields: [{ key: "reason", label: m.t("lockReasonLabel") }],
    okText: m.t("lockOk"),
  });
  if (!res) return false;
  const reason = res.values.reason.trim();
  return simple(root, () => git.action(runnerFor(root), { type: "worktreeLock", path: wt.path, reason: reason || null }), m.t("locked", { name }));
}

export function unlockWorktree(root: string, wt: WorktreeInfo): Promise<boolean> {
  return simple(root, () => git.action(runnerFor(root), { type: "worktreeUnlock", path: wt.path }), m.t("unlocked", { name: baseName(wt.path) }));
}

// --- missing directories
/** Remove git's entries of worktrees whose directory is gone (`git worktree prune`). Branches stay. */
export async function pruneWorktrees(root: string): Promise<boolean> {
  const n = worktreesOf(root).filter((w) => w.prunable).length;
  if (n === 0) {
    toast.info(m.t("pruneNone"));
    return false;
  }
  const ok = await confirmDialog({ title: m.t("pruneTitle"), message: m.t("pruneMsg", { n }), okText: m.t("pruneOk") });
  if (!ok) return false;
  return prune(root);
}

/** `git worktree prune`; the comments of the worktrees it cleared go with them. */
async function prune(root: string): Promise<boolean> {
  const gone = worktreesOf(root).filter((w) => w.prunable).map((w) => w.path);
  const n = gone.length;
  const ok = await simple(root, () => git.action(runnerFor(root), { type: "worktreePrune" }), m.t("pruned", { n }));
  if (!ok) return ok;
  // only the worktrees git really dropped (a folder that came back in the meantime is kept by git)
  try {
    await repos().refreshState(root);
  } catch {
    return ok;
  }
  const left = worktreesOf(root);
  for (const p of gone) if (!left.some((w) => samePath(w.path, p))) forgetComments(p);
  return ok;
}

/** A worktree whose directory is gone: recreate it from its branch, or clean up git's entry. */
export async function missingWorktree(root: string, wt: WorktreeInfo): Promise<void> {
  const name = baseName(wt.path);
  const branch = wt.branch && (repos().repos[root]?.state?.refs ?? []).some((r) => r.kind === "local" && r.name === wt.branch) ? wt.branch : null;
  const choice = await chooseDialog({
    title: m.t("missingTitle", { name }),
    message: m.t("missingMsg", { path: wt.path }),
    choices: [
      ...(branch ? [{ value: "recreate", label: m.t("missingRecreate"), description: m.t("missingRecreateDesc", { branch }) }] : []),
      { value: "prune", label: m.t("missingPrune"), description: m.t("missingPruneDesc") },
    ],
  });
  if (choice === "prune") {
    await prune(root);
  } else if (choice === "recreate" && branch) {
    await recreateWorktree(root, wt, branch);
  }
}

/** Check the branch out again at the old path. Files that were never committed are not coming back. */
export async function recreateWorktree(root: string, wt: WorktreeInfo, branch = wt.branch): Promise<boolean> {
  if (!branch) return false;
  const runner = runnerFor(root);
  let created = "";
  const ok = await simple(
    root,
    async () => {
      // Takes the place of this one missing registration. Not `worktree prune`: that clears
      // every worktree whose directory is gone, not just the one being recreated.
      created = (
        await git.action(runner, { type: "worktreeAdd", path: wt.path, newBranch: null, start: branch, detach: false, replaceMissing: true })
      ).trim();
    },
    m.t("recreated", { name: baseName(wt.path), branch }),
  );
  if (ok) await useRepos.getState().openRepo(created || wt.path);
  return ok;
}

/** The line comments of a removed worktree go with it (loaded lazily: the review store imports the PR stores). */
export function forgetComments(path: string) {
  void import("./review").then((r) => r.useReview.getState().forgetRoot(path)).catch(() => {});
}
