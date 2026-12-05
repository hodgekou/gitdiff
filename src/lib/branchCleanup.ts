// Branch and worktree cleanup (sidebar → 清理分支和 worktree): which branches of a `cleanup_scan`
// and which worktrees of `cleanup_worktrees` to offer, and which to keep no matter what. Pure, so
// the rules are unit-tested.
import type { CleanupBranch, CleanupScan, MergeKind, WorktreeCheck } from "../api/git";

/** Never offered for deletion, locally or on any remote, whatever the user skips or unskips (nor
 *  are the base and each remote's default branch). The backend refuses them on remotes too
 *  (`PROTECTED` in src-tauri/src/cleanup.rs). */
export const PROTECTED_NAMES: readonly string[] = ["master", "main"];
/** Skipped in a repository until the user unskips them there. */
export const DEFAULT_SKIPS: readonly string[] = ["develop"];
/** "Not updated for …": the choices, shortest first, and the default. */
export const STALE_PERIODS = ["3d", "1w", "1m", "3m"] as const;
export type StalePeriod = (typeof STALE_PERIODS)[number];
export const DEFAULT_STALE_PERIOD: StalePeriod = "3m";

export type SkipReason = "base" | "protected" | "head" | "user" | "worktree" | "headUpstream";

export interface CleanupRow {
  branch: CleanupBranch;
  /** the linked worktree the branch is checked out in, removed before the branch is deleted */
  worktree: string | null;
  /** a local branch's copy on the user's own remote, deletable along with it (see `remoteCopy`) */
  remoteCopy: CleanupBranch | null;
  /** how it counts as merged under the current rules; null = not merged */
  merged: MergeKind | null;
  stale: boolean;
  /** a local branch whose upstream was deleted on the remote */
  gone: boolean;
  /** why it is kept although it matches a rule; null = offered for deletion */
  skip: SkipReason | null;
  /** skip "worktree": the worktree that has it checked out and why that can't be removed; null
   *  when worktrees aren't removed at all (`rules.worktrees` off) */
  blocker: WorktreeCheck | null;
}

export interface CleanupContext {
  /** checked-out branch of this worktree */
  headBranch: string | null;
  /** its full upstream ref ("refs/remotes/origin/feat/x") */
  headUpstream: string | null;
  /** worktrees with a branch checked out (any, including the main one and this one) */
  worktrees: readonly CleanupWorktree[];
  /** branch names the user skips in this repository, local and remote alike (`shortName`) */
  skips: ReadonlySet<string>;
  now: Date;
}

export interface CleanupWorktree {
  branch: string;
  path: string;
  head: string | null;
  /** a linked worktree other than this one, not locked, with nothing to lose (or only a record
   *  left): bulk cleanup may remove it */
  removable: boolean;
  /** what `cleanup_worktrees` found */
  check?: WorktreeCheck;
}

/** Worktrees with a branch checked out, from `cleanup_worktrees`. */
export function worktreeContext(checks: readonly WorktreeCheck[]): CleanupWorktree[] {
  return checks.flatMap((c) =>
    c.branch ? [{ branch: c.branch, path: c.path, head: c.head, removable: removableCheck(c), check: c }] : [],
  );
}

/** Nothing is lost by removing it: a clean linked worktree, or the record of a missing one. */
export function removableCheck(c: WorktreeCheck): boolean {
  return !c.isMain && !c.isCurrent && !c.bare && !c.locked && (c.prunable || c.state === "clean");
}

/** master / main, and a remote branch that is its remote's default branch. */
export function isProtected(b: CleanupBranch, remoteDefaults: Readonly<Record<string, string>>): boolean {
  const n = shortName(b);
  return PROTECTED_NAMES.includes(n) || (b.kind === "remote" && !!b.remote && remoteDefaults[b.remote] === n);
}

export interface CleanupRules {
  /** merged into the base: its history, or its changes after a squash / rebase merge */
  merged: boolean;
  stale: boolean;
  /** local branches whose upstream was deleted on the remote (`[gone]`), usually after their PR was merged */
  gone: boolean;
  /** how long without commits counts as stale */
  period: StalePeriod;
  /** also offer branches checked out in a removable worktree (the worktree is removed first) */
  worktrees: boolean;
}

