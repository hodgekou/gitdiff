// High-level git operations shared by toolbar, sidebar, graph and panels.
// Each op: asks for input/confirmation if needed, runs git, toasts the result,
// records undo where it's safe, and refreshes the repo.
import { git, errMsg, FETCH_SKIPPED, type Action, type CleanupBranch, type CommitResult, type HeadGuard, type HeadInfo, type RefInfo, type WorktreeExpect } from "../api/git";
import { refreshAfterWrite, repos, type RepoData, type UndoEntry } from "./repo";
import { settings } from "./settings";
import { toast, promptDialog, confirmDialog, chooseDialog, openDialog } from "../components/ui";
import { isLeaseFailure, isNonFastForward } from "../lib/pushErrors";
import { createGitOpGate } from "../lib/gitOpGate";
import { lastGitSync } from "../lib/autoFetch";
import { opCanContinue, opCanSkip, opLabel } from "../lib/operation";
import { basename } from "../lib/format";
import { ssh } from "../api/ssh";
import { isGithubSshRemote, parsePushRefusal, remoteHostHint } from "../lib/sshView";
import type { RepoRemote } from "../api/ssh";
import { askSwitchHost } from "./ssh";
import { m } from "../i18n/locales/ops";
import { m as sm } from "../i18n/locales/ssh";
import { m as tm } from "../i18n/locales/toolbar";
import { m as wm } from "../i18n/locales/worktree";
import { baseName, branchOwner, samePath } from "../lib/worktree";
import { common } from "../i18n/locales/common";
import { m as cm } from "../i18n/locales/cleanup";
import { shortName } from "../lib/branchCleanup";

const short = (sha: string) => sha.slice(0, 7);

function st(root: string) {
  return repos().repos[root]?.state ?? null;
}
function headSha(root: string) {
  return st(root)?.head.sha ?? null;
}
function currentBranch(root: string) {
  return st(root)?.head.branch ?? null;
}

// --- serialisation
// Git ops of one repo run one at a time (concurrent git commands race on index.lock / refs).
// Network ops are *rejected* with a toast while anything else runs or is queued (they are slow, and
// silently queueing a push behind a pull would surprise the user); every other op is *queued* FIFO so
// quick local actions never get lost. The periodic background fetch bypasses this queue.
interface OpQueue {
  tail: Promise<void>;
  /** running + queued ops */
  pending: number;
}
const queues = new Map<string, OpQueue>();

/** True while an op of this repo is running or queued. */
export function isBusy(root: string): boolean {
  return (queues.get(root)?.pending ?? 0) > 0;
}

/** Non-repo-queue Git operations currently running (e.g. clone, worktree removal, PR fetch). */
let nextGlobalOpId = 1;
const globalGitOps = new Map<number, string>();
const gitOpGate = createGitOpGate();

/** If no Git op is active, close admission for new ones (queues, trackGlobalGitOp, backgroundFetch) before `update_install`. */
export function tryLockGitOpsForUpdate(): string[] | null {
  return gitOpGate.tryLockForUpdate(activeGitOps);
}

/** Reopen Git op admission after an update attempt that did not install. */
export function unlockGitOpsForUpdate(): void {
  gitOpGate.unlockForUpdate();
}

/** Track an out-of-queue Git operation so app update restart never interrupts it. */
export async function trackGlobalGitOp<T>(label: string, fn: () => Promise<T>): Promise<T> {
  if (!gitOpGate.canStartGitOp()) {
    throw new Error(m.t("updateInstallBlocked", { label }));
  }
  const id = nextGlobalOpId++;
  globalGitOps.set(id, label);
  try {
    return await fn();
  } finally {
    globalGitOps.delete(id);
  }
}

/** Labels of all currently running or queued Git operations across every repository. */
export function activeGitOps(): string[] {
  const labels: string[] = [];
  const repoMap = repos().repos;
  for (const [root, q] of queues) {
    if (q.pending > 0) labels.push(repoMap[root]?.busy ?? m.t("queued"));
  }
  for (const _root of bgFetches.keys()) {
    labels.push(m.t("fetch"));
  }
  for (const label of globalGitOps.values()) {
    labels.push(label);
  }
  return labels;
}

function enqueue<T>(root: string, label: string, network: boolean, task: () => Promise<T>): Promise<T> {
  let q = queues.get(root);
  if (!q) queues.set(root, (q = { tail: Promise.resolve(), pending: 0 }));
  const queue = q;
  queue.pending++;
  const p = queue.tail.then(async () => {
    repos().patch(root, { busy: label, cancelable: network });
    try {
      return await task();
    } finally {
      queue.pending--;
      if (queue.pending === 0) {
        if (queues.get(root) === queue) queues.delete(root);
        repos().patch(root, { busy: null, cancelable: false });
      }
    }
  });
  queue.tail = p.then(
    () => {},
    () => {},
  );
  return p;
}

export interface RunOpts {
  success?: string;
  /** Undo entry recorded on success. Passing it at all (even a function returning null) makes the op no `barrier`. */
  undo?: UndoEntry | (() => UndoEntry | null);
  /** no error toast (and no "busy" toast) */
  quiet?: boolean;
  /** what to reload afterwards: "status" for index/worktree-only ops (the fs watcher still catches
   *  ref changes), "all" (default) for anything that may move refs / HEAD / stashes */
  refresh?: "status" | "all";
  /** slow network op: rejected instead of queued while another op runs (see rule above) */
  network?: boolean;
  /** internal: undo/redo themselves must not touch the history stacks */
  history?: boolean;
  /**
   * Clear the undo AND redo stacks after the op ran (successfully or not): after a ref-moving op with no
   * entry of its own (merge, pull, rebase, …) older entries would replay against a history they no longer
   * match. Default: true for local "all"-refresh ops without undo; false for network, "status" and undo / redo ops.
   */
  barrier?: boolean;
}

/** Network ops the user asked to cancel (their failure is reported as "cancelled", not as an error). */
const cancelled = new Set<string>();

/** Run something with a busy label, toast errors, refresh afterwards. Returns success. */
export async function run(root: string, label: string, fn: () => Promise<unknown>, opts: RunOpts = {}): Promise<boolean> {
  if (!gitOpGate.canStartGitOp()) {
    if (!opts.quiet) toast.info(m.t("updateInstallBlocked", { label }));
    return false;
  }
  if (opts.network) {
    if (isBusy(root)) {
      if (!opts.quiet) toast.info(m.t("busyTryLater", { label }));
      return false;
    }
    // A background fetch must not block (or race) what the user asked for: stop it and go ahead.
    const bg = bgFetches.get(root);
    if (bg) {
      await git.cancelNetwork(root).catch(() => 0);
      await bg;
      if (!gitOpGate.canStartGitOp()) {
        if (!opts.quiet) toast.info(m.t("updateInstallBlocked", { label }));
        return false;
      }
      if (isBusy(root)) {
        if (!opts.quiet) toast.info(m.t("busyTryLater", { label }));
        return false;
      }
    }
  }
  const barrier = !opts.history && (opts.barrier ?? (!opts.network && opts.refresh !== "status" && opts.undo === undefined));
  const ok = await enqueue(root, label, !!opts.network, async () => {
    if (opts.network) cancelled.delete(root);
    try {
      await fn();
      return true;
    } catch (e) {
      if (opts.network && cancelled.delete(root)) toast.info(m.t("cancelledOp", { label }));
      else if (!opts.quiet) toast.error(m.t("opFailed", { label, error: errMsg(e) }));
      return false;
    }
  });
  if (barrier) clearHistory(root);
  if (ok) {
    if (opts.success) toast.ok(opts.success);
    const entry = typeof opts.undo === "function" ? opts.undo() : opts.undo;
    if (entry && !opts.history) pushUndo(root, entry);
  }
  // Refresh outside the lock: a burst of quick ops coalesces into one refresh. "status" ops leave ref
  // events to the watcher.
  const r = repos();
  if (r.repos[root]) {
    const statusOnly = opts.refresh === "status";
    await refreshAfterWrite(root, { refs: !statusOnly, worktree: true }, () =>
      statusOnly ? r.refreshStatus(root) : r.refreshAll(root),
    );
  }
  return ok;
}

