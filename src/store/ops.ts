// High-level git operations shared by toolbar, sidebar, graph and panels.
// Each op: asks for input/confirmation if needed, runs git, toasts the result,
// records undo where it's safe, and refreshes the repo.
import { git, errMsg, FETCH_SKIPPED, type Action, type CommitResult, type HeadGuard, type HeadInfo, type RefInfo } from "../api/git";
import { repos, type RepoData, type UndoEntry } from "./repo";
import { settings } from "./settings";
import { toast, promptDialog, confirmDialog, chooseDialog, openDialog } from "../components/ui";
import { isLeaseFailure, isNonFastForward } from "../lib/pushErrors";
import { opCanContinue, opCanSkip, opLabel } from "../lib/operation";
import { basename } from "../lib/format";
import { accounts, ACCOUNT_MISMATCH, type BindRequest, type RepoBinding } from "../api/accounts";
import { fixRequest, identityLine, mismatchDetail } from "../lib/accountsView";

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

// ---------------------------------------------------------------- serialisation
// Git ops of one repo run one at a time (concurrent git commands race on index.lock / refs).
// Rule:
//  - network ops (fetch / pull / push / remote deletes / tag push) are *rejected* with a toast while
//    anything else runs or is queued: they are slow, and silently queueing a push behind a pull
//    (or a second click on Pull) would surprise the user;
//  - every other op is *queued* (FIFO) and runs as soon as the previous one finishes, so quick
//    local actions (stage, unstage, discard, commit, checkout, …) never get lost.
// `busy` shows the label of the op currently running and is cleared only when the queue is empty.
// The periodic background fetch does NOT use this queue (see backgroundFetch below).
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
  /** Undo entry recorded on success. Passing this option (even when the function returns null) means the
   *  op is accounted for in the undo history, so it is no barrier (see `barrier`). */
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
   * Clear the undo AND redo stacks after the op ran (successfully or not). Entries recorded before a
   * ref-moving op that records no entry of its own (merge, pull, rebase, cherry-pick, stash, …) would
   * replay against a history they no longer match. Default: true for local ops that refresh "all" and
   * record no undo; false for network ops (fetch / push don't move local branches), "status" ops and
   * undo / redo.
   */
  barrier?: boolean;
}

/** Network ops the user asked to cancel (their failure is reported as "cancelled", not as an error). */
const cancelled = new Set<string>();

/** Run something with a busy label, toast errors, refresh afterwards. Returns success. */
export async function run(root: string, label: string, fn: () => Promise<unknown>, opts: RunOpts = {}): Promise<boolean> {
  if (opts.network) {
    if (isBusy(root)) {
      if (!opts.quiet) toast.info(`有操作正在进行，请稍后再试（${label}）`);
      return false;
    }
    // A background fetch must not block (or race) what the user asked for: stop it and go ahead.
    const bg = bgFetches.get(root);
    if (bg) {
      await git.cancelNetwork(root).catch(() => 0);
      await bg;
      if (isBusy(root)) {
        if (!opts.quiet) toast.info(`有操作正在进行，请稍后再试（${label}）`);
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
      if (opts.network && cancelled.delete(root)) toast.info(`已取消：${label}`);
      else if (!opts.quiet) toast.error(`${label}失败\n${errMsg(e)}`);
      return false;
    }
  });
  if (barrier) clearHistory(root);
  if (ok) {
    if (opts.success) toast.ok(opts.success);
    const entry = typeof opts.undo === "function" ? opts.undo() : opts.undo;
    if (entry && !opts.history) pushUndo(root, entry);
  }
  // Refresh outside the lock: a burst of quick ops (stage, stage, stage…) coalesces into one refresh.
  const r = repos();
  if (r.repos[root]) await (opts.refresh === "status" ? r.refreshStatus(root) : r.refreshAll(root));
  return ok;
}