/** Unix seconds of `period` before `now`: calendar months (clamped to the month's last day) or days. */
export function staleCutoff(now: Date, period: StalePeriod = DEFAULT_STALE_PERIOD): number {
  const d = new Date(now.getTime());
  if (period === "1m" || period === "3m") {
    const months = period === "1m" ? 1 : 3;
    const lastDay = new Date(d.getFullYear(), d.getMonth() - months + 1, 0).getDate();
    d.setMonth(d.getMonth() - months, Math.min(d.getDate(), lastDay));
  } else {
    d.setDate(d.getDate() - (period === "1w" ? 7 : 3));
  }
  return Math.floor(d.getTime() / 1000);
}

export function shortName(b: CleanupBranch): string {
  return b.kind === "remote" && b.remote && b.name.startsWith(b.remote + "/") ? b.name.slice(b.remote.length + 1) : b.name;
}

/** The worktree to remove so that local branch `b` can be deleted: removable, and still on the
 *  scanned commit. Null when it isn't checked out in exactly one worktree or can't be removed. */
function worktreeOf(b: CleanupBranch, ctx: CleanupContext): CleanupWorktree | null {
  const list = ctx.worktrees.filter((w) => w.branch === b.name);
  if (list.length !== 1) return null;
  const w = list[0];
  return w.removable && w.head === b.sha ? w : null;
}

function skipReason(b: CleanupBranch, scan: Pick<CleanupScan, "base" | "remoteDefaults">, ctx: CleanupContext, rules: Pick<CleanupRules, "worktrees">): SkipReason | null {
  const n = shortName(b);
  if (scan.base && n === scan.base) return "base";
  if (isProtected(b, scan.remoteDefaults)) return "protected";
  if (b.kind === "local" && n === ctx.headBranch) return "head";
  if (b.kind === "remote" && ctx.headUpstream && b.full === ctx.headUpstream) return "headUpstream";
  if (ctx.skips.has(n)) return "user";
  if (b.kind === "local" && ctx.worktrees.some((w) => w.branch === n) && !(rules.worktrees && worktreeOf(b, ctx))) return "worktree";
  return null;
}

/** Branches matching the enabled rules, split by kind: deletable ones first (oldest first), then kept ones. */
export function classify(scan: CleanupScan, ctx: CleanupContext, rules: CleanupRules): { local: CleanupRow[]; remote: CleanupRow[] } {
  const cutoff = staleCutoff(ctx.now, rules.period);
  const rows: CleanupRow[] = [];
  for (const b of scan.branches) {
    const merged = scan.base ? b.merged : null;
    const stale = b.time > 0 && b.time < cutoff;
    const gone = b.kind === "local" && b.gone;
    if (!((rules.merged && merged) || (rules.stale && stale) || (rules.gone && gone))) continue;
    const skip = skipReason(b, scan, ctx, rules);
    const worktree = skip === null && b.kind === "local" ? (worktreeOf(b, ctx)?.path ?? null) : null;
    const blocker = skip === "worktree" && rules.worktrees ? (ctx.worktrees.find((w) => w.branch === b.name)?.check ?? null) : null;
    const row: CleanupRow = { branch: b, worktree, remoteCopy: null, merged, stale, gone, skip, blocker };
    // A copy offered only because the changes are in a local base can't be vouched for on the
    // remote: the backend refuses it, so it isn't offered.
    if (skip === null && (scan.baseRef?.remote || !contentOnly(row, rules))) row.remoteCopy = remoteCopy(b, scan, ctx, rules);
    rows.push(row);
  }
  rows.sort((a, b) => Number(a.skip !== null) - Number(b.skip !== null) || a.branch.time - b.branch.time || a.branch.name.localeCompare(b.branch.name));
  return { local: rows.filter((r) => r.branch.kind === "local"), remote: rows.filter((r) => r.branch.kind === "remote") };
}