export async function cancelNetwork(root: string) {
  cancelled.add(root);
  try {
    const n = await git.cancelNetwork(root);
    if (n === 0) {
      cancelled.delete(root);
      toast.info(m.t("noNetworkOp"));
    }
  } catch (e) {
    cancelled.delete(root);
    toast.error(m.t("cancelFailed", { error: errMsg(e) }));
  }
}

const act = (root: string, a: Action) => git.action(root, a);

/** HEAD as git sees it right now (inside a queued op the store may lag behind the ops before it). */
async function freshHead(root: string): Promise<HeadInfo | null> {
  await repos().refreshState(root);
  return st(root)?.head ?? null;
}

const FULL_SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
/** The sha an action returned (createBranch / deleteBranch), or null if it isn't one. */
const shaOf = (out: string): string | null => {
  const t = out.trim();
  return FULL_SHA.test(t) ? t : null;
};

// --- undo / redo
export function pushUndo(root: string, entry: UndoEntry) {
  const d = repos().repos[root];
  if (!d) return;
  repos().patch(root, { undo: [...d.undo.slice(-49), entry], redo: [] });
}

function clearHistory(root: string) {
  const d = repos().repos[root];
  if (d && (d.undo.length || d.redo.length)) repos().patch(root, { undo: [], redo: [] });
}

/** Thrown by an undo / redo step that has nothing left to do: the entry is dropped (not an error). */
class DropEntry extends Error {}

const stackPatch = (dir: "undo" | "redo", list: UndoEntry[]): Partial<RepoData> => (dir === "undo" ? { undo: list } : { redo: list });

/**
 * Undo / redo the newest entry. Refused while an op runs or is queued (the entry on top may belong to
 * that op, or be invalidated by it). The entry is taken inside the queued task; if it fails it goes
 * back onto its stack so it can be retried.
 */
async function history(root: string, dir: "undo" | "redo"): Promise<boolean> {
  const undoing = dir === "undo";
  if (isBusy(root)) {
    toast.info(m.t(undoing ? "busyUndo" : "busyRedo"));
    return false;
  }
  const top = repos().repos[root]?.[dir].at(-1);
  if (!top) {
    toast.info(m.t(undoing ? "nothingToUndo" : "nothingToRedo"));
    return false;
  }
  let outcome = "none" as "none" | "ok" | "failed" | "dropped";
  let entry = null as UndoEntry | null;
  let detail = "";
  await run(
    root,
    m.t(undoing ? "undoLabel" : "redoLabel", { label: top.label }),
    async () => {
      const d = repos().repos[root];
      const e = d?.[dir].at(-1);
      if (!d || !e) return;
      entry = e;
      repos().patch(root, stackPatch(dir, d[dir].slice(0, -1)));
      try {
        await e[dir]();
        outcome = "ok";
        // move it to the other stack right away (inside the queue), not after the refresh below
        const other = dir === "undo" ? "redo" : "undo";
        const d2 = repos().repos[root];
        if (d2) repos().patch(root, stackPatch(other, [...d2[other].slice(-49), e]));
      } catch (err) {
        detail = errMsg(err);
        if (err instanceof DropEntry) {
          outcome = "dropped";
          return;
        }
        outcome = "failed";
        const d2 = repos().repos[root];
        if (d2) repos().patch(root, stackPatch(dir, [...d2[dir], e]));
      }
    },
    { history: true, quiet: true },
  );
  const e = entry as UndoEntry | null;
  if (!e) return false;
  if (outcome === "ok") {
    toast.ok(m.t(undoing ? "undone" : "redone", { label: e.label }));
    return true;
  }
  if (outcome === "dropped") toast.info(detail);
  else if (outcome === "failed") toast.error(m.t(undoing ? "undoFailed" : "redoFailed", { label: e.label, error: detail }));
  return false;
}

export const undo = (root: string) => history(root, "undo");
export const redo = (root: string) => history(root, "redo");

// --- branches
/** Checkout a local branch, a remote branch (creates tracking branch), a tag or a commit. */
export async function checkout(root: string, target: { ref?: RefInfo; sha?: string }) {
  const ref = target.ref;
  if (ref?.kind === "remote") {
    const localName = ref.name.slice((ref.remote?.length ?? 0) + 1);
    const existing = st(root)?.refs.find((r) => r.kind === "local" && r.name === localName);
    if (existing) {
      return checkout(root, { ref: existing });
    }
    return run(root, m.t("checkout"), () => act(root, { type: "checkoutRemote", remoteRef: ref.full, localName }), {
      success: m.t("checkedOutTracking", { local: localName, remote: ref.name }),
    });
  }
  if (ref?.kind === "local") {
    // git refuses to check a branch out twice: offer the worktree that has it instead of its error
    const owner = branchOwner(st(root)?.worktrees ?? [], ref.name);
    if (owner) {
      const s = repos();
      const open = s.tabs.find((tab) => samePath(tab, owner.path));
      const name = baseName(owner.path);
      const go = await confirmDialog({
        title: wm.t("occupiedTitle", { branch: ref.name }),
        message: wm.t("occupiedMsg", { branch: ref.name, path: owner.path }),
        okText: wm.t(open ? "occupiedGo" : "occupiedOpen", { name }),
      });
      if (!go) return false;
      if (open) s.setActive(open);
      else await s.openRepo(owner.path);
      return true;
    }
  }
  // local branch: its name (a full refs/heads/x would detach); tag: the full ref (a branch of the same
  // name would win otherwise); commit: the sha
  const t = ref ? (ref.kind === "tag" ? ref.full : ref.name) : target.sha!;
  const what = ref ? ref.name : short(t);
  if (!ref && target.sha) {
    const ok = await confirmDialog({
      title: m.t("checkoutCommitTitle"),
      message: m.t("checkoutCommitMsg", { sha: short(target.sha) }),
    });
    if (!ok) return false;
  }
  // Where HEAD was / is, read inside the queued task (earlier queued ops may have moved it).
  let before = null as HeadInfo | null;
  let after = null as HeadInfo | null;
  return run(
    root,
    m.t("checkout"),
    async () => {
      before = await freshHead(root);
      await act(root, { type: "checkout", target: t });
      after = await freshHead(root);
    },
    {
      success: m.t("checkedOut", { target: what }),
      undo: () => {
        const b = before;
        const a = after;
        if (!b?.sha || !a?.sha || (b.sha === a.sha && b.branch === a.branch)) return null;
        const back = b.branch ?? b.sha;
        return {
          label: m.t("checkoutUndo", { target: what }),
          undo: () => act(root, { type: "checkout", target: back, guard: { head: a.sha!, branch: a.branch } }),
          redo: () => act(root, { type: "checkout", target: t, guard: { head: b.sha!, branch: b.branch } }),
        };
      },
    },
  );
}

export async function createBranch(root: string, start?: string, checkoutAfter = true) {
  const startPoint = start ?? headSha(root) ?? "HEAD";
  const name = await promptDialog({
    title: m.t("newBranch"),
    label: m.t("startPoint", { start: startPoint.length === 40 ? short(startPoint) : startPoint }),
    placeholder: "feature/my-branch",
    okText: common.t("create"),
  });
  if (!name) return false;
  let prev = null as HeadInfo | null;
  let tip = null as string | null;
  return run(
    root,
    m.t("newBranch"),
    async () => {
      if (checkoutAfter) prev = await freshHead(root);
      tip = shaOf(await act(root, { type: "createBranch", name, start: startPoint, checkout: checkoutAfter }));
    },
    {
      success: m.t("branchCreated", { name }),
      undo: () => {
        const sha = tip;
        const p = prev;
        // No sha back (older backend) / unborn HEAD before: nothing safe to undo with.
        if (!sha || (checkoutAfter && !p?.sha)) return null;
        const back = p ? p.branch ?? p.sha! : null;
        return {
          label: m.t("newBranchUndo", { name }),
          undo: async () => {
            // Only while HEAD is still on the new branch, and only delete it while it still points at
            // the commit it was created at (it may have gained commits since).
            if (checkoutAfter && back) await act(root, { type: "checkout", target: back, guard: { head: sha, branch: name } });
            await act(root, { type: "deleteBranch", name, force: true, expect: sha });
          },
          redo: async () => {
            if (checkoutAfter && p?.sha && back) {
              // Verify HEAD is still where it was before creating anything (a checkout of the current
              // branch / commit is a no-op that only runs the guard).
              await act(root, { type: "checkout", target: back, guard: { head: p.sha, branch: p.branch } });
            }
            await act(root, { type: "createBranch", name, start: sha, checkout: checkoutAfter });
          },
        };
      },
    },
  );
}