/** Kill the running network op (fetch / pull / push …) of a repo. */
export async function cancelNetwork(root: string) {
  cancelled.add(root);
  try {
    const n = await git.cancelNetwork(root);
    if (n === 0) {
      cancelled.delete(root);
      toast.info("没有正在运行的网络操作");
    }
  } catch (e) {
    cancelled.delete(root);
    toast.error(`取消失败\n${errMsg(e)}`);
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

// ---------------------------------------------------------------- undo / redo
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
  const verb = dir === "undo" ? "撤销" : "重做";
  if (isBusy(root)) {
    toast.info(`有操作正在进行，请稍后再${verb}`);
    return false;
  }
  const top = repos().repos[root]?.[dir].at(-1);
  if (!top) {
    toast.info(dir === "undo" ? "没有可撤销的操作" : "没有可重做的操作");
    return false;
  }
  let outcome = "none" as "none" | "ok" | "failed" | "dropped";
  let entry = null as UndoEntry | null;
  let detail = "";
  await run(
    root,
    `${verb} ${top.label}`,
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
    toast.ok(`已${verb}：${e.label}`);
    return true;
  }
  if (outcome === "dropped") toast.info(detail);
  else if (outcome === "failed") toast.error(`${verb}失败：${e.label}\n${detail}`);
  return false;
}

export const undo = (root: string) => history(root, "undo");
export const redo = (root: string) => history(root, "redo");

// ---------------------------------------------------------------- branches
/** Checkout a local branch, a remote branch (creates tracking branch), a tag or a commit. */
export async function checkout(root: string, target: { ref?: RefInfo; sha?: string }) {
  const ref = target.ref;
  if (ref?.kind === "remote") {
    const localName = ref.name.slice((ref.remote?.length ?? 0) + 1);
    const existing = st(root)?.refs.find((r) => r.kind === "local" && r.name === localName);
    if (existing) {
      return checkout(root, { ref: existing });
    }
    return run(root, "检出", () => act(root, { type: "checkoutRemote", remoteRef: ref.full, localName }), {
      success: `已检出 ${localName}（跟踪 ${ref.name}）`,
    });
  }
  // local branch: its name (a full refs/heads/x would detach); tag: the full ref (a branch of the same
  // name would win otherwise); commit: the sha
  const t = ref ? (ref.kind === "tag" ? ref.full : ref.name) : target.sha!;
  const what = ref ? ref.name : short(t);
  if (!ref && target.sha) {
    const ok = await confirmDialog({
      title: "检出提交",
      message: `检出 ${short(target.sha)} 会进入 detached HEAD 状态，确定吗？`,
    });
    if (!ok) return false;
  }
  // Where HEAD was / is, read inside the queued task (earlier queued ops may have moved it).
  let before = null as HeadInfo | null;
  let after = null as HeadInfo | null;
  return run(
    root,
    "检出",
    async () => {
      before = await freshHead(root);
      await act(root, { type: "checkout", target: t });
      after = await freshHead(root);
    },
    {
      success: `已检出 ${what}`,
      undo: () => {
        const b = before;
        const a = after;
        if (!b?.sha || !a?.sha || (b.sha === a.sha && b.branch === a.branch)) return null;
        const back = b.branch ?? b.sha;
        return {
          label: `检出 ${what}`,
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
    title: "新建分支",
    label: `起点：${startPoint.length === 40 ? short(startPoint) : startPoint}`,
    placeholder: "feature/my-branch",
    okText: "创建",
  });
  if (!name) return false;
  let prev = null as HeadInfo | null;
  let tip = null as string | null;
  return run(
    root,
    "新建分支",
    async () => {
      if (checkoutAfter) prev = await freshHead(root);
      tip = shaOf(await act(root, { type: "createBranch", name, start: startPoint, checkout: checkoutAfter }));
    },
    {
      success: `已创建分支 ${name}`,
      undo: () => {
        const sha = tip;
        const p = prev;
        // No sha back (older backend) / unborn HEAD before: nothing safe to undo with.
        if (!sha || (checkoutAfter && !p?.sha)) return null;
        const back = p ? p.branch ?? p.sha! : null;
        return {
          label: `新建分支 ${name}`,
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
      title: "删除远程分支",
      message: `确定要删除远程分支 ${ref.name} 吗？这会执行 git push ${remote} --delete ${name}`,
      okText: "删除",
      danger: true,
    });
    if (!ok) return false;
    return run(root, "删除远程分支", () => act(root, { type: "deleteRemoteBranch", remote, name }), {
      success: `已删除 ${ref.name}`,
      network: true,
    });
  }
  if (ref.isHead) {
    toast.error("不能删除当前检出的分支");
    return false;
  }
  const ok = await confirmDialog({
    title: "删除分支",
    message: `确定要删除本地分支 ${ref.name} 吗？（可以撤销）`,
    okText: "删除",
    danger: true,
  });
  if (!ok) return false;
  // The backend returns what the branch really pointed at (ref.sha may be stale).
  let was = null as string | null;
  return run(
    root,
    "删除分支",
    async () => {
      was = shaOf(await act(root, { type: "deleteBranch", name: ref.name, force: true }));
    },
    {
      success: `已删除分支 ${ref.name}`,
      undo: () => {
        const sha = was;
        if (!sha) return null;
        return {
          label: `删除分支 ${ref.name}`,
          undo: () => act(root, { type: "createBranch", name: ref.name, start: sha, checkout: false }),
          redo: () => act(root, { type: "deleteBranch", name: ref.name, force: true, expect: sha }),
        };
      },
    },
  );
}

export async function renameBranch(root: string, ref: RefInfo) {
  const name = await promptDialog({ title: "重命名分支", initial: ref.name, okText: "重命名" });
  if (!name || name === ref.name) return false;
  return run(root, "重命名分支", () => act(root, { type: "renameBranch", old: ref.name, new: name }), {
    success: `已重命名为 ${name}`,
    undo: {
      label: `重命名 ${ref.name}`,
      undo: () => act(root, { type: "renameBranch", old: name, new: ref.name }),
      redo: () => act(root, { type: "renameBranch", old: ref.name, new: name }),
    },
  });
}

export async function setUpstream(root: string, ref: RefInfo) {
  const s = st(root);
  const remotes = s?.refs.filter((r) => r.kind === "remote") ?? [];
  const guess = remotes.find((r) => r.name.endsWith("/" + ref.name))?.name ?? `origin/${ref.name}`;
  const up = await promptDialog({ title: `设置 ${ref.name} 的上游分支`, initial: ref.upstream ?? guess, okText: "设置" });
  if (!up) return false;
  // config only: no refs move, the undo history stays valid
  return run(root, "设置上游", () => act(root, { type: "setUpstream", branch: ref.name, upstream: up }), {
    success: `${ref.name} → ${up}`,
    barrier: false,
  });
}

/**
 * HEAD guard for an op on branch `into` (or the current branch), as the user sees it right now (after
 * the confirmation dialog). The backend refuses if HEAD isn't there when the op actually runs.
 */
function guardFor(root: string, into: string | undefined, what: string): HeadGuard | null {
  const s = st(root);
  if (into) {
    const tip = s?.refs.find((r) => r.kind === "local" && r.name === into)?.sha;
    if (!tip) {
      toast.error(`分支 ${into} 已不存在，已取消${what}`);
      return null;
    }
    return { head: tip, branch: into };
  }
  const head = s?.head;
  if (!head?.branch || !head.sha) {
    toast.error(`当前不在分支上（detached HEAD），已取消${what}`);
    return null;
  }
  return { head: head.sha, branch: head.branch };
}

/** Merge `source` into the current branch, or into `into` (checked out first). */
export async function merge(root: string, source: RefInfo, into?: string) {
  const target = into ?? currentBranch(root);
  if (!target) {
    toast.error("detached HEAD 状态下不能合并，请先检出分支");
    return false;
  }
  const mode = await chooseDialog({
    title: `合并 ${source.name} → ${target}`,
    choices: [
      { value: "default", label: "Merge", description: "能快进就快进，否则创建合并提交" },
      { value: "no-ff", label: "Merge (--no-ff)", description: "总是创建合并提交" },
      { value: "ff-only", label: "Fast-forward only", description: "只允许快进" },
      { value: "squash", label: "Squash", description: "压缩成暂存的改动，需要手动提交" },
    ],
    okText: "合并",
  });
  if (!mode) return false;
  if (!into && currentBranch(root) !== target) {
    toast.error(`当前分支已变为 ${currentBranch(root) ?? "detached HEAD"}，已取消合并`);
    return false;
  }
  const guard = guardFor(root, into, "合并");
  if (!guard) return false;
  return run(
    root,
    "合并",
    async () => {
      if (into) await act(root, { type: "checkout", target: into });
      // full ref: a tag with the same name as the branch must not win
      return act(root, { type: "merge", target: source.full, mode: mode as "default", guard });
    },
    { success: `已将 ${source.name} 合并到 ${target}` },
  );
}

/** Rebase `branch` (default: current) onto `onto`. */
export async function rebase(root: string, onto: RefInfo, branch?: string) {
  const target = branch ?? currentBranch(root);
  if (!target) {
    toast.error("detached HEAD 状态下不能 rebase");
    return false;
  }
  const ok = await confirmDialog({ title: "Rebase", message: `把 ${target} rebase 到 ${onto.name} 上？`, okText: "Rebase" });
  if (!ok) return false;
  if (!branch && currentBranch(root) !== target) {
    toast.error(`当前分支已变为 ${currentBranch(root) ?? "detached HEAD"}，已取消 rebase`);
    return false;
  }
  const guard = guardFor(root, branch, " rebase");
  if (!guard) return false;
  return run(
    root,
    "Rebase",
    async () => {
      if (branch) await act(root, { type: "checkout", target: branch });
      return act(root, { type: "rebase", onto: onto.full, guard });
    },
    { success: `已将 ${target} rebase 到 ${onto.name}` },
  );
}

// ---------------------------------------------------------------- commits
export async function cherryPick(root: string, sha: string) {
  return run(root, "Cherry-pick", () => act(root, { type: "cherryPick", sha }), { success: `已 cherry-pick ${short(sha)}` });
}

export async function revert(root: string, sha: string, isMerge: boolean) {
  const ok = await confirmDialog({ title: "Revert", message: `创建一个新提交来撤销 ${short(sha)} 的改动？`, okText: "Revert" });
  if (!ok) return false;
  return run(root, "Revert", () => act(root, { type: "revert", sha, mainline: isMerge ? 1 : null }), {
    success: `已 revert ${short(sha)}`,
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
    title: `Reset ${mode}`,
    message:
      mode === "hard"
        ? `把 ${branch} 重置到 ${short(sha)}，并丢弃所有未提交的改动。工作区改动无法恢复！`
        : `把 ${branch} 重置到 ${short(sha)}（${mode === "soft" ? "保留暂存区和工作区" : "保留工作区"}）`,
    okText: "Reset",
    danger: mode === "hard",
  });
  if (!ok) return false;
  return run(root, "Reset", () => act(root, { type: "reset", target: sha, mode, guard: prev ? at(prev) : null }), {
    success: `${branch} 已重置到 ${short(sha)}`,
    undo: prev
      ? {
          label: `reset ${mode} 到 ${short(sha)}`,
          // same mode back: soft restores HEAD only, mixed also the index (a soft undo of a mixed reset
          // would leave the target's tree staged), hard (as --keep) also the working tree
          undo: () => act(root, { type: "reset", target: prev, mode: again, guard: at(sha) }),
          redo: () => act(root, { type: "reset", target: sha, mode: again, guard: at(prev) }),
        }
      : undefined,
  });
}

export async function commit(root: string, message: string, amend: boolean, retried = false): Promise<boolean> {
  // The backend reports where HEAD really was / is (the UI state may be stale), and undo / redo
  // only move HEAD if it is still there.
  let res = null as CommitResult | null;
  let failure = null as string | null;
  const label = amend ? "修改提交" : "提交";
  const ok = await run(root, label, async () => {
    try {
      res = await git.commit(root, message, amend);
    } catch (e) {
      failure = errMsg(e);
      throw e;
    }
  }, {
    quiet: true, // errors reported below: an account mismatch gets its own dialog
    success: amend ? "已修改上一次提交" : "提交成功",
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
  if (ok || failure === null) return ok;
  const detail = mismatchDetail(failure, ACCOUNT_MISMATCH);
  if (detail === null || retried) {
    toast.error(`${label}失败\n${failure}`);
    return false;
  }
  return resolveAccountMismatch(root, detail, () => commit(root, message, amend, true));
}

// ---------------------------------------------------------------- account binding
/**
 * The backend refused a commit because user.email ≠ the bound account's email. Explain, and offer to
 * restore the bound identity and commit again (`retry`).
 */
async function resolveAccountMismatch(root: string, detail: string, retry: () => Promise<boolean>): Promise<boolean> {
  const b = await repos().refreshBinding(root);
  const req = fixRequest(b);
  if (!b || !req) {
    toast.error(`提交已阻止：提交身份与此仓库绑定的 GitHub 账号不一致\n${detail}\n绑定信息不完整，请在工具栏的账号菜单中重新绑定。`);
    return false;
  }
  const go = await confirmDialog({
    title: "提交已阻止：身份与绑定账号不一致",
    message: [
      `此仓库绑定了 GitHub 账号 @${b.login}（SSH 别名 ${b.alias}），但当前的提交邮箱不是该账号的邮箱。`,
      "为避免用错误的身份（例如公司邮箱）发布提交，已阻止本次提交。",
      "",
      `绑定邮箱：${b.expectedEmail}`,
      `当前身份：${identityLine(b.userName, b.userEmail)}`,
      ...(detail ? ["", detail] : []),
      "",
      `「修正身份并提交」会把此仓库的 user.name / user.email 改为 ${identityLine(req.name, req.email)} 后重新提交。`,
    ].join("\n"),
    okText: "修正身份并提交",
    danger: true,
  });
  if (!go) return false;
  if (!(await bindAccount(root, req, "修正身份"))) return false;
  return retry();
}

/** Bind (or re-bind) the repo to a GitHub account. Returns success. */
export async function bindAccount(root: string, req: BindRequest, label = "绑定账号"): Promise<boolean> {
  let result = null as RepoBinding | null;
  const ok = await run(root, label, async () => {
    result = await accounts.bind(root, req);
  }, { refresh: "status", barrier: false });
  if (ok && result) {
    const b: RepoBinding = result;
    repos().patch(root, { binding: b });
    if (b.ok) toast.ok(`${label === "绑定账号" ? "已绑定" : "已修正"} @${b.login}\n提交身份：${identityLine(b.userName, b.userEmail)}`);
    else toast.error(`已绑定 @${b.login}，但配置仍有问题：\n${b.problems.map((p) => `• ${p}`).join("\n")}`);
  }
  void repos().refreshBinding(root);
  return ok;
}

/** Remove the repo's account binding (after confirmation). */
export async function unbindAccount(root: string): Promise<boolean> {
  const b = repos().repos[root]?.binding;
  const ok = await confirmDialog({
    title: b ? `解除绑定 @${b.login}？` : "解除账号绑定？",
    message: "将移除此仓库的 gitdiff.* 设置和 SSH 别名改写规则（url.insteadOf），之后提交不再校验作者邮箱。\n仓库的 user.name / user.email 保持不变。",
    okText: "解除绑定",
    danger: true,
  });
  if (!ok) return false;
  const done = await run(root, "解除绑定", () => accounts.unbind(root), { refresh: "status", barrier: false, success: "已解除账号绑定" });
  if (done) repos().patch(root, { binding: null });
  void repos().refreshBinding(root);
  return done;
}

/** Restore the bound account's identity (user.name / user.email, insteadOf rules). */
export async function fixIdentity(root: string): Promise<boolean> {
  const b = await repos().refreshBinding(root);
  const req = fixRequest(b);
  if (!req) {
    toast.error("无法自动修正：绑定信息不完整，请重新绑定账号");
    return false;
  }
  return bindAccount(root, req, "修正身份");
}

// ---------------------------------------------------------------- tags
export async function createTag(root: string, sha: string, annotated = false) {
  const r = await openDialog({
    title: annotated ? "新建附注标签" : "新建标签",
    message: `目标：${short(sha)}`,
    fields: [
      { key: "name", label: "标签名", placeholder: "v1.0.0" },
      ...(annotated ? [{ key: "msg", label: "说明", multiline: true }] : []),
    ],
    okText: "创建",
    validate: (v) => (v.name.trim() ? null : "标签名不能为空"),
  });
  if (!r) return false;
  const name = r.values.name.trim();
  const message = annotated ? r.values.msg ?? "" : null;
  return run(root, "新建标签", () => act(root, { type: "createTag", name, target: sha, message }), {
    success: `已创建标签 ${name}`,
    undo: {
      label: `新建标签 ${name}`,
      undo: () => act(root, { type: "deleteTag", name }),
      redo: () => act(root, { type: "createTag", name, target: sha, message }),
    },
  });
}

export async function deleteTag(root: string, ref: RefInfo) {
  const ok = await confirmDialog({ title: "删除标签", message: `删除本地标签 ${ref.name}？`, okText: "删除", danger: true });
  if (!ok) return false;
  // `git tag -d` prints "Deleted tag 'x' (was <object>)" (possibly translated; the id comes last): for an
  // annotated tag that is the tag object, so pointing the recreated ref at it restores the annotation
  // (ref.sha is the peeled commit).
  let was: string | null = null;
  return run(root, "删除标签", async () => {
    const out = await act(root, { type: "deleteTag", name: ref.name });
    was = /([0-9a-f]{7,64})[^0-9a-zA-Z]*$/.exec(out.trim())?.[1] ?? null;
  }, {
    success: `已删除标签 ${ref.name}`,
    undo: {
      label: `删除标签 ${ref.name}`,
      undo: () => act(root, { type: "createTag", name: ref.name, target: was ?? ref.sha, message: null }),
      redo: () => act(root, { type: "deleteTag", name: ref.name }),
    },
  });
}

async function pickRemote(root: string, title: string): Promise<string | null> {
  const remotes = st(root)?.remotes ?? [];
  if (remotes.length === 0) {
    toast.error("没有配置 remote");
    return null;
  }
  if (remotes.length === 1) return remotes[0];
  return chooseDialog({ title, choices: remotes.map((r) => ({ value: r, label: r })) });
}

export async function pushTag(root: string, ref: RefInfo) {
  const remote = await pickRemote(root, `推送标签 ${ref.name} 到`);
  if (!remote) return false;
  return run(root, "推送标签", () => act(root, { type: "pushTag", remote, name: ref.name }), { success: `已推送 ${ref.name} 到 ${remote}`, network: true });
}

export async function deleteRemoteTag(root: string, ref: RefInfo) {
  const remote = await pickRemote(root, `从哪个 remote 删除标签 ${ref.name}`);
  if (!remote) return false;
  const ok = await confirmDialog({ title: "删除远程标签", message: `从 ${remote} 删除标签 ${ref.name}？`, okText: "删除", danger: true });
  if (!ok) return false;
  return run(root, "删除远程标签", () => act(root, { type: "deleteRemoteTag", remote, name: ref.name }), { success: `已从 ${remote} 删除 ${ref.name}`, network: true });
}

// ---------------------------------------------------------------- remote sync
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
  if (isBusy(root) || bgFetches.has(root)) return false;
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
  const r = repos();
  if (ok && r.repos[root]) {
    await r.refreshState(root);
    await r.refreshLog(root);
  }
  return ok;
}

/** `background`: the periodic auto fetch (see backgroundFetch). */
export async function fetchAll(root: string, background = false) {
  if (background) return backgroundFetch(root);
  return run(root, "Fetch", () => act(root, { type: "fetch", remote: null, prune: true }), { success: "Fetch 完成", network: true });
}

export async function pull(root: string, mode = settings().pullMode) {
  const label = { "ff-only": "Pull (fast-forward)", merge: "Pull (merge)", rebase: "Pull (rebase)" }[mode];
  // moves the current branch without an undo entry: a barrier for the undo history
  return run(root, label, () => act(root, { type: "pull", mode }), { success: "Pull 完成", network: true, barrier: true });
}

export async function push(root: string, branchName?: string, forceAsk = false) {
  const s = st(root);
  const branch = branchName ?? s?.head.branch;
  if (!s || !branch) {
    toast.error("请先检出一个分支");
    return false;
  }
  const ref = s.refs.find((r) => r.kind === "local" && r.name === branch);
  let remote: string;
  let remoteBranch: string;
  let setUp = false;
  if (ref?.upstream && !ref.gone) {
    const remoteName = s.remotes.find((r) => ref.upstream!.startsWith(r + "/")) ?? "origin";
    remote = remoteName;
    remoteBranch = ref.upstream.slice(remoteName.length + 1);
  } else {
    const r = await openDialog({
      title: `推送 ${branch}`,
      message: "该分支还没有上游分支，将推送并设置上游。",
      choices: s.remotes.map((x) => ({ value: x, label: `${x}/${branch}` })),
      okText: "推送",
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
  const seenRemote = () => st(root)?.refs.find((r) => r.kind === "remote" && r.name === `${remote}/${remoteBranch}`)?.sha ?? null;
  const leaseText = (lease: string | null) =>
    lease ? `只有当 ${remote}/${remoteBranch} 仍是 ${short(lease)}（你在图中看到的版本）时才会覆盖。` : `只有当 ${remote}/${remoteBranch} 不存在时才会推送。`;
  const forcePush = (lease: string | null) =>
    run(
      root,
      "Force push",
      async () => {
        try {
          await doPush(true, lease);
        } catch (e) {
          // Only the lease check is explained; a hook / protected-branch refusal is shown as is.
          if (!isLeaseFailure(errMsg(e))) throw e;
          throw new Error(`${remote}/${remoteBranch} 已有你还没看到的新提交，已取消强制推送。请先 Fetch 查看远端改动再决定。\n\n${errMsg(e)}`);
        }
      },
      { success: `已强制推送 ${branch}`, network: true },
    );
  if (forceAsk) {
    const lease = seenRemote();
    const ok = await confirmDialog({
      title: "Force push",
      message: `强制推送 ${branch} → ${remote}/${remoteBranch}？\n\n${leaseText(lease)}`,
      okText: "Force push",
      danger: true,
    });
    if (!ok) return false;
    return forcePush(lease);
  }
  // A non-fast-forward rejection is not an error toast: ask (outside the op lock) whether to force push.
  // Server-side refusals ([remote rejected]: hooks, protected branches) are errors – forcing can't help.
  let rejected = null as string | null; // (assigned in the callback: keep TS from narrowing it to null)
  const ok = await run(
    root,
    "Push",
    async () => {
      try {
        await doPush(false);
      } catch (e) {
        const msg = errMsg(e);
        if (!isNonFastForward(msg)) throw e;
        rejected = msg;
      }
    },
    { network: true },
  );
  if (!ok) return false;
  if (rejected === null) {
    toast.ok(`已推送 ${branch} → ${remote}/${remoteBranch}`);
    return true;
  }
  const lease = seenRemote();
  const force = await confirmDialog({
    title: "推送被拒绝",
    message: `远程分支有本地没有的提交。\n\n${rejected}\n\n要强制推送吗？${leaseText(lease)}`,
    okText: "Force push",
    danger: true,
  });
  return force ? forcePush(lease) : false;
}

// ---------------------------------------------------------------- stash
export async function stash(root: string, askMessage = false) {
  let message: string | null = null;
  if (askMessage) {
    const m = await openDialog({ title: "Stash", fields: [{ key: "m", label: "说明（可选）" }], okText: "Stash" });
    if (!m) return false;
    message = m.values.m.trim() || null;
  }
  return run(root, "Stash", () => act(root, { type: "stashPush", message, includeUntracked: true }), { success: "已 stash 当前改动" });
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
    toast.info(sha ? "该 stash 已不存在，请刷新" : "没有 stash");
    return false;
  }
  return run(root, "Pop stash", () => act(root, { type: "stashPop", index: s.index, sha: s.sha }), { success: "已 pop stash" });
}

export async function stashApply(root: string, sha: string) {
  const s = findStash(root, sha);
  if (!s) {
    toast.info("该 stash 已不存在，请刷新");
    return false;
  }
  return run(root, "Apply stash", () => act(root, { type: "stashApply", index: s.index, sha: s.sha }), { success: "已 apply stash" });
}

export async function stashDrop(root: string, sha: string) {
  const s = findStash(root, sha);
  if (!s) {
    toast.info("该 stash 已不存在，请刷新");
    return false;
  }
  const ok = await confirmDialog({ title: "删除 stash", message: `删除 stash@{${s.index}}：${s.message}？（可以撤销）`, okText: "删除", danger: true });
  if (!ok) return false;
  // Re-resolve after the dialog: the list may have changed while it was open.
  const cur = findStash(root, sha);
  if (!cur) return false;
  return run(root, "删除 stash", () => act(root, { type: "stashDrop", index: cur.index, sha: cur.sha }), {
    success: "已删除 stash",
    undo: {
      label: "删除 stash",
      // restore the entry itself (not its changes into the working tree), so redo can drop it again
      undo: () => act(root, { type: "stashStore", sha: cur.sha, message: cur.message }),
      redo: async () => {
        const s = findStash(root, cur.sha);
        if (!s) throw new Error("该 stash 已不存在，请刷新");
        await act(root, { type: "stashDrop", index: s.index, sha: s.sha });
      },
    },
  });
}

// ---------------------------------------------------------------- working tree
export async function discardAll(root: string) {
  const ok = await confirmDialog({
    title: "丢弃所有改动",
    message: "丢弃所有已暂存、未暂存和未跟踪的改动？（可以用 Undo 恢复）",
    okText: "丢弃",
    danger: true,
  });
  if (!ok) return false;
  // `saved` is the snapshot the next undo restores. Redo discards again and saves a *new*
  // snapshot (it also holds anything edited between undo and redo), which the next undo uses.
  let saved = null as string | null;
  return run(root, "丢弃改动", async () => {
    saved = await git.discardAll(root);
  }, {
    success: "已丢弃所有改动",
    undo: () =>
      saved
        ? {
            label: "丢弃所有改动",
            undo: async () => {
              // A redo that found nothing to discard left nothing to restore: drop the entry.
              if (!saved) throw new DropEntry("没有需要恢复的改动（重做时工作区已经是干净的）");
              await act(root, { type: "stashApplySha", sha: saved });
            },
            redo: async () => {
              saved = await git.discardAll(root);
            },
          }
        : null,
  });
}

export async function discardFiles(root: string, files: { path: string; status: string }[]) {
  if (files.length === 0) return false;
  const ok = await confirmDialog({
    title: "丢弃改动",
    message: files.length === 1 ? `丢弃 ${files[0].path} 的未暂存改动？此操作无法撤销。` : `丢弃 ${files.length} 个文件的未暂存改动？此操作无法撤销。`,
    okText: "丢弃",
    danger: true,
  });
  if (!ok) return false;
  const untracked = files.filter((f) => f.status === "?").map((f) => f.path);
  const tracked = files.filter((f) => f.status !== "?").map((f) => f.path);
  return run(root, "丢弃改动", () => git.discard(root, tracked, untracked), { refresh: "status" });
}

export async function stageFiles(root: string, paths: string[]) {
  return run(root, "暂存", () => git.stage(root, paths), { refresh: "status" });
}
export async function unstageFiles(root: string, paths: string[]) {
  return run(root, "取消暂存", () => git.unstage(root, paths), { refresh: "status" });
}

/** Apply a hand-built patch (hunk/line staging). */
export async function applyPatch(root: string, patch: string, cached: boolean, reverse: boolean, label: string) {
  return run(root, label, () => git.applyPatch(root, patch, cached, reverse), { refresh: "status" });
}

// ---------------------------------------------------------------- in-progress operations
export async function abortOp(root: string) {
  const op = st(root)?.operation;
  if (!op) return false;
  const name = opLabel(op);
  const ok =
    op === "bisect"
      ? await confirmDialog({ title: "结束 bisect", message: "结束 bisect（git bisect reset）并回到开始 bisect 前检出的分支？", okText: "结束 bisect" })
      : await confirmDialog({ title: `中止 ${name}`, message: `中止当前的 ${name} 并恢复到开始前的状态？`, okText: "中止", danger: true });
  if (!ok) return false;
  return run(root, op === "bisect" ? "结束 bisect" : `中止 ${name}`, () => act(root, { type: "abort", op }), {
    success: op === "bisect" ? "已结束 bisect" : `已中止 ${name}`,
  });
}
export async function continueOp(root: string) {
  const op = st(root)?.operation;
  if (!op || !opCanContinue(op)) return false;
  return run(root, `继续 ${opLabel(op)}`, () => act(root, { type: "continue", op }), { success: `${opLabel(op)} 已继续` });
}
export async function skipOp(root: string) {
  const op = st(root)?.operation;
  if (!op || !opCanSkip(op)) return false;
  return run(root, `跳过`, () => act(root, { type: "skip", op }));
}
export async function resolveWith(root: string, path: string, side: "ours" | "theirs") {
  return run(root, "解决冲突", () => act(root, { type: "resolveWith", path, side }), {
    success: `已使用 ${side === "ours" ? "我们的" : "他们的"} 版本：${path}`,
    refresh: "status",
  });
}

// ---------------------------------------------------------------- tabs
/** Close a tab; asks first while one of its ops is running or queued (it would finish unseen). */
export async function closeTab(root: string) {
  const d = repos().repos[root];
  if (!d) return;
  if (isBusy(root)) {
    const ok = await confirmDialog({
      title: "关闭标签页",
      message: `${d.info.name || basename(root)} 有操作正在进行（${d.busy ?? "排队中"}）。\n关闭标签页不会中止它，但将看不到结果。仍要关闭吗？`,
      okText: "关闭",
      danger: true,
    });
    if (!ok || !repos().repos[root]) return;
  }
  // nobody will see the result of a background fetch any more
  if (bgFetches.has(root)) void git.cancelNetwork(root).catch(() => 0);
  repos().closeTab(root);
}

// ---------------------------------------------------------------- misc
/** Install the `gd` command-line launcher (Welcome page and Settings). */
export async function installCli() {
  try {
    const msg = await git.installCli();
    toast.ok(msg || "已安装 gd 命令行");
  } catch (e) {
    toast.error(`安装 gd 命令行失败\n${errMsg(e)}`);
  }
}

export async function copy(text: string, what = "") {
  try {
    await navigator.clipboard.writeText(text);
    toast.ok(`已复制${what ? " " + what : ""}`);
  } catch (e) {
    toast.error(errMsg(e));
  }
}