/** The remote branch that local `b` was pushed to: its upstream, on one of the user's own remotes,
 *  with the same name, at the same commit, and not protected. Null otherwise (e.g. a branch that
 *  tracks `upstream/testing`, or whose remote copy has other commits). */
export function remoteCopy(b: CleanupBranch, scan: CleanupScan, ctx: CleanupContext, rules: Pick<CleanupRules, "worktrees">): CleanupBranch | null {
  if (b.kind !== "local" || !b.upstream) return null;
  const r = scan.branches.find((x) => x.kind === "remote" && x.full === b.upstream);
  if (!r?.remote || !scan.contentRemotes.includes(r.remote)) return null;
  if (shortName(r) !== b.name || r.sha !== b.sha) return null;
  return skipReason(r, scan, ctx, rules) === null ? r : null;
}

/** Offered only because its changes are in the base: such a remote branch is deleted only while
 *  that remote's base is where the scan saw it. */
export function contentOnly(row: CleanupRow, rules: CleanupRules): boolean {
  return row.merged === "content" && !(rules.stale && row.stale) && !(rules.gone && row.gone);
}

export function monthsSince(time: number, now: Date): number {
  const d = new Date(time * 1000);
  let months = (now.getFullYear() - d.getFullYear()) * 12 + (now.getMonth() - d.getMonth());
  if (now.getDate() < d.getDate()) months--;
  return Math.max(0, months);
}

/** How long ago `time` was, in the largest whole unit: months, else weeks, else days (at least 0). */
export function ageSince(time: number, now: Date): { unit: "month" | "week" | "day"; n: number } {
  const months = monthsSince(time, now);
  if (months > 0) return { unit: "month", n: months };
  const days = Math.max(0, Math.floor((now.getTime() / 1000 - time) / 86400));
  return days >= 7 ? { unit: "week", n: Math.floor(days / 7) } : { unit: "day", n: days };
}

/** The remote the user pushes to: git's push remote of the current branch (`pushRemote` from the
 *  scan), else `origin`, else the only remote. Null when none of these identifies one. A push remote
 *  that can't be cleaned up never falls back to another remote. */
export function ownRemote(remotes: readonly string[], pushRemote: string | null): string | null {
  if (pushRemote) return remotes.includes(pushRemote) ? pushRemote : null;
  if (remotes.includes("origin")) return "origin";
  return remotes.length === 1 ? remotes[0] : null;
}

/** Initially selected: every deletable local branch, and the deletable branches of `own` only
 *  (other remotes are usually shared, so their branches must be ticked by hand). Unmerged ones only
 *  when `period` is the default, or the gone rule is on and their upstream was deleted: a shorter
 *  period also lists branches still being worked on. */
export function defaultSelection(
  rows: readonly CleanupRow[],
  own: string | null,
  overrides?: ReadonlyMap<string, boolean>,
  rules: Pick<CleanupRules, "period" | "gone"> = { period: DEFAULT_STALE_PERIOD, gone: false },
): Set<string> {
  return new Set(
    rows.filter(({ branch, skip, merged, gone }) => {
      // `gone` only counts while its rule is on: with the rule off, the branch is listed for being stale
      const unmergedOk = (rules.gone && gone) || rules.period === DEFAULT_STALE_PERIOD;
      const byDefault = (branch.kind === "local" || (own !== null && branch.remote === own)) && (merged !== null || unmergedOk);
      return skip === null && (overrides?.get(branch.full) ?? byDefault);
    }).map(({ branch }) => branch.full),
  );
}

/** Remote rows per remote: `own` first, then by name; rows keep their order. */
export function groupByRemote(rows: readonly CleanupRow[], own: string | null): { remote: string; rows: CleanupRow[] }[] {
  const groups = new Map<string, CleanupRow[]>();
  for (const r of rows) {
    const name = r.branch.remote ?? "";
    groups.set(name, [...(groups.get(name) ?? []), r]);
  }
  return [...groups.entries()]
    .map(([remote, list]) => ({ remote, rows: list }))
    .sort((a, b) => Number(b.remote === own) - Number(a.remote === own) || a.remote.localeCompare(b.remote));
}