export async function deleteBranch(root: string, ref: RefInfo) {
  if (ref.kind === "remote") {
    const remote = ref.remote ?? "origin";
    const name = ref.name.slice(remote.length + 1);
    const ok = await confirmDialog({
      title: m.t("deleteRemoteBranch"),
      message: m.t("deleteRemoteBranchMsg", { ref: ref.name, remote, name }),
      okText: common.t("delete"),
      danger: true,
    });
    if (!ok) return false;
    return run(root, m.t("deleteRemoteBranch"), () => act(root, { type: "deleteRemoteBranch", remote, name }), {
      success: m.t("deletedRef", { name: ref.name }),
      network: true,
    });
  }
  if (ref.isHead) {
    toast.error(m.t("cannotDeleteHead"));
    return false;
  }
  // The branch's upstream on a configured remote, still there (not [gone]): offered for deletion too.
  const s = st(root);
  const upRemote = ref.upstreamRemote;
  const upBranch = ref.upstreamRemoteRef?.startsWith("refs/heads/") ? ref.upstreamRemoteRef.slice("refs/heads/".length) : null;
  const remoteTarget =
    upRemote && upBranch && !ref.gone && (s?.remotes ?? []).includes(upRemote) ? { remote: upRemote, name: upBranch } : null;
  // Checked by default only while the remote branch is at the local tip (as of the last fetch): if it
  // has other commits (someone else's), deleting it would lose them, so the user has to opt in.
  const remoteSha = remoteTarget && ref.upstreamRef ? (s?.refs.find((r) => r.kind === "remote" && r.full === ref.upstreamRef)?.sha ?? null) : null;
  const sameTip = remoteSha === ref.sha;
  const remoteLabel = remoteTarget ? `${remoteTarget.remote}/${remoteTarget.name}` : "";
  const res = await openDialog({
    title: m.t("deleteBranch"),
    message: m.t("deleteBranchMsg", { name: ref.name }),
    checks: remoteTarget
      ? [{ key: "remote", label: m.t(sameTip ? "deleteBranchAlsoRemote" : "deleteBranchAlsoRemoteDiverged", { ref: remoteLabel }), initial: sameTip }]
      : [],
    okText: common.t("delete"),
    danger: true,
  });
  if (!res) return false;
  // The backend returns what the branch really pointed at (ref.sha may be stale).
  let was = null as string | null;
  const deleted = await run(
    root,
    m.t("deleteBranch"),
    async () => {
      was = shaOf(await act(root, { type: "deleteBranch", name: ref.name, force: true }));
    },
    {
      success: m.t("branchDeleted", { name: ref.name }),
      undo: () => {
        const sha = was;
        if (!sha) return null;
        return {
          label: m.t("deleteBranchUndo", { name: ref.name }),
          undo: () => act(root, { type: "createBranch", name: ref.name, start: sha, checkout: false }),
          redo: () => act(root, { type: "deleteBranch", name: ref.name, force: true, expect: sha }),
        };
      },
    },
  );
  // Local first (fast, undoable); a failed remote delete leaves only the remote branch to retry.
  if (!deleted || !remoteTarget || !res.checks.remote) return deleted;
  return run(root, m.t("deleteRemoteBranch"), () => act(root, { type: "deleteRemoteBranch", ...remoteTarget }), {
    success: m.t("deletedRef", { name: remoteLabel }),
    network: true,
  });
}

export async function renameBranch(root: string, ref: RefInfo) {
  const name = await promptDialog({ title: m.t("renameBranch"), initial: ref.name, okText: common.t("rename") });
  if (!name || name === ref.name) return false;
  return run(root, m.t("renameBranch"), () => act(root, { type: "renameBranch", old: ref.name, new: name }), {
    success: m.t("renamedTo", { name }),
    undo: {
      label: m.t("renameUndo", { name: ref.name }),
      undo: () => act(root, { type: "renameBranch", old: name, new: ref.name }),
      redo: () => act(root, { type: "renameBranch", old: ref.name, new: name }),
    },
  });
}

export async function setUpstream(root: string, ref: RefInfo) {
  const s = st(root);
  const remotes = s?.refs.filter((r) => r.kind === "remote") ?? [];
  const guess = remotes.find((r) => r.name.endsWith("/" + ref.name))?.name ?? `origin/${ref.name}`;
  const up = await promptDialog({ title: m.t("setUpstreamTitle", { branch: ref.name }), initial: ref.upstream ?? guess, okText: common.t("set") });
  if (!up) return false;
  // config only: no refs move, the undo history stays valid
  return run(root, m.t("setUpstream"), () => act(root, { type: "setUpstream", branch: ref.name, upstream: up }), {
    success: `${ref.name} → ${up}`,
    barrier: false,
  });
}

/**
 * HEAD guard for an op on branch `into` (or the current branch), as the user sees it right now (after
 * the confirmation dialog). The backend refuses if HEAD isn't there when the op actually runs.
 */
function guardFor(root: string, into: string | undefined, what: "merge" | "rebase"): HeadGuard | null {
  const isMerge = what === "merge";
  const s = st(root);
  if (into) {
    const tip = s?.refs.find((r) => r.kind === "local" && r.name === into)?.sha;
    if (!tip) {
      toast.error(m.t(isMerge ? "branchGoneMerge" : "branchGoneRebase", { branch: into }));
      return null;
    }
    return { head: tip, branch: into };
  }
  const head = s?.head;
  if (!head?.branch || !head.sha) {
    toast.error(m.t(isMerge ? "detachedCancelMerge" : "detachedCancelRebase"));
    return null;
  }
  return { head: head.sha, branch: head.branch };
}

/** Merge `source` into the current branch, or into `into` (checked out first). */
export async function merge(root: string, source: RefInfo, into?: string) {
  const target = into ?? currentBranch(root);
  if (!target) {
    toast.error(m.t("mergeDetached"));
    return false;
  }
  const mode = await chooseDialog({
    title: m.t("mergeTitle", { source: source.name, target }),
    choices: [
      { value: "default", label: m.t("mergeDefault"), description: m.t("mergeDefaultDesc") },
      { value: "no-ff", label: m.t("mergeNoFf"), description: m.t("mergeNoFfDesc") },
      { value: "ff-only", label: m.t("mergeFfOnly"), description: m.t("mergeFfOnlyDesc") },
      { value: "squash", label: m.t("mergeSquash"), description: m.t("mergeSquashDesc") },
    ],
    okText: m.t("merge"),
  });
  if (!mode) return false;
  if (!into && currentBranch(root) !== target) {
    toast.error(m.t("branchChangedMerge", { branch: currentBranch(root) ?? "detached HEAD" }));
    return false;
  }
  const guard = guardFor(root, into, "merge");
  if (!guard) return false;
  return run(
    root,
    m.t("merge"),
    async () => {
      if (into) await act(root, { type: "checkout", target: into });
      // full ref: a tag with the same name as the branch must not win
      return act(root, { type: "merge", target: source.full, mode: mode as "default", guard });
    },
    { success: m.t("merged", { source: source.name, target }) },
  );
}

/** Rebase `branch` (default: current) onto `onto`. */
export async function rebase(root: string, onto: RefInfo, branch?: string) {
  const target = branch ?? currentBranch(root);
  if (!target) {
    toast.error(m.t("rebaseDetached"));
    return false;
  }
  const ok = await confirmDialog({ title: m.t("rebase"), message: m.t("rebaseMsg", { branch: target, onto: onto.name }), okText: m.t("rebase") });
  if (!ok) return false;
  if (!branch && currentBranch(root) !== target) {
    toast.error(m.t("branchChangedRebase", { branch: currentBranch(root) ?? "detached HEAD" }));
    return false;
  }
  const guard = guardFor(root, branch, "rebase");
  if (!guard) return false;
  return run(
    root,
    m.t("rebase"),
    async () => {
      if (branch) await act(root, { type: "checkout", target: branch });
      return act(root, { type: "rebase", onto: onto.full, guard });
    },
    { success: m.t("rebased", { branch: target, onto: onto.name }) },
  );
}

