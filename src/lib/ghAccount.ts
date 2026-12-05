// Pull request repository and gh account choice for one clone (pure, unit-tested).
//
// - Targets: the clone's anchor repository (origin, else remote.pushDefault, else gh's remote order, see pr.rs) and,
//   when GitHub says it is a fork, its parent. Each target is matched to a local remote by owner/repo.
// - Account: one gh account per repository (bound by the anchor's github.com/owner/repo, so every clone of it shares
//   the choice). "Auto" tries accounts in `candidateOrder` and keeps the first that can read the pull requests.
import type { GhAccount } from "../api/gh.ts";
import type { PrContext, PrContextRemote, RepoId, RepoMeta } from "../api/pr.ts";

export const GH_HOST = "github.com";

/** parent / fork of a fork pair, or the only repository */
export type PrRole = "parent" | "fork" | "only";

export interface PrTarget extends RepoId {
  /** local remote that fetches from this repository; null = none yet */
  remote: string | null;
  role: PrRole;
}

/** The parent/fork choice remembered per repository. */
export type PrTargetPref = "parent" | "fork";

export interface AccountBinding {
  login: string;
  /** picked by hand: never switched automatically */
  manual: boolean;
}

/** gh account names GitDiff passes to the backend (GitHub logins; `_` for managed users). */
export const isGhLogin = (s: unknown): s is string => typeof s === "string" && /^[A-Za-z0-9_][A-Za-z0-9_-]{0,99}$/.test(s);

export const sameRepo = (a: RepoId, b: RepoId) =>
  a.owner.toLowerCase() === b.owner.toLowerCase() && a.repo.toLowerCase() === b.repo.toLowerCase();

/** Settings key of the account binding: the anchor repository. */
export const repoKey = (r: RepoId) => `${GH_HOST}/${r.owner}/${r.repo}`.toLowerCase();

/** Stable id of a target (list / request identity). */
export const targetKey = (t: RepoId) => `${t.owner}/${t.repo}`.toLowerCase();

export function anchorRemote(ctx: PrContext): PrContextRemote | null {
  return ctx.remotes.find((r) => r.name === ctx.anchor) ?? null;
}

/** The local remote fetching from `id`: gh's choice (legacy) first, then `upstream`, then the first. */
export function remoteFor(ctx: PrContext, id: RepoId): string | null {
  const matching = ctx.remotes.filter((r) => sameRepo(r, id));
  return (
    matching.find((r) => r.name === ctx.legacy)?.name ??
    matching.find((r) => r.name === "upstream")?.name ??
    matching[0]?.name ??
    null
  );
}

/**
 * Repositories whose pull requests can be shown. With GitHub's answer (`meta`, about the anchor): parent then fork for
 * a fork, else the anchor alone. Without it (no gh, lookup failed): the remote earlier versions used, alone.
 */
export function prTargets(ctx: PrContext, meta: RepoMeta | null): PrTarget[] {
  const anchor = anchorRemote(ctx);
  if (anchor && meta) {
    const self: RepoId = sameRepo(meta, anchor) ? { owner: meta.owner, repo: meta.repo } : { owner: anchor.owner, repo: anchor.repo };
    if (meta.fork && meta.parent && !sameRepo(meta.parent, self)) {
      return [
        { owner: meta.parent.owner, repo: meta.parent.repo, remote: remoteFor(ctx, meta.parent), role: "parent" },
        { ...self, remote: anchor.name, role: "fork" },
      ];
    }
    return [{ ...self, remote: anchor.name, role: "only" }];
  }
  const legacy = ctx.remotes.find((r) => r.name === ctx.legacy) ?? anchor;
  return legacy ? [{ owner: legacy.owner, repo: legacy.repo, remote: legacy.name, role: "only" }] : [];
}

/** The target for the remembered choice (default: parent, like GitHub Desktop). */
export function pickTarget(targets: PrTarget[], pref: PrTargetPref | undefined): PrTarget | null {
  if (!targets.length) return null;
  const want = pref === "fork" ? "fork" : "parent";
  return targets.find((t) => t.role === want) ?? targets[0];
}

/** gh couldn't check the account (offline, timeout): its token may well work, so it stays a candidate. */
export const unchecked = (a: GhAccount) => a.state !== "success" && a.errorKind === "network";

/** Accounts gh can use for github.com right now: the token works, or couldn't be checked. */
export const usableAccounts = (accounts: GhAccount[]) =>
  accounts.filter((a) => a.host === GH_HOST && (a.state === "success" || unchecked(a)));

/**
 * Order in which "auto" tries accounts: the one it settled on before; the login of the target remote's SSH alias,
 * then the other remotes' aliases (anchor first); accounts named like the target's / anchor's / other remotes'
 * owners (a fork usually belongs to you); gh's active account; the rest in gh's order. Only usable accounts.
 */
export function candidateOrder(opts: {
  accounts: GhAccount[];
  remembered: string | null;
  ctx: PrContext;
  target: PrTarget;
}): string[] {
  const usable = usableAccounts(opts.accounts);
  const byLower = new Map(usable.map((a) => [a.login.toLowerCase(), a.login]));
  const out: string[] = [];
  const add = (login: string | null | undefined) => {
    const real = login ? byLower.get(login.toLowerCase()) : undefined;
    if (real && !out.includes(real)) out.push(real);
  };
  const { ctx, target } = opts;
  const anchor = anchorRemote(ctx);
  const others = ctx.remotes.filter((r) => r.name !== target.remote && r.name !== anchor?.name);
  add(opts.remembered);
  add(ctx.remotes.find((r) => r.name === target.remote)?.sshLogin);
  add(anchor?.sshLogin);
  for (const r of others) add(r.sshLogin);
  add(target.owner);
  add(anchor?.owner);
  for (const r of ctx.remotes) add(r.owner);
  for (const a of usable) if (a.active) add(a.login);
  for (const a of usable) add(a.login);
  return out;
}

/** Local branch for checking out a pull request: `pr/N`, and `pr/<owner>-N` for the fork of a pair. */
export function prBranchName(target: PrTarget | null, n: number): string {
  return target?.role === "fork" ? `pr/${target.owner}-${n}` : `pr/${n}`;
}

/** Folder name (under the default worktree location) for a pull request worktree. */
export function prWorktreeName(target: PrTarget | null, n: number): string {
  return target?.role === "fork" ? `pr-${target.owner}-${n}` : `pr-${n}`;
}