/** Why a worktree is kept although it matches. */
export type WorktreeSkip = "main" | "current" | "bare" | "locked" | "op" | "dirty" | "submodule" | "hidden" | "unknown";

export interface WorktreeRow {
  check: WorktreeCheck;
  /** "branch": goes with the local branch it has checked out; "detached": no branch; "missing":
   *  its directory is gone, only the record is cleared */
  kind: "branch" | "detached" | "missing";
  /** the local branch (full ref) whose deletion needs this worktree removed first */
  link: string | null;
  merged: boolean;
  stale: boolean;
  skip: WorktreeSkip | null;
  /** selected unless the user changes it (a linked one follows its branch instead) */
  byDefault: boolean;
}

function worktreeSkip(c: WorktreeCheck): WorktreeSkip | null {
  if (c.isMain) return "main";
  if (c.isCurrent) return "current";
  if (c.bare) return "bare";
  if (c.locked) return "locked";
  if (c.prunable) return null;
  switch (c.state) {
    case "op":
    case "dirty":
    case "submodule":
    case "hidden":
    case "unknown":
      return c.state;
    default:
      return null;
  }
}

/**
 * The worktrees to show: those of the listed local branches (only with `rules.worktrees`), the
 * detached ones whose HEAD matches the merged / stale rules, and every missing one (whatever the
 * rules: it is only a record). Deletable ones first (oldest first), then kept ones.
 * A detached HEAD only stale (not in the base) and a missing directory (maybe an unmounted drive)
 * start unselected: removing the first loses commits no branch points at.
 */
/** A worktree as checked: a choice made on it no longer holds once any of this changes (a rescan
 *  can find another commit, branch or state at the same path). */
export function worktreeKey(c: WorktreeCheck): string {
  return [c.path, c.head ?? "", c.branch ?? "", c.prunable ? "missing" : ""].join("\0");
}

/** Selected with its branch until chosen on its own. A missing one never is: its folder may be on
 *  a drive that isn't mounted, so its record is cleared only when ticked by hand. */
export function followsBranch(w: WorktreeRow): boolean {
  return w.link !== null && w.kind === "branch";
}

/** No branch points at its commit and the base doesn't hold it: once the worktree (or a missing
 *  one's record, with its HEAD log) is gone, the commit can't be found again. */
export function detachedRisk(w: WorktreeRow): boolean {
  return !w.check.branch && !w.merged && (w.kind === "detached" || w.kind === "missing");
}

export function worktreeRows(
  checks: readonly WorktreeCheck[],
  local: readonly CleanupRow[],
  rules: Pick<CleanupRules, "merged" | "stale" | "period" | "worktrees">,
  now: Date,
): WorktreeRow[] {
  const cutoff = staleCutoff(now, rules.period);
  const rows: WorktreeRow[] = [];
  for (const c of checks) {
    const stale = c.time > 0 && c.time < cutoff;
    const skip = worktreeSkip(c);
    const row = c.branch ? local.find((r) => r.branch.name === c.branch) : undefined;
    const linked = row && row.skip === null && row.worktree === c.path;
    if (c.prunable) {
      if (c.branch && !rules.worktrees) continue;
      rows.push({ check: c, kind: "missing", link: linked ? row.branch.full : null, merged: c.branch ? !!row?.merged : c.merged, stale, skip, byDefault: false });
    } else if (c.branch) {
      if (!rules.worktrees || !row) continue;
      if (linked) rows.push({ check: c, kind: "branch", link: row.branch.full, merged: row.merged !== null, stale: row.stale, skip: null, byDefault: false });
      else if (row.skip === "worktree" && skip) rows.push({ check: c, kind: "branch", link: null, merged: row.merged !== null, stale: row.stale, skip, byDefault: false });
    } else if (c.head && !c.bare && ((rules.merged && c.merged) || (rules.stale && stale))) {
      rows.push({ check: c, kind: "detached", link: null, merged: c.merged, stale, skip, byDefault: c.merged && skip === null });
    }
  }
  rows.sort((a, b) => Number(a.skip !== null) - Number(b.skip !== null) || a.check.time - b.check.time || a.check.path.localeCompare(b.check.path));
  return rows;
}
