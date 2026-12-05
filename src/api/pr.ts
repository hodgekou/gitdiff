// Typed wrappers around src-tauri/src/pr.rs, with a public GitHub API fallback when `gh` is unavailable.
import { invoke } from "@tauri-apps/api/core";
import type { GhError } from "./gh";

/** The pull request repository currently shown and the local remote that fetches from it ("" = none). */
export interface PrRemote {
  remote: string;
  owner: string;
  repo: string;
  host: string;
}

/** A remote of the clone that points at a github.com repository (pr_context). */
export interface PrContextRemote {
  name: string;
  owner: string;
  repo: string;
  /** login of the remote's SSH alias, from the cached SSH check only */
  sshLogin: string | null;
}

export interface PrContext {
  remotes: PrContextRemote[];
  /** which repository this clone is: origin, else remote.pushDefault, else gh's order */
  anchor: string | null;
  /** the remote earlier versions listed (gh's order); used when the repository can't be looked up */
  legacy: string | null;
}

export interface RepoId {
  owner: string;
  repo: string;
}

export interface RepoMeta extends RepoId {
  fork: boolean;
  parent: RepoId | null;
}

export interface PrReviewer {
  login: string;
  state: string;
}

export interface PrCheck {
  name: string;
  status: "pass" | "fail" | "pending";
}

export type PrState = "open" | "draft" | "merged" | "closed";

export interface PullRequest {
  number: number;
  title: string;
  state: PrState;
  isDraft: boolean;
  author: string;
  headRef: string;
  baseRef: string;
  headSha: string | null;
  baseSha: string | null;
  additions: number;
  deletions: number;
  changedFiles: number;
  updatedAt: string;
  body: string;
  url: string;
  review: "approved" | "changes" | "pending";
  ci: "pass" | "fail" | "pending" | "none";
  reviewers: PrReviewer[];
  checks: PrCheck[];
}

/** pr_list (gh) result: `error` = nothing could be read; `mergedError` = open PRs only. */
export interface GhPrList {
  prs: PullRequest[];
  error: GhError | null;
  mergedError: GhError | null;
}

export interface PrCommit {
  sha: string;
  parentSha: string | null;
  author: string;
  email: string;
  time: number;
  subject: string;
}

export interface PrFileChange {
  path: string;
  oldPath: string | null;
  status: string;
  additions: number;
  deletions: number;
}

export interface PrLocalDiff {
  number: number;
  remote: string;
  headRef: string;
  headSha: string;
  baseSha: string;
  commits: PrCommit[];
  files: PrFileChange[];
}

interface GithubApiPr {
  number: number;
  title: string;
  state: string;
  draft?: boolean;
  merged_at?: string | null;
  user?: { login?: string } | null;
  head?: { ref?: string; sha?: string } | null;
  base?: { ref?: string; sha?: string } | null;
  updated_at?: string;
  body?: string | null;
  html_url?: string;
}

/** Public pull requests of github.com/owner/repo through the anonymous REST API (no gh needed). */
export async function fetchPublicGithubPrs(remote: RepoId): Promise<PullRequest[]> {
  const base = `https://api.github.com/repos/${encodeURIComponent(remote.owner)}/${encodeURIComponent(remote.repo)}/pulls`;
  const headers = { Accept: "application/vnd.github+json" };
  // Query open and closed separately so 50 newer merged/closed PRs never hide older open PRs.
  const [openRes, closedRes] = await Promise.all([
    fetch(`${base}?state=open&per_page=50&sort=updated&direction=desc`, { headers }),
    fetch(`${base}?state=closed&per_page=30&sort=updated&direction=desc`, { headers }),
  ]);
  if (!openRes.ok) throw new Error(`GitHub API ${openRes.status}`);
  const openRows = (await openRes.json()) as GithubApiPr[];
  const closedRows = closedRes.ok ? ((await closedRes.json()) as GithubApiPr[]) : [];
  const seen = new Set<number>();
  const out: PullRequest[] = [];
  for (const p of [...(Array.isArray(openRows) ? openRows : []), ...(Array.isArray(closedRows) ? closedRows : [])]) {
    if (seen.has(p.number)) continue;
    seen.add(p.number);
    const state: PrState = p.merged_at ? "merged" : p.state === "closed" ? "closed" : p.draft ? "draft" : "open";
    out.push({
      number: p.number,
      title: p.title,
      state,
      isDraft: !!p.draft,
      author: p.user?.login ?? "unknown",
      headRef: p.head?.ref ?? "",
      baseRef: p.base?.ref ?? "main",
      headSha: p.head?.sha ?? null,
      baseSha: p.base?.sha ?? null,
      additions: 0,
      deletions: 0,
      changedFiles: 0,
      updatedAt: p.updated_at ?? "",
      body: p.body ?? "",
      url: p.html_url ?? `https://github.com/${remote.owner}/${remote.repo}/pull/${p.number}`,
      review: "pending",
      ci: "none",
      reviewers: [],
      checks: [],
    });
  }
  return out;
}

export const prApi = {
  context: (repo: string) => invoke<PrContext>("pr_context", { repo }),
  repoMeta: (owner: string, repo: string, account: string | null) =>
    invoke<{ meta: RepoMeta | null; error: GhError | null }>("pr_repo_meta", { owner, repo, account }),
  /** Through gh as `account` (null: gh's active account). */
  list: (owner: string, repo: string, account: string | null, state: "open" | "closed" | "all" = "all") =>
    invoke<GhPrList>("pr_list", { owner, repo, account, state }),
  /** null when `account` can read the repository's pull requests. */
  probe: (owner: string, repo: string, account: string) => invoke<GhError | null>("pr_probe", { owner, repo, account }),
  /** Remote to use for owner/repo: an existing one, or a new `upstream` built from remote `from`. */
  addRemote: (repo: string, owner: string, repoName: string, from: string, account: string | null) =>
    invoke<string>("pr_add_remote", { repo, owner, repoName, from, account }),
  fetch: (repo: string, target: PrRemote, number: number, baseRef: string, baseShaHint?: string | null) =>
    invoke<PrLocalDiff>("pr_fetch", {
      repo,
      remote: target.remote,
      owner: target.owner,
      repoName: target.repo,
      number,
      baseRef,
      baseShaHint: baseShaHint ?? null,
    }),
  commitFiles: (repo: string, sha: string) =>
    invoke<PrFileChange[]>("pr_commit_files", { repo, sha }),
};
