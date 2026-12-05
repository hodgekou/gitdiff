//! Pull Request listing (via `gh` CLI when available, with verified GitHub.com remote metadata
//! for frontend fallback) and local git fetching (`refs/pull/<n>/head -> refs/gitdiff/pr/<n>`)
//! for offline Diff / Blame / History.

use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::process::Command;

use serde::{Deserialize, Serialize};

use crate::{env, git, validate as v};

type CmdResult<T> = Result<T, String>;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PrRemote {
    pub remote: String,
    pub owner: String,
    pub repo: String,
    pub host: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PrReviewer {
    pub login: String,
    pub state: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PrCheck {
    pub name: String,
    pub status: String, // "pass" | "fail" | "pending"
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PullRequest {
    pub number: u64,
    pub title: String,
    pub state: String, // "open" | "draft" | "merged" | "closed"
    pub is_draft: bool,
    pub author: String,
    pub head_ref: String,
    pub base_ref: String,
    pub head_sha: Option<String>,
    pub base_sha: Option<String>,
    pub additions: u64,
    pub deletions: u64,
    pub changed_files: u64,
    pub updated_at: String,
    pub body: String,
    pub url: String,
    pub review: String, // "approved" | "changes" | "pending"
    pub ci: String,     // "pass" | "fail" | "pending" | "none"
    pub reviewers: Vec<PrReviewer>,
    pub checks: Vec<PrCheck>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PrListResult {
    pub source: String, // "gh" | "none"
    pub remote: Option<PrRemote>,
    pub prs: Vec<PullRequest>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PrCommit {
    pub sha: String,
    pub parent_sha: Option<String>,
    pub author: String,
    pub email: String,
    pub time: i64,
    pub subject: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PrFileChange {
    pub path: String,
    pub old_path: Option<String>,
    pub status: String,
    pub additions: u64,
    pub deletions: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PrLocalDiff {
    pub number: u64,
    pub remote: String,
    pub head_ref: String,
    pub head_sha: String,
    pub base_sha: String,
    pub commits: Vec<PrCommit>,
    pub files: Vec<PrFileChange>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedRemote {
    pub host: String,
    pub owner: String,
    pub repo: String,
    pub is_ssh: bool,
}

/// Parse a remote URL into `(host, owner, repo, is_ssh)`.
pub fn parse_remote_url(url: &str) -> Option<ParsedRemote> {
    let trimmed = url.trim().trim_end_matches('/');
    let (host, path, is_ssh) = if let Some(rest) = trimmed
        .strip_prefix("https://")
        .or_else(|| trimmed.strip_prefix("http://"))
    {
        let rest = rest.split('@').next_back()?;
        let (h, p) = rest.split_once('/')?;
        (h.to_string(), p, false)
    } else if let Some(rest) = trimmed.strip_prefix("ssh://") {
        let rest = rest.split('@').next_back()?;
        let (h, p) = rest.split_once('/')?;
        (h.split(':').next()?.to_string(), p, true)
    } else if let Some((left, p)) = trimmed.split_once(':') {
        // SCP-style: git@github.com:owner/repo.git or git@github-work:owner/repo.git
        let h = left.split('@').next_back()?;
        if h.is_empty() || h.contains('/') {
            return None;
        }
        (h.to_string(), p, true)
    } else {
        return None;
    };

    let path = path.trim_start_matches('/').trim_end_matches(".git");
    let mut parts = path.split('/');
    let owner = parts.next()?.trim();
    let repo = parts.next()?.trim();
    if owner.is_empty() || repo.is_empty() || parts.next().is_some() {
        return None;
    }
    let valid_part = |s: &str| {
        s.chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
    };
    if !valid_part(owner) || !valid_part(repo) {
        return None;
    }
    Some(ParsedRemote {
        host,
        owner: owner.to_string(),
        repo: repo.to_string(),
        is_ssh,
    })
}

fn is_github_com_host(host: &str) -> bool {
    host.eq_ignore_ascii_case("github.com") || host.eq_ignore_ascii_case("ssh.github.com")
}

/// Resolve `host` to `"github.com"` only when it is github.com itself or an SSH alias
/// whose effective `HostName` (via `ssh -G`) is `github.com` / `ssh.github.com`.
/// Non-GitHub hosts (GitLab, Bitbucket, enterprise) return `None` so their repo names
/// are never disclosed to github.com.
fn resolve_github_com_host(host: &str, is_ssh: bool) -> Option<String> {
    if is_github_com_host(host) {
        return Some("github.com".to_string());
    }
    if !is_ssh || host.is_empty() || host.starts_with('-') {
        return None;
    }
    if !host
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
    {
        return None;
    }
    let ssh = env::find_executable("ssh")?;
    let mut cmd = Command::new(ssh);
    git::hide_window(&mut cmd);
    cmd.env("PATH", env::shell_path()).args(["-G", "--", host]);
    let out = cmd.output().ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout);
    for line in text.lines() {
        if let Some(val) = line.strip_prefix("hostname ") {
            if is_github_com_host(val.trim()) {
                return Some("github.com".to_string());
            }
            return None;
        }
    }
    None
}

/// The remote `gh repo set-default` chose (`remote.<name>.gh-resolved = base`), if any.
pub(crate) fn parse_gh_resolved(config: &str) -> Option<String> {
    config.lines().find_map(|l| {
        let (key, val) = l.split_once(' ')?;
        let name = key.strip_prefix("remote.")?.strip_suffix(".gh-resolved")?;
        (val.trim() == "base" && !name.is_empty()).then(|| name.to_string())
    })
}

/// Order in which remotes are tried as the PR repository, the same as `gh`: the
/// `gh repo set-default` remote, then `upstream`, `github`, `origin`, then the rest (in the fork
/// workflow the pull requests live on `upstream`).
pub(crate) fn remote_order(remotes: &[String], resolved: Option<&str>) -> Vec<String> {
    let mut out: Vec<String> = remotes.to_vec();
    out.sort_by_key(|r| match r.as_str() {
        r if Some(r) == resolved => 0,
        "upstream" => 1,
        "github" => 2,
        "origin" => 3,
        _ => 4,
    });
    out
}

fn detect_remote(repo: &Path) -> Option<PrRemote> {
    let remotes_out = git::try_run(repo, &["remote"])?;
    let remotes: Vec<String> = remotes_out
        .lines()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .collect();
    if remotes.is_empty() {
        return None;
    }
    let resolved = git::try_run(
        repo,
        &["config", "--get-regexp", r"^remote\..*\.gh-resolved$"],
    )
    .and_then(|c| parse_gh_resolved(&c));
    for name in remote_order(&remotes, resolved.as_deref()) {
        if let Some(url) = git::try_run(repo, &["remote", "get-url", &name]) {
            if let Some(parsed) = parse_remote_url(&url) {
                if let Some(host) = resolve_github_com_host(&parsed.host, parsed.is_ssh) {
                    return Some(PrRemote {
                        remote: name,
                        owner: parsed.owner,
                        repo: parsed.repo,
                        host,
                    });
                }
            }
        }
    }
    None
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GhAuthor {
    login: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GhReview {
    author: Option<GhAuthor>,
    state: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GhCheck {
    name: Option<String>,
    context: Option<String>,
    conclusion: Option<String>,
    state: Option<String>,
    status: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GhPr {
    number: u64,
    title: String,
    state: String,
    #[serde(default)]
    is_draft: bool,
    author: Option<GhAuthor>,
    head_ref_name: String,
    base_ref_name: String,
    head_ref_oid: Option<String>,
    base_ref_oid: Option<String>,
    #[serde(default)]
    additions: u64,
    #[serde(default)]
    deletions: u64,
    #[serde(default)]
    changed_files: u64,
    #[serde(default)]
    updated_at: String,
    #[serde(default)]
    body: String,
    #[serde(default)]
    url: String,
    review_decision: Option<String>,
    #[serde(default)]
    reviews: Vec<GhReview>,
    #[serde(default)]
    status_check_rollup: Vec<GhCheck>,
}

fn map_gh_pr(g: GhPr) -> PullRequest {
    let state = match g.state.to_uppercase().as_str() {
        "MERGED" => "merged".to_string(),
        "CLOSED" => "closed".to_string(),
        _ if g.is_draft => "draft".to_string(),
        _ => "open".to_string(),
    };
    let review = match g.review_decision.as_deref() {
        Some("APPROVED") => "approved",
        Some("CHANGES_REQUESTED") => "changes",
        _ => "pending",
    }
    .to_string();

    // Deduplicate reviewers keeping their latest state.
    let mut rev_map: HashMap<String, String> = HashMap::new();
    let mut rev_order: Vec<String> = Vec::new();
    for r in g.reviews {
        let Some(login) = r.author.and_then(|a| a.login) else {
            continue;
        };
        let st = match r.state.as_deref() {
            Some("APPROVED") => "approved",
            Some("CHANGES_REQUESTED") => "changes requested",
            Some("COMMENTED") => "commented",
            _ => continue,
        };
        if !rev_map.contains_key(&login) {
            rev_order.push(login.clone());
        }
        rev_map.insert(login, st.to_string());
    }
    let reviewers = rev_order
        .into_iter()
        .filter_map(|login| {
            rev_map
                .remove(&login)
                .map(|state| PrReviewer { login, state })
        })
        .collect();

    let mut checks = Vec::new();
    let mut any_fail = false;
    let mut any_pending = false;
    for c in g.status_check_rollup {
        let name = c.name.or(c.context).unwrap_or_else(|| "check".into());
        let raw = c
            .conclusion
            .or(c.state)
            .or(c.status)
            .unwrap_or_default()
            .to_uppercase();
        let status = match raw.as_str() {
            "SUCCESS" | "NEUTRAL" | "SKIPPED" => "pass",
            "FAILURE" | "ERROR" | "TIMED_OUT" | "ACTION_REQUIRED" | "CANCELLED" => {
                any_fail = true;
                "fail"
            }
            _ => {
                any_pending = true;
                "pending"
            }
        };
        checks.push(PrCheck {
            name,
            status: status.to_string(),
        });
    }
    let ci = if checks.is_empty() {
        "none"
    } else if any_fail {
        "fail"
    } else if any_pending {
        "pending"
    } else {
        "pass"
    }
    .to_string();

    PullRequest {
        number: g.number,
        title: g.title,
        state,
        is_draft: g.is_draft,
        author: g
            .author
            .and_then(|a| a.login)
            .unwrap_or_else(|| "unknown".into()),
        head_ref: g.head_ref_name,
        base_ref: g.base_ref_name,
        head_sha: g.head_ref_oid,
        base_sha: g.base_ref_oid,
        additions: g.additions,
        deletions: g.deletions,
        changed_files: g.changed_files,
        updated_at: g.updated_at,
        body: g.body,
        url: g.url,
        review,
        ci,
        reviewers,
        checks,
    }
}

const GH_JSON_FIELDS: &str = "number,title,state,isDraft,author,headRefName,baseRefName,headRefOid,baseRefOid,additions,deletions,changedFiles,updatedAt,body,url,reviewDecision,reviews,statusCheckRollup";

fn run_gh_pr_list(
    gh: &Path,
    repo_dir: &Path,
    rem: &PrRemote,
    gh_state: &str,
    limit: &str,
) -> Result<Vec<PullRequest>, String> {
    let repo_arg = format!("{}/{}/{}", rem.host, rem.owner, rem.repo);
    let mut cmd = Command::new(gh);
    git::hide_window(&mut cmd);
    cmd.current_dir(repo_dir)
        .env("PATH", env::shell_path())
        .args([
            "pr",
            "list",
            "--repo",
            &repo_arg,
            "--state",
            gh_state,
            "--limit",
            limit,
            "--json",
            GH_JSON_FIELDS,
        ]);
    let out = cmd.output().map_err(|e| format!("无法执行 gh: {e}"))?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(if err.is_empty() {
            "gh_failed".into()
        } else {
            err
        });
    }
    let raw: Vec<GhPr> =
        serde_json::from_slice(&out.stdout).map_err(|e| format!("解析 gh 输出失败: {e}"))?;
    Ok(raw.into_iter().map(map_gh_pr).collect())
}

#[tauri::command]
pub async fn pr_list(repo: String, state: String) -> CmdResult<PrListResult> {
    tauri::async_runtime::spawn_blocking(move || {
        let repo_dir = v::dir(&repo)?;
        let remote = detect_remote(&repo_dir);
        let Some(ref rem) = remote else {
            return Ok(PrListResult {
                source: "none".into(),
                remote: None,
                prs: vec![],
                error: Some("未检测到 GitHub 远程仓库".into()),
            });
        };
        let Some(gh) = env::find_executable("gh") else {
            return Ok(PrListResult {
                source: "none".into(),
                remote,
                prs: vec![],
                error: Some("gh_not_found".into()),
            });
        };

        // Query open PRs independently from merged PRs when listing "all", so 50 newer
        // closed/merged PRs can never crowd older open PRs out of the Open tab or search.
        let mut prs = Vec::new();
        let mut seen = HashSet::new();
        let queries: &[(&str, &str)] = match state.as_str() {
            "open" => &[("open", "50")],
            "closed" => &[("closed", "50")],
            "merged" => &[("merged", "50")],
            _ => &[("open", "50"), ("merged", "30")],
        };
        for &(st, lim) in queries {
            match run_gh_pr_list(&gh, &repo_dir, rem, st, lim) {
                Ok(batch) => {
                    for p in batch {
                        if seen.insert(p.number) {
                            prs.push(p);
                        }
                    }
                }
                Err(err) => {
                    if prs.is_empty() {
                        return Ok(PrListResult {
                            source: "none".into(),
                            remote,
                            prs: vec![],
                            error: Some(err),
                        });
                    }
                }
            }
        }
        Ok(PrListResult {
            source: "gh".into(),
            remote,
            prs,
            error: None,
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Parse `-z --name-status` + `-z --numstat` into combined `PrFileChange` entries.
pub fn parse_pr_files(name_status: &str, numstat: &str) -> Vec<PrFileChange> {
    // Parse numstat: each record is `<add>\t<del>\t<path>\0`, or for renames `<add>\t<del>\t\0<old>\0<new>\0`.
    let mut stats: HashMap<String, (u64, u64)> = HashMap::new();
    let nparts: Vec<&str> = numstat.split('\0').collect();
    let mut i = 0;
    while i < nparts.len() {
        let rec = nparts[i];
        i += 1;
        if rec.is_empty() {
            continue;
        }
        let mut cols = rec.splitn(3, '\t');
        let add = cols.next().and_then(|s| s.parse::<u64>().ok()).unwrap_or(0);
        let del = cols.next().and_then(|s| s.parse::<u64>().ok()).unwrap_or(0);
        let p = cols.next().unwrap_or("");
        if p.is_empty() {
            // Rename/copy: next two NUL-terminated entries are old_path and new_path.
            if i + 1 < nparts.len() {
                let new_p = nparts[i + 1];
                stats.insert(new_p.to_string(), (add, del));
                i += 2;
            }
        } else {
            stats.insert(p.to_string(), (add, del));
        }
    }

    // Parse name-status: `<status>\0<path>\0` or `Rxxx\0<old>\0<new>\0`.
    let mut files = Vec::new();
    let parts: Vec<&str> = name_status.split('\0').collect();
    let mut j = 0;
    while j < parts.len() {
        let st_raw = parts[j];
        j += 1;
        if st_raw.is_empty() {
            continue;
        }
        let st = st_raw.chars().next().unwrap_or('M');
        if matches!(st, 'R' | 'C') {
            if j + 1 >= parts.len() {
                break;
            }
            let old_p = parts[j].to_string();
            let new_p = parts[j + 1].to_string();
            j += 2;
            let (additions, deletions) = stats.get(&new_p).copied().unwrap_or((0, 0));
            files.push(PrFileChange {
                path: new_p,
                old_path: Some(old_p),
                status: st.to_string(),
                additions,
                deletions,
            });
        } else {
            if j >= parts.len() {
                break;
            }
            let p = parts[j].to_string();
            j += 1;
            let (additions, deletions) = stats.get(&p).copied().unwrap_or((0, 0));
            files.push(PrFileChange {
                path: p,
                old_path: None,
                status: st.to_string(),
                additions,
                deletions,
            });
        }
    }
    files
}

pub(crate) fn parse_commits(raw: &str) -> Vec<PrCommit> {
    raw.split('\x1e')
        .filter(|s| !s.trim().is_empty())
        .filter_map(|rec| {
            let mut it = rec.trim_matches('\n').split('\0');
            let sha = it.next()?.to_string();
            let parents = it.next()?;
            let parent_sha = parents.split_whitespace().next().map(ToString::to_string);
            let author = it.next()?.to_string();
            let email = it.next()?.to_string();
            let time = it.next()?.parse::<i64>().unwrap_or(0);
            let subject = it.next().unwrap_or("").to_string();
            Some(PrCommit {
                sha,
                parent_sha,
                author,
                email,
                time,
                subject,
            })
        })
        .collect()
}

/// For a merged PR whose `head_sha` is already an ancestor of `remote_base`, find the merge
/// commit on `remote_base` that merged `head_sha` (i.e. has `head_sha` as a non-first parent)
/// and return the merge-base between its first parent and `head_sha`.
fn find_merged_pr_base(repo_dir: &Path, remote_base: &str, head_sha: &str) -> Option<String> {
    let range = format!("{head_sha}..{remote_base}");
    let out = git::try_run(
        repo_dir,
        &[
            "rev-list",
            "--merges",
            "--ancestry-path",
            "--reverse",
            "--parents",
            "--max-count=100",
            &range,
        ],
    )?;
    for line in out.lines() {
        let mut parts = line.split_whitespace();
        let _merge = parts.next()?;
        let Some(first_parent) = parts.next() else {
            continue;
        };
        if parts.any(|p| p == head_sha) {
            return git::try_run(repo_dir, &["merge-base", first_parent, head_sha])
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty() && s != head_sha)
                .or_else(|| Some(first_parent.to_string()));
        }
    }
    None
}

#[tauri::command]
pub async fn pr_fetch(
    repo: String,
    remote: String,
    number: u64,
    base_ref: String,
    base_sha_hint: Option<String>,
) -> CmdResult<PrLocalDiff> {
    tauri::async_runtime::spawn_blocking(move || {
        let _tx = git::try_enter_git_op()?;
        let repo_dir = v::dir(&repo)?;
        let remote = v::remote(&remote)?;
        let base_ref = v::refspec_part(&base_ref)?;
        let base_hint = base_sha_hint
            .as_deref()
            .filter(|s| !s.is_empty())
            .map(v::sha)
            .transpose()?;
        if number == 0 {
            return Err("无效的 PR 编号".into());
        }
        let local_pr_ref = format!("refs/gitdiff/pr/{number}");
        let fetch_pr_spec = format!("+refs/pull/{number}/head:{local_pr_ref}");
        let remote_base = format!("refs/remotes/{remote}/{base_ref}");
        let fetch_base_spec = format!("+refs/heads/{base_ref}:{remote_base}");

        // Always fetch both PR head and its base branch together so a stale local
        // remote-tracking ref never adds unrelated base commits to an open PR.
        // Fall back to fetching PR head alone if the base branch was deleted remotely.
        if git::run_verbose(
            &repo_dir,
            &[
                "fetch",
                "--no-tags",
                &remote,
                &fetch_pr_spec,
                &fetch_base_spec,
            ],
        )
        .is_err()
        {
            git::run_verbose(&repo_dir, &["fetch", "--no-tags", &remote, &fetch_pr_spec])?;
        }

        let head_sha = git::run(&repo_dir, &["rev-parse", &local_pr_ref])?
            .trim()
            .to_string();

        let mut base_sha = git::try_run(&repo_dir, &["merge-base", &remote_base, &head_sha])
            .or_else(|| git::try_run(&repo_dir, &["merge-base", &base_ref, &head_sha]))
            .or_else(|| git::try_run(&repo_dir, &["merge-base", "HEAD", &head_sha]))
            .map(|s| s.trim().to_string())
            .unwrap_or_default();

        // When a PR was merged via a regular merge commit, `remote_base` contains `head_sha`,
        // so `merge-base` returns `head_sha` itself. Derive the pre-merge base from the merge
        // commit's first parent (or the API's base_sha_hint) instead of diffing head with itself.
        if base_sha.is_empty() || base_sha == head_sha {
            if let Some(hist_base) = find_merged_pr_base(&repo_dir, &remote_base, &head_sha) {
                base_sha = hist_base;
            } else if let Some(ref hint) = base_hint {
                let verify = format!("{hint}^{{commit}}");
                if git::try_run(&repo_dir, &["cat-file", "-e", &verify]).is_some()
                    && hint != &head_sha
                {
                    base_sha = git::try_run(&repo_dir, &["merge-base", hint, &head_sha])
                        .map(|s| s.trim().to_string())
                        .filter(|s| !s.is_empty() && s != &head_sha)
                        .unwrap_or_else(|| hint.clone());
                }
            }
        }
        if base_sha.is_empty() || base_sha == head_sha {
            base_sha = git::try_run(&repo_dir, &["rev-parse", &format!("{head_sha}^")])
                .map(|s| s.trim().to_string())
                .ok_or_else(|| "无法计算 PR 的 merge-base".to_string())?;
        }

        let range = format!("{base_sha}..{head_sha}");
        let log_raw = git::run(
            &repo_dir,
            &[
                "log",
                "--reverse",
                "--max-count=250",
                "--format=%H%x00%P%x00%an%x00%ae%x00%at%x00%s%x1e",
                &range,
            ],
        )
        .unwrap_or_default();
        let commits = parse_commits(&log_raw);

        let ns = git::run(
            &repo_dir,
            &["diff", "--name-status", "-z", "-M", &base_sha, &head_sha],
        )?;
        let num = git::run(
            &repo_dir,
            &["diff", "--numstat", "-z", "-M", &base_sha, &head_sha],
        )?;
        let files = parse_pr_files(&ns, &num);

        Ok(PrLocalDiff {
            number,
            remote,
            head_ref: local_pr_ref,
            head_sha,
            base_sha,
            commits,
            files,
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn pr_commit_files(repo: String, sha: String) -> CmdResult<Vec<PrFileChange>> {
    tauri::async_runtime::spawn_blocking(move || {
        let repo_dir = v::dir(&repo)?;
        let sha = v::sha(&sha)?;
        let ns = git::run(
            &repo_dir,
            &[
                "diff-tree",
                "--no-commit-id",
                "-r",
                "-M",
                "-m",
                "--first-parent",
                "-z",
                "--name-status",
                &sha,
            ],
        )?;
        let num = git::run(
            &repo_dir,
            &[
                "diff-tree",
                "--no-commit-id",
                "-r",
                "-M",
                "-m",
                "--first-parent",
                "-z",
                "--numstat",
                &sha,
            ],
        )?;
        Ok(parse_pr_files(&ns, &num))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pr_remote_order_follows_gh() {
        let names = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        // fork workflow: PRs are on upstream
        assert_eq!(
            remote_order(&names(&["f.yang", "origin", "upstream"]), None),
            names(&["upstream", "origin", "f.yang"])
        );
        assert_eq!(remote_order(&names(&["origin"]), None), names(&["origin"]));
        assert_eq!(
            remote_order(&names(&["origin", "github", "other"]), None),
            names(&["github", "origin", "other"])
        );
        // `gh repo set-default` wins
        assert_eq!(
            remote_order(&names(&["origin", "upstream"]), Some("origin")),
            names(&["origin", "upstream"])
        );
        assert_eq!(
            parse_gh_resolved("remote.origin.gh-resolved base\n"),
            Some("origin".into())
        );
        assert_eq!(
            parse_gh_resolved("remote.my.fork.gh-resolved base\n"),
            Some("my.fork".into())
        );
        assert_eq!(
            parse_gh_resolved("remote.origin.gh-resolved other/repo\n"),
            None
        );
        assert_eq!(parse_gh_resolved(""), None);
    }

    #[test]
    fn parse_remote_urls_and_reject_non_github_https() {
        assert_eq!(
            parse_remote_url("https://github.com/acme/atlas.git"),
            Some(ParsedRemote {
                host: "github.com".into(),
                owner: "acme".into(),
                repo: "atlas".into(),
                is_ssh: false,
            })
        );
        assert_eq!(
            parse_remote_url("git@github.com:acme/atlas.git"),
            Some(ParsedRemote {
                host: "github.com".into(),
                owner: "acme".into(),
                repo: "atlas".into(),
                is_ssh: true,
            })
        );
        assert_eq!(
            parse_remote_url("ssh://git@github.com/acme/atlas.git"),
            Some(ParsedRemote {
                host: "github.com".into(),
                owner: "acme".into(),
                repo: "atlas".into(),
                is_ssh: true,
            })
        );
        assert_eq!(parse_remote_url("not-a-url"), None);

        // Non-GitHub HTTPS hosts must never resolve to github.com.
        assert_eq!(resolve_github_com_host("gitlab.com", false), None);
        assert_eq!(
            resolve_github_com_host("github.enterprise.local", false),
            None
        );
        assert_eq!(
            resolve_github_com_host("github.com", false),
            Some("github.com".into())
        );
        assert_eq!(
            resolve_github_com_host("ssh.github.com", true),
            Some("github.com".into())
        );
    }

    #[test]
    fn parse_commits_extracts_first_parent() {
        let raw = concat!(
            "aaa\x00p1 p2\x00Alice\x00a@x\x001700\x00merge feat\x1e",
            "bbb\x00\x00Bob\x00b@x\x001701\x00root\x1e",
        );
        let commits = parse_commits(raw);
        assert_eq!(commits.len(), 2);
        assert_eq!(commits[0].sha, "aaa");
        assert_eq!(commits[0].parent_sha.as_deref(), Some("p1"));
        assert_eq!(commits[1].sha, "bbb");
        assert_eq!(commits[1].parent_sha, None);
    }

    #[test]
    fn parse_pr_files_combines_status_and_numstat() {
        let ns = "M\0a.go\0A\0b_test.go\0R100\0old.go\0new.go\0";
        let num = "10\t2\ta.go\x0025\t0\tb_test.go\x003\t1\t\x00old.go\x00new.go\x00";
        let files = parse_pr_files(ns, num);
        assert_eq!(files.len(), 3);
        assert_eq!(files[0].path, "a.go");
        assert_eq!((files[0].additions, files[0].deletions), (10, 2));
        assert_eq!(files[1].status, "A");
        assert_eq!(files[2].old_path.as_deref(), Some("old.go"));
        assert_eq!(files[2].path, "new.go");
        assert_eq!((files[2].additions, files[2].deletions), (3, 1));
    }
}
