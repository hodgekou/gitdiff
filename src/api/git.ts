// Typed wrappers around the Rust commands in src-tauri/src/commands.rs.
import { invoke, Channel } from "@tauri-apps/api/core";

export interface RepoInfo {
  root: string;
  name: string;
  gitDir: string;
  /** shared git dir: equals `gitDir` for a normal repo, the main repo's `.git` for a linked worktree */
  commonDir?: string;
  /** root of the main worktree, when it can be determined */
  mainRoot?: string | null;
}

/** One entry of `git worktree list` (RepoState.worktrees). */
export interface WorktreeInfo {
  path: string;
  head: string | null;
  /** short branch name, null when detached / bare */
  branch: string | null;
  detached: boolean;
  bare: boolean;
  locked: boolean;
  lockReason: string | null;
  /** the directory is gone but git still has it registered */
  prunable: boolean;
  prunableReason: string | null;
  isMain: boolean;
  /** the repo the state was read for */
  isCurrent: boolean;
}

export type RefKind = "local" | "remote" | "tag";
export interface RefInfo {
  kind: RefKind;
  name: string; // "feat/x" | "origin/feat/x" | "v1.0"
  full: string; // "refs/heads/feat/x"
  sha: string; // peeled commit sha
  remote: string | null;
  upstream: string | null; // "origin/feat/x"
  upstreamRef?: string | null;
  upstreamRemote?: string | null;
  upstreamRemoteRef?: string | null;
  tagCreatedAt?: number;
  ahead: number;
  behind: number;
  gone: boolean;
  isHead: boolean;
}
export interface StashInfo { index: number; sha: string; parents: string[]; time: number; message: string }
export interface HeadInfo { branch: string | null; sha: string | null; detached: boolean }
/** In-progress operation. "am" = `git am` (rebase-apply/applying); "bisect" can only be aborted (bisect reset). */
export type Operation = "merge" | "rebase" | "cherry-pick" | "revert" | "am" | "bisect";
export interface RepoState {
  head: HeadInfo;
  refs: RefInfo[];
  stashes: StashInfo[];
  remotes: string[];
  operation: Operation | null;
  submodules: string[];
  /** every worktree of the repository, main first; empty when it has no linked worktrees */
  worktrees?: WorktreeInfo[];
  userName: string | null;
  userEmail: string | null;
}
export interface Commit {
  sha: string;
  parents: string[];
  author: string;
  email: string;
  time: number; // unix seconds
  committer: string;
  committerEmail: string;
  commitTime: number;
  subject: string;
}
/** status: A M D R C T U ? (? = untracked) */
export interface FileChange {
  path: string;
  oldPath: string | null;
  status: string;
  /** porcelain v2 submodule field ("S.M.", "SC..", …) when the path is a submodule, else null/absent */
  submodule?: string | null;
}
export interface CommitDetail {
  sha: string;
  parents: string[];
  author: string;
  email: string;
  time: number;
  committer: string;
  committerEmail: string;
  commitTime: number;
  message: string;
  files: FileChange[];
  untracked: FileChange[]; // stash only
}
export interface Conflict { path: string; xy: string }
export interface WorkStatus { staged: FileChange[]; unstaged: FileChange[]; conflicted: Conflict[] }

export interface DiffRequest {
  kind: "unstaged" | "staged" | "untracked" | "commit";
  path: string;
  oldPath?: string | null;
  sha?: string;
  /** commit kind: parent sha; null = root commit; "EMPTY" = diff against empty tree */
  parent?: string | null;
  context: number;
  ignoreWhitespace: boolean;
  /** Soft size limit in bytes (default: backend hard cap). Output above it is not read further
   *  and the result comes back `tooLarge` — the UI offers "show anyway" with a larger limit. */
  maxBytes?: number;
}
/** `lossy`: the diff is not valid UTF-8 (shown with U+FFFD) – hunk/line patches built from it would
 *  corrupt the file, so only whole-file stage / unstage / discard may be offered. */
export interface DiffResult { text: string; binary: boolean; tooLarge: boolean; lossy: boolean }
export interface BlameCommit { author: string; email: string; time: number; summary: string }
export interface BlameResult { commits: Record<string, BlameCommit>; lines: { sha: string; text: string }[] }
export interface HistoryEntry {
  sha: string; parents: string[]; author: string; email: string; time: number; subject: string;
  path: string; oldPath: string | null; status: string;
}

/** Expected HEAD position: commit + branch (null = detached). */
export interface HeadGuard {
  head: string;
  branch: string | null;
}

export interface CommitResult {
  /** HEAD before the commit (null on the first commit) */
  before: string | null;
  after: string;
  branch: string | null;
}

