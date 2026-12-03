// Branch cleanup (sidebar → 清理分支): which branches of a `cleanup_scan` to offer for deletion,
// and which to keep no matter what. Pure, so the rules are unit-tested.
import type { CleanupBranch, CleanupScan, MergeKind } from "../api/git";

/** Never offered for deletion, locally or on any remote (besides the detected base branch). */
export const PROTECTED_NAMES: readonly string[] = ["master", "main", "develop"];
/** "Not updated for …": the choices, shortest first, and the default. */
export const STALE_PERIODS = ["3d", "1w", "1m", "3m"] as const;
export type StalePeriod = (typeof STALE_PERIODS)[number];
export const DEFAULT_STALE_PERIOD: StalePeriod = "3m";

export type SkipReason = "base" | "protected" | "head" | "worktree" | "headUpstream";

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
}

export interface CleanupContext {
  /** checked-out branch of this worktree */
  headBranch: string | null;
  /** its full upstream ref ("refs/remotes/origin/feat/x") */
  headUpstream: string | null;
  /** worktrees with a branch checked out (any, including the main one and this one) */
  worktrees: readonly CleanupWorktree[];
  now: Date;
}

export interface CleanupWorktree {
  branch: string;
  path: string;
  head: string | null;
  /** a linked worktree other than this one, not locked: `git worktree remove` may delete it */
  removable: boolean;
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

function skipReason(b: CleanupBranch, base: string | null, ctx: CleanupContext, rules: Pick<CleanupRules, "worktrees">): SkipReason | null {
  const n = shortName(b);
  if (base && n === base) return "base";
  if (PROTECTED_NAMES.includes(n)) return "protected";
  if (b.kind === "local") {
    if (n === ctx.headBranch) return "head";
    if (ctx.worktrees.some((w) => w.branch === n) && !(rules.worktrees && worktreeOf(b, ctx))) return "worktree";
  } else if (ctx.headUpstream && b.full === ctx.headUpstream) {
    return "headUpstream";
  }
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
    const skip = skipReason(b, scan.base, ctx, rules);
    const worktree = skip === null && b.kind === "local" ? (worktreeOf(b, ctx)?.path ?? null) : null;
    const copy = skip === null ? remoteCopy(b, scan, ctx, rules) : null;
    rows.push({ branch: b, worktree, remoteCopy: copy, merged, stale, gone, skip });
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
  return skipReason(r, scan.base, ctx, rules) === null ? r : null;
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
