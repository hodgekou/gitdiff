// Typed wrappers around src-tauri/src/pr.rs, with a public GitHub API fallback when `gh` is unavailable.
import { invoke } from "@tauri-apps/api/core";

export interface PrRemote {
  remote: string;
  owner: string;
  repo: string;
  host: string;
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

export interface PrListResult {
  source: "gh" | "api" | "none";
  remote: PrRemote | null;
  prs: PullRequest[];
  error: string | null;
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

async function fetchPublicGithubPrs(remote: PrRemote): Promise<PullRequest[]> {
  if (remote.host.toLowerCase() !== "github.com") return [];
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
  /** List PRs via `gh` CLI first; if `gh` is unavailable or unauthenticated, fall back to public GitHub.com API. */
  async list(repo: string, state: "open" | "closed" | "all" = "all"): Promise<PrListResult> {
    const res = await invoke<PrListResult>("pr_list", { repo, state });
    if (res.source === "gh" || !res.remote || res.remote.host.toLowerCase() !== "github.com") return res;
    try {
      const prs = await fetchPublicGithubPrs(res.remote);
      return { source: "api", remote: res.remote, prs, error: null };
    } catch (e) {
      return {
        source: "none",
        remote: res.remote,
        prs: [],
        error: res.error ?? (e instanceof Error ? e.message : String(e)),
      };
    }
  },
  fetch: (repo: string, remote: string, number: number, baseRef: string, baseShaHint?: string | null) =>
    invoke<PrLocalDiff>("pr_fetch", { repo, remote, number, baseRef, baseShaHint: baseShaHint ?? null }),
  commitFiles: (repo: string, sha: string) =>
    invoke<PrFileChange[]>("pr_commit_files", { repo, sha }),
};