/** URLs of a remote as written in the repo config */
export interface RemoteUrls {
  url: string;
  /** separate push URL, when one is configured */
  pushUrl: string | null;
  /** false: several values, or defined outside the repo's own config file; can't be changed here */
  urlEditable: boolean;
  pushUrlEditable: boolean;
}

/** Error prefix of a background fetch the backend skipped for safety. */
export const FETCH_SKIPPED = "AUTO_FETCH_SKIPPED:";

export interface SystemInfo {
  os: "macos" | "windows" | "linux";
  /** e.g. "2.45.1"; null when git could not be run */
  gitVersion: string | null;
  /** absolute path of the git executable the backend uses */
  gitPath: string | null;
  /** Windows build number (for xterm's `windowsPty`), else null */
  windowsBuild: number | null;
}

export type PtyEvent = { type: "data"; data: string } | { type: "exit"; code: number | null };

// Return values of `action` (a string): createBranch → full sha of the new branch tip;
// deleteBranch → full sha the deleted branch pointed at; everything else → git's output.
export type Action =
  /** `guard`: only if HEAD is still there (undo / redo) */
  | { type: "checkout"; target: string; guard?: HeadGuard | null }
  | { type: "checkoutRemote"; remoteRef: string; localName: string }
  | { type: "createBranch"; name: string; start: string; checkout: boolean }
  /** `expect`: only delete if the branch still points at this sha (undo of create / redo of delete) */
  | { type: "deleteBranch"; name: string; force: boolean; expect?: string | null }
  | { type: "deleteRemoteBranch"; remote: string; name: string }
  | { type: "renameBranch"; old: string; new: string }
  | { type: "setUpstream"; branch: string; upstream: string }
  /** target / onto: pass the full ref (refs/heads/x) to avoid tag/branch ambiguity. `guard`: HEAD check. */
  | { type: "merge"; target: string; mode: "default" | "no-ff" | "ff-only" | "squash"; guard?: HeadGuard | null }
  | { type: "rebase"; onto: string; guard?: HeadGuard | null }
  | { type: "cherryPick"; sha: string }
  | { type: "revert"; sha: string; mainline: number | null }
  /** `keep`: like hard, but refuses to overwrite local changes. `guard`: only if HEAD is still there. */
  | { type: "reset"; target: string; mode: "soft" | "mixed" | "hard" | "keep"; guard?: HeadGuard | null; saveIndex?: boolean; expectIndex?: string; restoreIndex?: string }
  | { type: "createTag"; name: string; target: string; message: string | null }
  | { type: "deleteTag"; name: string }
  | { type: "pushTag"; remote: string; name: string }
  | { type: "deleteRemoteTag"; remote: string; name: string }
  | { type: "stashPush"; message: string | null; includeUntracked: boolean }
  // index + sha: the backend refuses if stash@{index} is no longer that sha (list changed)
  | { type: "stashPop"; index: number; sha: string }
  | { type: "stashApply"; index: number; sha: string }
  | { type: "stashDrop"; index: number; sha: string }
  | { type: "stashApplySha"; sha: string }
  | { type: "stashStore"; sha: string; message: string }
  /** pushUrl: a separate push URL; null / omitted = push to url */
  | { type: "addRemote"; name: string; url: string; pushUrl?: string | null }
  /** url / pushUrl: omit = leave as is; pushUrl "" removes the separate push URL */
  | { type: "editRemote"; name: string; newName: string; url?: string | null; pushUrl?: string | null }
  | { type: "removeRemote"; name: string }
  /** all: every cleanable remote; else only the user's own */
  | { type: "fetchForCleanup"; all?: boolean; base?: string | null }
  /** `background`: automatic fetch; the backend skips repos whose own config runs programs. */
  | { type: "fetch"; remote: string | null; prune: boolean; background?: boolean }
  | { type: "pull"; mode: "default" | "ff-only" | "merge" | "rebase" }
  /** `lease` (with force): the remote branch sha the user reviewed; null = branch must not exist. */
  | { type: "push"; remote: string; localBranch: string; remoteBranch: string; setUpstream: boolean; force: boolean; lease?: string | null }
  | { type: "abort"; op: Operation }
  | { type: "continue"; op: Operation }
  | { type: "skip"; op: Operation }
  | { type: "resolveWith"; path: string; side: "ours" | "theirs" }
  /** newBranch set: create it at `start`; else `start` is an existing local branch, or any rev with `detach`. Returns the new path. */
  | { type: "worktreeAdd"; path: string; newBranch: string | null; start: string; detach: boolean; replaceMissing?: boolean }
  /** `expect` (bulk cleanup): removed only while it still is as seen; `missing`: only its record is cleared */
  | { type: "worktreeRemove"; path: string; force: boolean; expect?: WorktreeExpect | null }
  | { type: "worktreeLock"; path: string; reason: string | null }
  | { type: "worktreeUnlock"; path: string }
  | { type: "worktreePrune" };

