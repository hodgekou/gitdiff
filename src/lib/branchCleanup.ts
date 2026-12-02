// Branch cleanup (sidebar → 清理分支): which branches of a `cleanup_scan` to offer for deletion,
// and which to keep no matter what. Pure, so the rules are unit-tested.
import type { CleanupBranch, CleanupScan } from "../api/git";

/** Never offered for deletion, locally or on any remote (besides the detected base branch). */
export const PROTECTED_NAMES: readonly string[] = ["master", "main", "develop"];
/** "Not updated for 3 months": last commit before this many calendar months ago. */
export const STALE_MONTHS = 3;

export type SkipReason = "base" | "protected" | "head" | "worktree" | "headUpstream";

export interface CleanupRow {
  branch: CleanupBranch;
  merged: boolean;
  stale: boolean;
  /** why it is kept although it matches a rule; null = offered for deletion */
  skip: SkipReason | null;
}

export interface CleanupContext {
  /** checked-out branch of this worktree */
  headBranch: string | null;
  /** its full upstream ref ("refs/remotes/origin/feat/x") */
  headUpstream: string | null;
  /** branches checked out in any worktree */
  worktreeBranches: readonly string[];
  now: Date;
}

export interface CleanupRules {
  merged: boolean;
  stale: boolean;
}

/** Unix seconds of "STALE_MONTHS calendar months before `now`". */
export function staleCutoff(now: Date, months = STALE_MONTHS): number {
  const d = new Date(now.getTime());
  const lastDay = new Date(d.getFullYear(), d.getMonth() - months + 1, 0).getDate();
  d.setMonth(d.getMonth() - months, Math.min(d.getDate(), lastDay));
  return Math.floor(d.getTime() / 1000);
}

/** Branch name without the `<remote>/` prefix. */
export function shortName(b: CleanupBranch): string {
  return b.kind === "remote" && b.remote && b.name.startsWith(b.remote + "/") ? b.name.slice(b.remote.length + 1) : b.name;
}

function skipReason(b: CleanupBranch, base: string | null, ctx: CleanupContext): SkipReason | null {
  const n = shortName(b);
  if (base && n === base) return "base";
  if (PROTECTED_NAMES.includes(n)) return "protected";
  if (b.kind === "local") {
    if (n === ctx.headBranch) return "head";
    if (ctx.worktreeBranches.includes(n)) return "worktree";
  } else if (ctx.headUpstream && b.full === ctx.headUpstream) {
    return "headUpstream";
  }
  return null;
}

/** Branches matching the enabled rules, split by kind: deletable ones first (oldest first), then kept ones. */
export function classify(scan: CleanupScan, ctx: CleanupContext, rules: CleanupRules): { local: CleanupRow[]; remote: CleanupRow[] } {
  const cutoff = staleCutoff(ctx.now);
  const rows: CleanupRow[] = [];
  for (const b of scan.branches) {
    const merged = !!scan.base && b.merged;
    const stale = b.time > 0 && b.time < cutoff;
    if (!((rules.merged && merged) || (rules.stale && stale))) continue;
    rows.push({ branch: b, merged, stale, skip: skipReason(b, scan.base, ctx) });
  }
  rows.sort((a, b) => Number(a.skip !== null) - Number(b.skip !== null) || a.branch.time - b.branch.time || a.branch.name.localeCompare(b.branch.name));
  return { local: rows.filter((r) => r.branch.kind === "local"), remote: rows.filter((r) => r.branch.kind === "remote") };
}

/** Whole months between `time` and `now` (at least 0). */
export function monthsSince(time: number, now: Date): number {
  const d = new Date(time * 1000);
  let months = (now.getFullYear() - d.getFullYear()) * 12 + (now.getMonth() - d.getMonth());
  if (now.getDate() < d.getDate()) months--;
  return Math.max(0, months);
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
 *  (other remotes are usually shared: their branches are listed but must be ticked by hand). */
export function defaultSelection(rows: readonly CleanupRow[], own: string | null, overrides?: ReadonlyMap<string, boolean>): Set<string> {
  return new Set(
    rows.filter(({ branch, skip }) => {
      const selected = overrides?.get(branch.full) ?? (branch.kind === "local" || (own !== null && branch.remote === own));
      return skip === null && selected;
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
