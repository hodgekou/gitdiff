// GitHub accounts usable from this machine (via ~/.ssh/config) and per-repository account binding.
// Typed wrappers around src-tauri/src/accounts.rs.
//
// Contract (shared by the backend and frontend agents — change only together):
//  - Detection never reads private key contents: it parses ~/.ssh/config (+ Include) for host
//    aliases, resolves them with `ssh -G`, and asks GitHub who they are with
//    `ssh -T -o BatchMode=yes -o ConnectTimeout=5 git@<alias>` ("Hi <login>! …").
//  - A binding lives in the repository's own git config (so terminal git honours it too):
//      gitdiff.account   = <login>
//      gitdiff.sshalias  = <alias>
//      gitdiff.email     = <expected commit email>
//      user.name / user.email
//      url."git@<alias>:".insteadOf = git@github.com:          (multi-valued: also
//      url."git@<alias>:".insteadOf = https://github.com/       ssh://git@github.com/)
//    Remote URLs are left untouched. No core.sshCommand (the trust check would flag it).
//  - The backend `commit` command refuses to commit when gitdiff.email is set and user.email
//    differs (error text starts with ACCOUNT_MISMATCH).
import { invoke } from "@tauri-apps/api/core";

export type ProbeStatus = "ok" | "denied" | "hostkey" | "unreachable" | "error";

/** One github.com host alias from ~/.ssh/config (or plain "github.com"). */
export interface SshProbe {
  alias: string;
  /** effective HostName from `ssh -G` (github.com or ssh.github.com) */
  hostname: string;
  /** effective IdentityFile paths from `ssh -G` (paths only, never contents) */
  identityFiles: string[];
  /** GitHub login from "Hi <login>!", when status is "ok" */
  login: string | null;
  status: ProbeStatus;
  /** short human-readable detail for non-ok statuses */
  message: string | null;
}

/** Probes grouped by login. */
export interface GithubAccount {
  login: string;
  /** aliases that authenticate as this login; the first is the preferred one for binding */
  aliases: string[];
  identityFiles: string[];
}

export interface AccountsReport {
  accounts: GithubAccount[];
  probes: SshProbe[];
  /** where the ssh config was read from (for display) */
  sshConfig: string | null;
}

export interface RepoBinding {
  login: string;
  alias: string;
  /** current repo-local user.name / user.email */
  userName: string | null;
  userEmail: string | null;
  /** gitdiff.email */
  expectedEmail: string | null;
  /** false when user.email ≠ expectedEmail or the insteadOf rules are missing */
  ok: boolean;
  problems: string[];
}

export interface BindRequest {
  login: string;
  alias: string;
  name: string;
  email: string;
}

/** What applying the default account did to one repository. Only `applied` changed anything:
 *  applied — bound to it (identity and transport); bound — already bound; no_github — no GitHub remote;
 *  other_owner — a remote belongs to, or goes through the ssh alias of, another detected account;
 *  own_identity — the repo has a user.name / user.email of its own; undetected — an ssh alias did not
 *  authenticate, so the owner may be another of the user's accounts; error — see `detail`. */
export type ApplyStatus = "applied" | "bound" | "no_github" | "other_owner" | "own_identity" | "undetected" | "error";

export interface ApplyResult {
  repo: string;
  status: ApplyStatus;
  /** the other account (bound / other_owner), the identity (own_identity), the failing alias (undetected) or the error text */
  detail: string | null;
}

/** Error prefix of a commit refused because the commit email doesn't match the bound account. */
export const ACCOUNT_MISMATCH = "ACCOUNT_MISMATCH:";

export const accounts = {
  /** Detect accounts. Probes run in parallel; results are cached ~10 min unless `refresh`. */
  list: (refresh = false) => invoke<AccountsReport>("accounts_list", { refresh }),
  /** The repo's binding, or null when unbound. */
  binding: (repo: string) => invoke<RepoBinding | null>("accounts_binding", { repo }),
  /** Bind (or re-bind) the repo; idempotent; returns the resulting binding. */
  bind: (repo: string, req: BindRequest) => invoke<RepoBinding>("accounts_bind", { repo, req }),
  /** Bind each repo to the default account `req` where that needs no question (unbound, no identity of
   *  its own, has a GitHub remote, not another detected account's). `overwrite` also rebinds bound repos
   *  and replaces own identities, but never takes a repo whose transport would stay on another account. */
  applyDefault: (repos: string[], req: BindRequest, overwrite = false) =>
    invoke<ApplyResult[]>("accounts_apply_default", { repos, req, overwrite }),
  /** Remove gitdiff.* and the insteadOf rules this app added (user.name/email are kept). */
  unbind: (repo: string) => invoke<void>("accounts_unbind", { repo }),
  /** For an unbound repo: the login whose name matches a github.com remote's owner, if any. */
  suggest: (repo: string) => invoke<string | null>("accounts_suggest", { repo }),
};

/** GitHub noreply address for a login, e.g. 583231+octocat@users.noreply.github.com.
 *  Needs the numeric user id from the public API (connect-src must allow https://api.github.com). */
export async function noreplyEmail(login: string): Promise<string> {
  const r = await fetch(`https://api.github.com/users/${encodeURIComponent(login)}`, {
    headers: { Accept: "application/vnd.github+json" },
  });
  if (!r.ok) throw new Error(`GitHub API ${r.status}`);
  const u = (await r.json()) as { id?: number; login?: string };
  if (typeof u.id !== "number" || !Number.isSafeInteger(u.id) || u.id <= 0 || typeof u.login !== "string" || u.login.toLowerCase() !== login.toLowerCase()) throw new Error("unexpected GitHub API response");
  return `${u.id}+${u.login}@users.noreply.github.com`;
}