/** How the base branch contains a branch: its history ("ancestor"), or only its changes after a
 *  squash / rebase merge ("content"; a remote branch's in that remote's base). */
export type MergeKind = "ancestor" | "content";
export interface CleanupBranch {
  kind: "local" | "remote";
  /** "feat/x" | "origin/feat/x" */
  name: string;
  full: string;
  /** a local branch's upstream (full ref) */
  upstream: string | null;
  /** a local branch whose upstream no longer exists (`[gone]`: the remote branch was deleted) */
  gone: boolean;
  remote: string | null;
  sha: string;
  /** committer date of the tip, unix seconds */
  time: number;
  /** null: not merged */
  merged: MergeKind | null;
}
/** The local master / main, or one remote's default branch. */
export interface BaseCandidate {
  /** "refs/heads/master" | "refs/remotes/upstream/master" */
  full: string;
  /** branch name without the remote ("master") */
  name: string;
  /** null: the local branch */
  remote: string | null;
  sha: string;
}
export interface CleanupScan {
  /** branch name of the base the branches were compared with; null when there is no candidate */
  base: string | null;
  baseRef: BaseCandidate | null;
  /** local ones first, then one per remote */
  baseCandidates: BaseCandidate[];
  /** full ref picked when none is asked for (gh's remote order, then the local master / main) */
  autoBase: string | null;
  /** remote → its default branch (refs/remotes/<r>/HEAD) */
  remoteDefaults: Record<string, string>;
  branches: CleanupBranch[];
  headUpstream: string | null;
  /** all configured remotes, including those excluded from cleanup */
  remotes: string[];
  /** where `git push` goes from the current branch (pushRemote / pushDefault / its remote), else remote.pushDefault */
  pushRemote: string | null;
  /** the branches of every cleanable remote are listed; else only `contentRemotes`' */
  allRemotes: boolean;
  /** the user's own remotes: the push remote and those whose SSH login owns the repository */
  contentRemotes: string[];
  /** the content check didn't finish for every branch: some may show as unmerged */
  contentIncomplete: boolean;
}
/** What bulk cleanup saw of a worktree it removes. */
export interface WorktreeExpect {
  head: string | null;
  branch: string | null;
  missing: boolean;
  /** full ref that must still contain HEAD (a detached worktree listed as merged into the base) */
  within?: string | null;
}
/** `cleanup_worktrees`: a worktree and whether it can be removed without losing anything. */
export interface WorktreeCheck {
  path: string;
  head: string | null;
  branch: string | null;
  bare: boolean;
  locked: boolean;
  lockReason: string | null;
  prunable: boolean;
  isMain: boolean;
  isCurrent: boolean;
  /** committer date of HEAD, unix seconds (0 unknown) */
  time: number;
  /** HEAD is in the base */
  merged: boolean;
  /** "unchecked": main, current, bare, locked or missing: never checked */
  /** "hidden": files `git status` doesn't look at (assume-unchanged, or skip-worktree and on disk) */
  state: "clean" | "dirty" | "op" | "submodule" | "hidden" | "unknown" | "unchecked";
  /** entries `git status` lists ("dirty"); 0 = too many to count */
  changes: number;
  op: Operation | null;
}
/** `delete_remote_branches`: one per requested branch, in order. */
export interface RemoteDeleteResult { name: string; ok: boolean; message: string | null }