// --- commits
export async function cherryPick(root: string, sha: string) {
  return run(root, m.t("cherryPick"), () => act(root, { type: "cherryPick", sha }), { success: m.t("cherryPicked", { sha: short(sha) }) });
}

export async function revert(root: string, sha: string, isMerge: boolean) {
  const ok = await confirmDialog({ title: m.t("revert"), message: m.t("revertMsg", { sha: short(sha) }), okText: m.t("revert") });
  if (!ok) return false;
  return run(root, m.t("revert"), () => act(root, { type: "revert", sha, mainline: isMerge ? 1 : null }), {
    success: m.t("reverted", { sha: short(sha) }),
  });
}

export async function reset(root: string, sha: string, mode: "soft" | "mixed" | "hard") {
  const cur = currentBranch(root);
  const branch = cur ?? "HEAD";
  const prev = headSha(root);
  // Every reset (incl. undo / redo) only runs if HEAD is still where we think it is: the user
  // may have switched branches or committed in a terminal since.
  const at = (head: string): HeadGuard => ({ head, branch: cur });
  // Undo / redo of a hard reset use --keep: it refuses instead of overwriting changes made since.
  const again = mode === "hard" ? "keep" : mode;
  const ok = await confirmDialog({
    title: m.t("resetTitle", { mode }),
    message: m.t(mode === "hard" ? "resetHardMsg" : mode === "soft" ? "resetSoftMsg" : "resetMixedMsg", { branch, sha: short(sha) }),
    okText: m.t("reset"),
    danger: mode === "hard",
  });
  if (!ok) return false;
  let index: { before: string; after: string } | null = null;
  const saveIndex = mode === "mixed" && !!prev;
  return run(root, m.t("reset"), async () => {
    const result = await act(root, { type: "reset", target: sha, mode, guard: prev ? at(prev) : null, saveIndex });
    if (saveIndex) index = JSON.parse(result);
  }, {
    success: m.t("resetDone", { branch, sha: short(sha) }),
    undo: prev
      ? {
          label: m.t("resetUndo", { mode, sha: short(sha) }),
          undo: () => act(root, {
            type: "reset", target: prev, mode: again, guard: at(sha),
            expectIndex: index?.after, restoreIndex: index?.before,
          }),
          redo: () => act(root, {
            type: "reset", target: sha, mode: again, guard: at(prev), expectIndex: index?.before,
          }),
        }
      : undefined,
  });
}

export async function commit(root: string, message: string, amend: boolean): Promise<boolean> {
  // The backend reports where HEAD really was / is (the UI state may be stale), and undo / redo
  // only move HEAD if it is still there.
  let res = null as CommitResult | null;
  const label = m.t(amend ? "amend" : "commit");
  return run(root, label, async () => {
    res = await git.commit(root, message, amend);
  }, {
    success: m.t(amend ? "amended" : "committed"),
    undo: () => {
      if (!res?.before) return null;
      const { before, after, branch } = res;
      return {
        label,
        undo: () => act(root, { type: "reset", target: before, mode: "soft", guard: { head: after, branch } }),
        redo: () => act(root, { type: "reset", target: after, mode: "soft", guard: { head: before, branch } }),
      };
    },
  });
}

// --- tags
export async function createTag(root: string, sha: string, annotated = false) {
  const r = await openDialog({
    title: m.t(annotated ? "newAnnotatedTag" : "newTag"),
    message: m.t("tagTarget", { sha: short(sha) }),
    fields: [
      { key: "name", label: m.t("tagName"), placeholder: "v1.0.0" },
      ...(annotated ? [{ key: "msg", label: m.t("tagMessage"), multiline: true }] : []),
    ],
    okText: common.t("create"),
    validate: (v) => (v.name.trim() ? null : m.t("tagNameRequired")),
  });
  if (!r) return false;
  const name = r.values.name.trim();
  const message = annotated ? r.values.msg ?? "" : null;
  return run(root, m.t("newTag"), () => act(root, { type: "createTag", name, target: sha, message }), {
    success: m.t("tagCreated", { name }),
    undo: {
      label: m.t("newTagUndo", { name }),
      undo: () => act(root, { type: "deleteTag", name }),
      redo: () => act(root, { type: "createTag", name, target: sha, message }),
    },
  });
}

export async function deleteTag(root: string, ref: RefInfo) {
  const ok = await confirmDialog({ title: m.t("deleteTag"), message: m.t("deleteTagMsg", { name: ref.name }), okText: common.t("delete"), danger: true });
  if (!ok) return false;
  // `git tag -d` prints "Deleted tag 'x' (was <object>)" (possibly translated; the id comes last): for an
  // annotated tag that is the tag object, so pointing the recreated ref at it restores the annotation
  // (ref.sha is the peeled commit).
  let was: string | null = null;
  return run(root, m.t("deleteTag"), async () => {
    const out = await act(root, { type: "deleteTag", name: ref.name });
    was = /([0-9a-f]{7,64})[^0-9a-zA-Z]*$/.exec(out.trim())?.[1] ?? null;
  }, {
    success: m.t("tagDeleted", { name: ref.name }),
    undo: {
      label: m.t("deleteTagUndo", { name: ref.name }),
      undo: () => act(root, { type: "createTag", name: ref.name, target: was ?? ref.sha, message: null }),
      redo: () => act(root, { type: "deleteTag", name: ref.name }),
    },
  });
}