export const git = {
  resolveRepo: (path: string) => invoke<RepoInfo>("resolve_repo", { path }),
  initRepo: (path: string) => invoke<void>("init_repo", { path }),
  /** `onProgress`: git's progress lines ("Receiving objects:  45% (…)", see lib/cloneProgress), throttled. */
  cloneRepo: (url: string, parent: string, name: string, sshAlias?: string | null, onProgress?: (line: string) => void) => {
    const ch = new Channel<string>();
    if (onProgress) ch.onmessage = onProgress;
    return invoke<string>("clone_repo", { url, parent, name, sshAlias: sshAlias ?? null, onProgress: ch });
  },
  repoState: (repo: string) => invoke<RepoState>("repo_state", { repo }),
  remoteUrls: (repo: string, name: string) => invoke<RemoteUrls>("remote_urls", { repo, name }),
  /** includeRemotes false: local branches only. allRemotes false: of the remotes, only the user's own. */
  /** `base`: full ref of the base asked for; null = automatic */
  cleanupScan: (repo: string, includeRemotes: boolean, allRemotes: boolean, base: string | null) =>
    invoke<CleanupScan>("cleanup_scan", { repo, includeRemotes, allRemotes, base }),
  /** `base`: sha of the base, to tell which HEADs it contains */
  cleanupWorktrees: (repo: string, base: string | null) => invoke<WorktreeCheck[]>("cleanup_worktrees", { repo, base }),
  /** `branches[].name` without the `<remote>/` prefix; `sha`: only delete while the branch still points there */
  /** `content` branches are deleted only while the base (`base.remote`'s `base.name`) is still at `base.sha`. */
  deleteRemoteBranches: (repo: string, remote: string, branches: { name: string; sha: string; content: boolean }[], base: { remote: string | null; name: string; sha: string } | null) =>
    invoke<RemoteDeleteResult[]>("delete_remote_branches", { repo, remote, branches, base }),
  log: (repo: string, tips: string[], limit: number) => invoke<Commit[]>("log", { repo, tips, limit }),
  commitDetail: (repo: string, sha: string) => invoke<CommitDetail>("commit_detail", { repo, sha }),
  status: (repo: string) => invoke<WorkStatus>("status", { repo }),
  diff: (repo: string, req: DiffRequest) => invoke<DiffResult>("diff", { repo, req }),
  /** rev: null = working tree, ":" = index, otherwise a commit */
  fileContent: (repo: string, rev: string | null, path: string) => invoke<string>("file_content", { repo, rev, path }),
  blame: (repo: string, rev: string | null, path: string) => invoke<BlameResult>("blame", { repo, rev, path }),
  fileHistory: (repo: string, path: string, limit = 500, rev?: string | null) =>
    invoke<HistoryEntry[]>("file_history", { repo, path, limit, rev: rev ?? null }),
  headMessage: (repo: string) => invoke<string>("head_message", { repo }),
  stage: (repo: string, paths: string[]) => invoke<void>("stage", { repo, paths }),
  unstage: (repo: string, paths: string[]) => invoke<void>("unstage", { repo, paths }),
  discard: (repo: string, tracked: string[], untracked: string[], renames: { path: string; oldPath: string }[] = []) =>
    invoke<void>("discard", { repo, tracked, untracked, renames }),
  /** returns the sha of a stash commit holding the discarded changes (for undo) */
  discardAll: (repo: string) => invoke<string | null>("discard_all", { repo }),
  applyPatch: (repo: string, patch: string, cached: boolean, reverse: boolean) =>
    invoke<void>("apply_patch", { repo, patch, cached, reverse }),
  commit: (repo: string, message: string, amend: boolean) => invoke<CommitResult>("commit", { repo, message, amend }),
  ignorePath: (repo: string, pattern: string) => invoke<void>("ignore_path", { repo, pattern }),
  action: (repo: string, action: Action) => invoke<string>("action", { repo, action }),
  openFile: (repo: string, path: string) => invoke<void>("open_file", { repo, path }),
  revealFile: (repo: string, path: string) => invoke<void>("reveal_file", { repo, path }),
  initialPath: () => invoke<string | null>("initial_path"),
  watchRepo: (repo: string, gitDir: string) => invoke<void>("watch_repo", { repo, gitDir }),
  /** Reasons this repo's own config / hooks would run programs (empty = nothing to trust). Must be
   *  checked before any other git command runs on a newly opened repo. */
  trustCheck: (repo: string) => invoke<string[]>("trust_check", { repo }),
  /** Kill running network git processes (fetch / pull / push / clone …) of a repo; returns how many. */
  cancelNetwork: (repo: string) => invoke<number>("cancel_network", { repo }),
  systemInfo: () => invoke<SystemInfo>("system_info"),
  /** Install the `gd` command-line launcher; returns a human-readable result (where it went). */
  installCli: () => invoke<string>("install_cli"),
  unwatchRepo: (repo: string) => invoke<void>("unwatch_repo", { repo }),
};

export const pty = {
  spawn: (cwd: string, cols: number, rows: number, shell: string | null, onEvent: (e: PtyEvent) => void) => {
    const ch = new Channel<PtyEvent>();
    ch.onmessage = onEvent;
    return invoke<number>("pty_spawn", { cwd, cols, rows, shell, onData: ch });
  },
  /** Kill every session (call on page load: a webview reload loses the ids of running shells). */
  killAll: () => invoke<void>("pty_kill_all"),
  write: (id: number, data: string) => invoke<void>("pty_write", { id, data }),
  resize: (id: number, cols: number, rows: number) => invoke<void>("pty_resize", { id, cols, rows }),
  kill: (id: number) => invoke<void>("pty_kill", { id }),
};

export function errMsg(e: unknown): string {
  if (typeof e === "string") return e;
  if (e instanceof Error) return e.message;
  try { return JSON.stringify(e); } catch { return String(e); }
}