// --- remotes
/** Same rules as the backend (`validate::remote`), so mistakes show up in the dialog. */
function remoteNameError(name: string, taken: string[]): string | null {
  const bad =
    !name || name.length > 256 || /^[-/]|[/.]$|\.lock$|\.\.|\/\/|@\{|[\s:~^?*[\\\x00-\x1f\x7f]/.test(name) ||
    name === "@" || name.split("/").some((c) => c.startsWith("."));
  if (bad) return m.t("remoteNameInvalid");
  // Ignoring case: two remotes that differ only in case share refs/remotes/<name>/ on macOS and Windows.
  const clash = taken.find((x) => x.toLowerCase() === name.toLowerCase());
  return clash ? m.t("remoteExists", { name: clash }) : null;
}
/** The other remotes' SSH hosts, for `urlHint`; none when they can't be read (the hint is optional). */
const remotesForHint = (root: string): Promise<RepoRemote[]> => ssh.repoRemotes(root).catch(() => []);

/** Field hint: the repository's other remotes go through one GitHub SSH alias and this URL doesn't. The push
 *  URL's hint only shows while it differs from the pull URL (otherwise the pull URL's hint covers both). */
const urlHint = (key: string, remotes: RepoRemote[], except?: string) => (values: Record<string, string>) => {
  if (key === "pushUrl" && values.pushUrl?.trim() === (values.url ?? "").trim()) return null;
  const h = remoteHostHint(values[key] ?? "", remotes, except);
  return h && { text: m.t("remoteHostHint", { alias: h.alias }), action: { label: m.t("remoteHostUse"), value: h.url } };
};

/** Same rules as the backend (`validate::clone_url`). */
function remoteUrlError(url: string): string | null {
  if (!url) return m.t("remoteUrlRequired");
  if (url.includes("://***@")) return m.t("remoteRedactedUrl");
  const ok =
    url.length <= 2048 && !url.startsWith("-") && !url.includes("::") && !/[\s\x00-\x1f\x7f]/.test(url) &&
    (/^(https?|ssh|git|file):\/\/./i.test(url) || /^[^-@/:][^@/:]*@[^-@/:][^@/:]*:./.test(url));
  return ok ? null : m.t("remoteUrlInvalid");
}

export async function addRemote(root: string) {
  const taken = st(root)?.remotes ?? [];
  const remotes = await remotesForHint(root);
  const r = await openDialog({
    title: m.t("addRemote"),
    fields: [
      { key: "name", label: m.t("remoteName"), initial: taken.includes("origin") ? "" : "origin", placeholder: "origin" },
      { key: "url", label: m.t("remoteUrl"), placeholder: "https://… / git@host:owner/repo.git", hint: urlHint("url", remotes) },
      // Filled in as the pull URL is typed; changing it gives the remote a separate push URL.
      { key: "pushUrl", label: m.t("remotePushUrl"), placeholder: m.t("remotePushUrlHint"), follows: "url", hint: urlHint("pushUrl", remotes) },
    ],
    checks: [{ key: "fetch", label: m.t("fetchAfterAdd"), initial: true }],
    okText: common.t("add"),
    validate: (v) => {
      const url = v.url.trim();
      const push = v.pushUrl.trim();
      return remoteNameError(v.name.trim(), taken) ?? remoteUrlError(url) ?? (!push || push === url ? null : remoteUrlError(push));
    },
  });
  if (!r) return false;
  const name = r.values.name.trim();
  const url = r.values.url.trim();
  const push = r.values.pushUrl.trim();
  // Empty or the same as the pull URL: no separate push URL (git pushes to the pull URL).
  const pushUrl = push && push !== url ? push : null;
  // config only: no refs move, the undo history stays valid
  const ok = await run(root, m.t("addRemote"), () => act(root, { type: "addRemote", name, url, pushUrl }), {
    success: m.t("remoteAdded", { name }),
    barrier: false,
  });
  if (!ok) return false;
  if (r.checks.fetch) {
    const fetched = await run(root, m.t("fetchNamed", { remote: name }), () => act(root, { type: "fetch", remote: name, prune: true }), {
      success: m.t("fetchedNamed", { remote: name }),
      network: true,
    });
    if (fetched) lastGitSync.set(root, Date.now());
  }
  return true;
}

export async function editRemote(root: string, name: string) {
  let cur;
  const remotes = remotesForHint(root);
  try {
    cur = await git.remoteUrls(root, name);
  } catch (e) {
    toast.error(m.t("opFailed", { label: m.t("editRemote"), error: errMsg(e) }));
    return false;
  }
  const taken = (st(root)?.remotes ?? []).filter((x) => x !== name);
  const shownPush = cur.pushUrl ?? cur.url;
  const others = await remotes;
  // What to send for the push URL: null = leave as is, "" = remove the separate one.
  // Empty or equal to the pull URL means "push to the pull URL", i.e. no separate push URL.
  const pushToSend = (push: string, url: string): string | null => {
    if (!cur.pushUrlEditable) return null;
    if (cur.pushUrl === null) return push && push !== url ? push : null;
    if (push === cur.pushUrl) return null;
    return !push || push === url ? "" : push;
  };
  // A URL that can't be changed here (several values, or defined outside the repo's own config file)
  // gets no field: the backend would refuse the whole edit.
  const r = await openDialog({
    title: m.t("editRemoteTitle", { name }),
    message: cur.urlEditable && cur.pushUrlEditable ? undefined : m.t("remoteUrlsLocked"),
    fields: [
      { key: "name", label: m.t("remoteName"), initial: name },
      ...(cur.urlEditable ? [{ key: "url", label: m.t("remoteUrl"), initial: cur.url, hint: urlHint("url", others, name) }] : []),
      // Shows where git pushes: the separate push URL, else the pull URL (and follows it while equal).
      ...(cur.pushUrlEditable
        ? [{ key: "pushUrl", label: m.t("remotePushUrl"), initial: shownPush, placeholder: m.t("remotePushUrlHint"), follows: "url", hint: urlHint("pushUrl", others, name) }]
        : []),
    ],
    okText: common.t("save"),
    // An untouched URL is never re-validated: existing remotes may use forms the dialog would not accept.
    validate: (v) => {
      const url = cur.urlEditable ? v.url.trim() : cur.url;
      const push = pushToSend(cur.pushUrlEditable ? v.pushUrl.trim() : "", url);
      return (
        remoteNameError(v.name.trim(), taken) ??
        (url === cur.url ? null : remoteUrlError(url)) ??
        (push ? remoteUrlError(push) : null)
      );
    },
  });
  if (!r) return false;
  const newName = r.values.name.trim();
  const url = cur.urlEditable ? r.values.url.trim() : cur.url;
  const pushUrl = pushToSend(cur.pushUrlEditable ? r.values.pushUrl.trim() : "", url);
  const renamed = newName !== name;
  const urlChanged = url !== cur.url;
  const pushChanged = pushUrl !== null;
  if (!renamed && !urlChanged && !pushChanged) return false;
  const ok = await run(
    root,
    m.t("editRemote"),
    () => act(root, { type: "editRemote", name, newName, url: urlChanged ? url : null, pushUrl }),
    // A rename moves refs/remotes/<name>/* and branch upstreams; URL changes are config only.
    { success: m.t("remoteSaved", { name: newName }), barrier: renamed },
  );
  return ok;
}

export async function removeRemote(root: string, name: string) {
  const ok = await confirmDialog({
    title: m.t("removeRemote"),
    message: m.t("removeRemoteMsg", { name }),
    okText: common.t("remove"),
    danger: true,
  });
  if (!ok) return false;
  const done = await run(root, m.t("removeRemote"), () => act(root, { type: "removeRemote", name }), {
    success: m.t("remoteRemoved", { name }),
  });
  return done;
}

async function pickRemote(root: string, title: string): Promise<string | null> {
  const remotes = st(root)?.remotes ?? [];
  if (remotes.length === 0) {
    toast.error(m.t("noRemote"));
    return null;
  }
  if (remotes.length === 1) return remotes[0];
  return chooseDialog({ title, choices: remotes.map((r) => ({ value: r, label: r })) });
}

export async function pushTag(root: string, ref: RefInfo) {
  const remote = await pickRemote(root, m.t("pushTagTo", { name: ref.name }));
  if (!remote) return false;
  return runPush(root, m.t("pushTag"), remote, () => act(root, { type: "pushTag", remote, name: ref.name }), {
    success: m.t("tagPushed", { name: ref.name, remote }),
  });
}

export async function deleteRemoteTag(root: string, ref: RefInfo) {
  const remote = await pickRemote(root, m.t("deleteRemoteTagFrom", { name: ref.name }));
  if (!remote) return false;
  const ok = await confirmDialog({
    title: m.t("deleteRemoteTag"),
    message: m.t("deleteRemoteTagMsg", { remote, name: ref.name }),
    okText: common.t("delete"),
    danger: true,
  });
  if (!ok) return false;
  return run(root, m.t("deleteRemoteTag"), () => act(root, { type: "deleteRemoteTag", remote, name: ref.name }), {
    success: m.t("remoteTagDeleted", { remote, name: ref.name }),
    network: true,
  });
}

// --- remote sync
/** Repos whose automatic fetch was skipped for safety (told once per session). */
const fetchSkipToldFor = new Set<string>();

/**
 * Running background fetches (per repo). They run outside the op queue with no busy state, so local work
 * (stage, commit, checkout…) goes on meanwhile; a network op the user starts cancels them (see run()).
 */
const bgFetches = new Map<string, Promise<void>>();

export function isBackgroundFetching(root: string): boolean {
  return bgFetches.has(root);
}

/** The periodic auto fetch: quiet, skipped while an op runs / is queued, and for repos whose own config runs programs. */
async function backgroundFetch(root: string): Promise<boolean> {
  if (!gitOpGate.canStartGitOp() || isBusy(root) || bgFetches.has(root)) return false;
  let ok = false;
  const p = (async () => {
    try {
      await act(root, { type: "fetch", remote: null, prune: true, background: true });
      ok = true;
    } catch (e) {
      const msg = errMsg(e);
      if (msg.startsWith(FETCH_SKIPPED) && !fetchSkipToldFor.has(root)) {
        fetchSkipToldFor.add(root);
        toast.info(msg.slice(FETCH_SKIPPED.length));
      }
      // other failures (offline, cancelled, auth) stay quiet: the user didn't ask for this fetch
    }
  })();
  bgFetches.set(root, p);
  try {
    await p;
  } finally {
    bgFetches.delete(root);
  }
  lastGitSync.set(root, Date.now());
  const r = repos();
  if (ok && r.repos[root]) await refreshAfterWrite(root, { refs: true, worktree: false }, () => r.refreshRefs(root));
  return ok;
}

/** `background`: the periodic auto fetch (see backgroundFetch). */
export async function fetchAll(root: string, background = false) {
  if (background) return backgroundFetch(root);
  const ok = await run(root, m.t("fetch"), () => act(root, { type: "fetch", remote: null, prune: true }), { success: m.t("fetched"), network: true });
  if (ok) lastGitSync.set(root, Date.now());
  return ok;
}

// --- branch cleanup
/** Refresh only the remote-tracking refs eligible for cleanup: of every remote (`all`) or of the
 *  user's own. True when this succeeded (or there is no remote to fetch). */
/** `base`: full ref of the base asked for (its remote is fetched too, even a read-only one); null = automatic. */
/** Fetch for the cleanup dialog. `ok`: the remotes to clean up were fetched; `baseFetched`: so was
 *  the base's remote (a read-only `upstream` may fail alone, and the base is then as last fetched). */
export async function fetchForCleanup(root: string, all = false, base: string | null = null): Promise<{ ok: boolean; baseFetched: boolean }> {
  let out = "";
  const ok = await run(
    root,
    m.t("fetch"),
    async () => {
      out = await act(root, { type: "fetchForCleanup", all, base });
    },
    { network: true, quiet: true },
  );
  if (ok) lastGitSync.set(root, Date.now());
  return { ok, baseFetched: ok && out !== "base-stale" };
}

export interface CleanupOutcome {
  full: string;
  ok: boolean;
  message: string | null;
}

/** For remote branches offered only because their changes are in the base (squash / rebase merge):
 *  which ones, and the base as scanned (with the remote it is on). */
export interface CleanupBaseGuard {
  contentOnly: ReadonlySet<string>;
  base: { remote: string | null; name: string; sha: string } | null;
  /** local branch (full ref) → the worktree (in `worktrees`) to remove before deleting it */
  worktrees?: ReadonlyMap<string, string>;
  /** remote branch (full ref) → the local branch it is the copy of: deleted only if that one was */
  copies?: ReadonlyMap<string, string>;
}

/** A worktree bulk cleanup removes, as it was seen (`missing`: only its record is cleared). */
export interface CleanupWorktreeItem {
  path: string;
  expect: WorktreeExpect;
}

/** Key of a worktree's outcome among the branch outcomes. */
export const worktreeOutcomeKey = (path: string) => `worktree:${path}`;

/**
 * Remove one worktree for bulk cleanup: never forced, and only while it is still as seen (the
 * backend checks HEAD, branch, lock, missing directory and operations in progress). A tab open on
 * it must be idle: its file watcher is stopped first (on Windows it holds the directory open) and
 * started again if the removal fails. Returns the tab to close, or throws.
 */
async function removeWorktreeForCleanup(root: string, w: CleanupWorktreeItem): Promise<string | null> {
  const tab = repos().tabs.find((t) => samePath(t, w.path)) ?? null;
  if (tab && isBusy(tab)) throw new Error(cm.t("worktreeTabBusy", { op: repos().repos[tab]?.busy ?? m.t("queued") }));
  const gitDir = tab ? repos().repos[tab]?.info.gitDir : undefined;
  if (tab) await git.unwatchRepo(tab).catch(() => {});
  try {
    await act(root, { type: "worktreeRemove", path: w.path, force: false, expect: w.expect });
    void import("./review").then((r) => r.useReview.getState().forgetRoot(w.path)).catch(() => {});
  } catch (e) {
    if (tab && gitDir && repos().repos[tab]) await git.watchRepo(tab, gitDir).catch(() => {});
    throw e;
  }
  return tab;
}

/**
 * Remove the given worktrees, then delete the given branches: local ones with `branch -D` (only
 * while they still point at the scanned sha; one undo entry restores them all), then remote ones
 * per remote with a lease on the scanned sha; `guard.contentOnly` ones only while the base is
 * unchanged too. A local branch in `guard.worktrees` is deleted only if that worktree was removed
 * (never forced: one with changes, untracked files or an operation in progress is kept, and so is
 * the branch). Tabs of removed worktrees are closed.
 * Never throws: every branch and worktree (`worktreeOutcomeKey`) gets an outcome. `onProgress(done)` after each step.
 */
export async function deleteBranchesBulk(
  root: string,
  branches: CleanupBranch[],
  onProgress: (done: number) => void,
  guard: CleanupBaseGuard = { contentOnly: new Set(), base: null },
  worktrees: readonly CleanupWorktreeItem[] = [],
): Promise<CleanupOutcome[]> {
  const results = new Map<string, CleanupOutcome>();
  const set = (b: CleanupBranch, ok: boolean, message: string | null) => results.set(b.full, { full: b.full, ok, message });
  const setWt = (path: string, ok: boolean, message: string | null) =>
    results.set(worktreeOutcomeKey(path), { full: worktreeOutcomeKey(path), ok, message });
  let done = 0;
  const local = branches.filter((b) => b.kind === "local");
  const remote = branches.filter((b) => b.kind === "remote");
  const closeAfter: string[] = [];

  if (local.length || worktrees.length) {
    const deleted: { name: string; sha: string }[] = [];
    await run(
      root,
      cm.t("busyLocal"),
      async () => {
        for (const w of worktrees) {
          try {
            const tab = await removeWorktreeForCleanup(root, w);
            if (tab) closeAfter.push(tab);
            setWt(w.path, true, null);
          } catch (e) {
            setWt(w.path, false, errMsg(e));
          }
          onProgress(++done);
        }
        for (const b of local) {
          const wt = guard.worktrees?.get(b.full);
          const wtResult = wt ? results.get(worktreeOutcomeKey(wt)) : undefined;
          if (wt && !wtResult?.ok) {
            set(b, false, cm.t("worktreeRemoveFailed", { error: wtResult?.message ?? cm.t("notRun") }));
            onProgress(++done);
            continue;
          }
          try {
            const was = shaOf(await act(root, { type: "deleteBranch", name: b.name, force: true, expect: b.sha }));
            deleted.push({ name: b.name, sha: was ?? b.sha });
            set(b, true, null);
          } catch (e) {
            set(b, false, errMsg(e));
          }
          onProgress(++done);
        }
      },
      {
        quiet: true,
        undo: () => {
          if (!deleted.length) return null;
          const list = [...deleted];
          let restored = 0; // Keep the retry position if a later branch conflicts.
          return {
            label: cm.t("undoLabel", { n: list.length }),
            undo: async () => {
              while (restored < list.length) {
                const d = list[restored];
                await act(root, { type: "createBranch", name: d.name, start: d.sha, checkout: false });
                restored++;
              }
            },
            redo: async () => {
              while (restored > 0) {
                const d = list[restored - 1];
                await act(root, { type: "deleteBranch", name: d.name, force: true, expect: d.sha });
                restored--;
              }
            },
          };
        },
      },
    );
  }

  if (remote.length) {
    const byRemote = new Map<string, CleanupBranch[]>();
    for (const b of remote) {
      const r = b.remote ?? "origin";
      byRemote.set(r, [...(byRemote.get(r) ?? []), b]);
    }
    await run(
      root,
      cm.t("busyRemote"),
      async () => {
        for (const [name, all] of byRemote) {
          // A remote copy goes only with its local branch.
          const list = all.filter((b) => {
            const local = guard.copies?.get(b.full);
            if (!local || results.get(local)?.ok) return true;
            set(b, false, cm.t("copyKept"));
            onProgress(++done);
            return false;
          });
          if (!list.length) continue;
          if (cancelled.has(root)) {
            for (const b of list) set(b, false, m.t("cancelledOp", { label: cm.t("busyRemote") }));
            onProgress((done += list.length));
            continue;
          }
          try {
            const res = await git.deleteRemoteBranches(
              root,
              name,
              list.map((b) => ({ name: shortName(b), sha: b.sha, content: guard.contentOnly.has(b.full) })),
              guard.base,
            );
            list.forEach((b, i) => set(b, res[i]?.ok ?? false, res[i]?.message ?? null));
          } catch (e) {
            for (const b of list) set(b, false, errMsg(e));
          }
          done += list.length;
          onProgress(done);
        }
      },
      { network: true, quiet: true },
    );
  }

  // the directories are gone: their tabs go too, without a question that could keep them
  for (const tab of closeAfter) await closeTab(tab, true);
  // Not run at all (another network op was running, or an update is being installed).
  const keys = [...branches.map((b) => b.full), ...worktrees.map((w) => worktreeOutcomeKey(w.path))];
  return keys.map((k) => results.get(k) ?? { full: k, ok: false, message: cm.t("notRun") });
}

export async function pull(root: string, mode = settings().pullMode) {
  const label = m.t(({ "ff-only": "pullFf", merge: "pullMerge", rebase: "pullRebase" } as const)[mode]);
  // moves the current branch without an undo entry: a barrier for the undo history
  const ok = await run(root, label, () => act(root, { type: "pull", mode }), { success: m.t("pulled"), network: true, barrier: true });
  if (ok) lastGitSync.set(root, Date.now());
  return ok;
}

export async function push(root: string, branchName?: string, forceAsk = false) {
  const s = st(root);
  const branch = branchName ?? s?.head.branch;
  if (!s || !branch) {
    toast.error(m.t("checkoutBranchFirst"));
    return false;
  }
  const ref = s.refs.find((r) => r.kind === "local" && r.name === branch);
  if ((!branchName && !s.head.sha) || !ref) {
    toast.info(tm.t("pushNoCommitsToast"));
    return false;
  }
  if (s.remotes.length === 0) {
    toast.error(m.t("noRemote"));
    return false;
  }
  let remote: string;
  let remoteBranch: string;
  let setUp = false;
  const upstreamRemote = ref?.upstreamRemote;
  const upstreamBranch = ref?.upstreamRemoteRef?.startsWith("refs/heads/") ? ref.upstreamRemoteRef.slice("refs/heads/".length) : null;
  if (upstreamRemote && s.remotes.includes(upstreamRemote) && upstreamBranch) {
    remote = upstreamRemote;
    remoteBranch = upstreamBranch;
  } else {
    const r = await openDialog({
      title: m.t("pushTitle", { branch }),
      message: m.t("pushNoUpstream"),
      choices: s.remotes.map((x) => ({ value: x, label: `${x}/${branch}` })),
      okText: m.t("pushOk"),
    });
    if (!r?.choice) return false;
    remote = r.choice;
    remoteBranch = branch;
    setUp = true;
  }
  const doPush = (force: boolean, lease: string | null = null) =>
    act(root, { type: "push", remote, localBranch: branch, remoteBranch, setUpstream: setUp, force, lease });
  // The lease is the remote branch as the user saw it when asked (not whatever a background fetch
  // put into the remote-tracking ref later): commits they haven't seen are never overwritten.
  const trackingRef = setUp ? `refs/remotes/${remote}/${remoteBranch}` : ref?.upstreamRef;
  const seenRemote = () => st(root)?.refs.find((r) => r.kind === "remote" && r.full === trackingRef)?.sha ?? null;
  const leaseText = (lease: string | null) =>
    lease
      ? m.t("leaseKnown", { remoteBranch: `${remote}/${remoteBranch}`, sha: short(lease) })
      : m.t("leaseAbsent", { remoteBranch: `${remote}/${remoteBranch}` });
  const forcePush = async (lease: string | null) => {
    const pushed = await runPush(
      root,
      m.t("forcePush"),
      remote,
      async () => {
        try {
          await doPush(true, lease);
        } catch (e) {
          // Only the lease check is explained; a hook / protected-branch refusal is shown as is.
          if (!isLeaseFailure(errMsg(e))) throw e;
          throw new Error(m.t("leaseRejected", { remoteBranch: `${remote}/${remoteBranch}`, error: errMsg(e) }));
        }
      },
      { success: m.t("forcePushed", { branch }) },
    );
    if (pushed) lastGitSync.set(root, Date.now());
    return pushed;
  };
  if (forceAsk) {
    const lease = seenRemote();
    const ok = await confirmDialog({
      title: m.t("forcePush"),
      message: m.t("forcePushMsg", { branch, remoteBranch: `${remote}/${remoteBranch}`, lease: leaseText(lease) }),
      okText: m.t("forcePush"),
      danger: true,
    });
    if (!ok) return false;
    return forcePush(lease);
  }
  // A non-fast-forward rejection is not an error toast: ask (outside the op lock) whether to force push.
  // Server-side refusals ([remote rejected]: hooks, protected branches) are errors – forcing can't help.
  let rejected = null as string | null; // (assigned in the callback: keep TS from narrowing it to null)
  const ok = await runPush(root, m.t("push"), remote, async () => {
    rejected = null;
    try {
      await doPush(false);
    } catch (e) {
      const msg = errMsg(e);
      if (!isNonFastForward(msg)) throw e;
      rejected = msg;
    }
  });
  if (!ok) return false;
  if (rejected === null) {
    lastGitSync.set(root, Date.now());
    toast.ok(m.t("pushed", { branch, remoteBranch: `${remote}/${remoteBranch}` }));
    return true;
  }
  const lease = seenRemote();
  const force = await confirmDialog({
    title: m.t("pushRejectedTitle"),
    message: m.t("pushRejectedMsg", { error: rejected, lease: leaseText(lease) }),
    okText: m.t("forcePush"),
    danger: true,
  });
  return force ? forcePush(lease) : false;
}

/**
 * Run a push to `remote` (a network op). When GitHub refuses it over SSH (no write access, repository not
 * visible to that account, key not accepted) and the remote is an SSH URL to a GitHub host, ask which SSH
 * host to push through instead, point the remote at it and push again; any other failure is a plain error.
 */
async function runPush(root: string, label: string, remote: string, fn: () => Promise<unknown>, opts: { success?: string } = {}): Promise<boolean> {
  let refused = null as string | null;
  const ok = await run(
    root,
    label,
    async () => {
      refused = null;
      try {
        await fn();
      } catch (e) {
        const msg = errMsg(e);
        if (cancelled.has(root) || !parsePushRefusal(msg)) throw e;
        refused = msg;
      }
    },
    { network: true },
  );
  if (!ok) return false;
  if (refused === null) {
    if (opts.success) toast.ok(opts.success);
    return true;
  }
  if (!(await switchRemoteHost(root, remote, label, refused))) return false;
  return runPush(root, label, remote, fn, opts);
}

export async function choosePushAccount(root: string, remoteName?: string) {
  const name = remoteName ?? await pickRemote(root, sm.t("pushAccount"));
  if (!name) return false;
  try {
    const remote = (await ssh.repoRemotes(root)).find((r) => r.name === name);
    if (!remote?.owner || !remote.repo) {
      toast.error(sm.t("unsupportedRemote", { name }));
      return false;
    }
    const alias = await askSwitchHost({ ...remote, owner: remote.owner, repo: remote.repo });
    if (!alias) return false;
    return run(root, sm.t("pushAccount"), () => ssh.setRemoteHost(root, name, alias, remote.url), { barrier: false });
  } catch (e) {
    toast.error(errMsg(e));
    return false;
  }
}

/** The push-refused dialog for a GitHub SSH remote; true once the remote goes through the chosen host. */
async function switchRemoteHost(root: string, remoteName: string, label: string, error: string): Promise<boolean> {
  const refusal = parsePushRefusal(error);
  const remote = refusal ? await ssh.repoRemotes(root).then((rs) => rs.find((r) => r.name === remoteName), () => undefined) : undefined;
  if (!refusal || !isGithubSshRemote(remote)) {
    toast.error(m.t("opFailed", { label, error }));
    return false;
  }
  const alias = await askSwitchHost(remote, refusal);
  if (!alias) return false;
  return run(root, sm.t("setRemoteHost"), () => ssh.setRemoteHost(root, remote.name, alias, remote.url), { barrier: false });
}

// --- stash
export async function stash(root: string, askMessage = false) {
  let message: string | null = null;
  if (askMessage) {
    const r = await openDialog({ title: m.t("stash"), fields: [{ key: "m", label: m.t("stashMessage") }], okText: m.t("stash") });
    if (!r) return false;
    message = r.values.m.trim() || null;
  }
  return run(root, m.t("stash"), () => act(root, { type: "stashPush", message, includeUntracked: true }), { success: m.t("stashed") });
}

/** Resolve a stash by sha against the current list (indexes shift when stashes change). */
function findStash(root: string, sha?: string) {
  const list = st(root)?.stashes ?? [];
  return sha ? list.find((x) => x.sha === sha) : list[0];
}

/** Pop a stash (default: the latest). */
export async function stashPop(root: string, sha?: string) {
  const s = findStash(root, sha);
  if (!s) {
    toast.info(m.t(sha ? "stashGone" : "noStash"));
    return false;
  }
  return run(root, m.t("popStash"), () => act(root, { type: "stashPop", index: s.index, sha: s.sha }), { success: m.t("popped") });
}

export async function stashApply(root: string, sha: string) {
  const s = findStash(root, sha);
  if (!s) {
    toast.info(m.t("stashGone"));
    return false;
  }
  return run(root, m.t("applyStash"), () => act(root, { type: "stashApply", index: s.index, sha: s.sha }), { success: m.t("applied") });
}

export async function stashDrop(root: string, sha: string) {
  const s = findStash(root, sha);
  if (!s) {
    toast.info(m.t("stashGone"));
    return false;
  }
  const ok = await confirmDialog({
    title: m.t("dropStash"),
    message: m.t("dropStashMsg", { stash: `stash@{${s.index}}`, message: s.message }),
    okText: common.t("delete"),
    danger: true,
  });
  if (!ok) return false;
  // Re-resolve after the dialog: the list may have changed while it was open.
  const cur = findStash(root, sha);
  if (!cur) return false;
  return run(root, m.t("dropStash"), () => act(root, { type: "stashDrop", index: cur.index, sha: cur.sha }), {
    success: m.t("stashDropped"),
    undo: {
      label: m.t("dropStash"),
      // restore the entry itself (not its changes into the working tree), so redo can drop it again
      undo: () => act(root, { type: "stashStore", sha: cur.sha, message: cur.message }),
      redo: async () => {
        const s = findStash(root, cur.sha);
        if (!s) throw new Error(m.t("stashGone"));
        await act(root, { type: "stashDrop", index: s.index, sha: s.sha });
      },
    },
  });
}

// --- working tree
export async function discardAll(root: string) {
  const ok = await confirmDialog({
    title: m.t("discardAllTitle"),
    message: m.t("discardAllMsg"),
    okText: common.t("discard"),
    danger: true,
  });
  if (!ok) return false;
  // `saved` is the snapshot the next undo restores. Redo discards again and saves a *new*
  // snapshot (it also holds anything edited between undo and redo), which the next undo uses.
  let saved = null as string | null;
  return run(root, m.t("discardChanges"), async () => {
    saved = await git.discardAll(root);
  }, {
    success: m.t("discardedAll"),
    undo: () =>
      saved
        ? {
            label: m.t("discardAllTitle"),
            undo: async () => {
              // A redo that found nothing to discard left nothing to restore: drop the entry.
              if (!saved) throw new DropEntry(m.t("nothingToRestore"));
              await act(root, { type: "stashApplySha", sha: saved });
            },
            redo: async () => {
              saved = await git.discardAll(root);
            },
          }
        : null,
  });
}

export async function discardFiles(root: string, files: { path: string; status: string; oldPath?: string | null }[]) {
  if (files.length === 0) return false;
  const ok = await confirmDialog({
    title: m.t("discardChanges"),
    message: files.length === 1 ? m.t("discardFileMsg", { path: files[0].path }) : m.t("discardFilesMsg", { count: files.length }),
    okText: common.t("discard"),
    danger: true,
  });
  if (!ok) return false;
  const untracked = files.filter((f) => f.status === "?").map((f) => f.path);
  const renames = files.flatMap((f) => f.status === "R" && f.oldPath ? [{ path: f.path, oldPath: f.oldPath }] : []);
  const tracked = files.filter((f) => f.status !== "?" && !(f.status === "R" && f.oldPath)).map((f) => f.path);
  return run(root, m.t("discardChanges"), () => git.discard(root, tracked, untracked, renames), { refresh: "status" });
}

export async function stageFiles(root: string, paths: string[]) {
  return run(root, m.t("stage"), () => git.stage(root, paths), { refresh: "status" });
}
export async function unstageFiles(root: string, paths: string[]) {
  return run(root, m.t("unstage"), () => git.unstage(root, paths), { refresh: "status" });
}

/** Apply a hand-built patch (hunk/line staging). */
export async function applyPatch(root: string, patch: string, cached: boolean, reverse: boolean, label: string) {
  return run(root, label, () => git.applyPatch(root, patch, cached, reverse), { refresh: "status" });
}

// --- in-progress operations
export async function abortOp(root: string) {
  const op = st(root)?.operation;
  if (!op) return false;
  const name = opLabel(op);
  const ok =
    op === "bisect"
      ? await confirmDialog({ title: m.t("endBisect"), message: m.t("endBisectMsg"), okText: m.t("endBisect") })
      : await confirmDialog({ title: m.t("abortTitle", { op: name }), message: m.t("abortMsg", { op: name }), okText: common.t("abort"), danger: true });
  if (!ok) return false;
  return run(root, op === "bisect" ? m.t("endBisect") : m.t("abortTitle", { op: name }), () => act(root, { type: "abort", op }), {
    success: op === "bisect" ? m.t("bisectEnded") : m.t("aborted", { op: name }),
  });
}
export async function continueOp(root: string) {
  const op = st(root)?.operation;
  if (!op || !opCanContinue(op)) return false;
  const name = opLabel(op);
  return run(root, m.t("continueOp", { op: name }), () => act(root, { type: "continue", op }), { success: m.t("continued", { op: name }) });
}
export async function skipOp(root: string) {
  const op = st(root)?.operation;
  if (!op || !opCanSkip(op)) return false;
  return run(root, m.t("skip"), () => act(root, { type: "skip", op }));
}
export async function resolveWith(root: string, path: string, side: "ours" | "theirs") {
  return run(root, m.t("resolveConflict"), () => act(root, { type: "resolveWith", path, side }), {
    success: m.t(side === "ours" ? "resolvedOurs" : "resolvedTheirs", { path }),
    refresh: "status",
  });
}

// --- tabs
/** Close a tab; asks first while one of its ops is running or queued (it would finish unseen), unless
 *  `force` (the tab's directory is already gone). */
export async function closeTab(root: string, force = false) {
  const d = repos().repos[root];
  if (!d) return;
  if (!force && isBusy(root)) {
    const ok = await confirmDialog({
      title: m.t("closeTabTitle"),
      message: m.t("closeTabMsg", { name: d.info.name || basename(root), op: d.busy ?? m.t("queued") }),
      okText: common.t("close"),
      danger: true,
    });
    if (!ok || !repos().repos[root]) return;
  }
  // nobody will see the result of a background fetch any more
  if (bgFetches.has(root)) void git.cancelNetwork(root).catch(() => 0);
  // per-repo bookkeeping (queues / bgFetches remove their own entries when they settle)
  cancelled.delete(root);
  fetchSkipToldFor.delete(root);
  lastGitSync.delete(root);
  repos().closeTab(root);
}

// --- misc
/** Install the `gd` command-line launcher (Welcome page and Settings). */
export async function installCli() {
  try {
    const msg = await git.installCli();
    toast.ok(msg || m.t("cliInstalled"));
  } catch (e) {
    toast.error(m.t("cliInstallFailed", { error: errMsg(e) }));
  }
}

export async function copy(text: string, what = "") {
  try {
    await navigator.clipboard.writeText(text);
    toast.ok(what ? m.t("copiedWhat", { what }) : m.t("copied"));
  } catch (e) {
    toast.error(errMsg(e));
  }
}
