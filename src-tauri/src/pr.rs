//! Pull Requests: which GitHub repositories a clone belongs to (its remotes, and for a fork its
//! parent), listing their pull requests through `gh` as the account bound to the repository
//! (`crate::gh`), and fetching one into the local repository
//! (`refs/pull/<n>/head -> refs/gitdiff/prs/<owner>/<repo>/<n>`) for offline Diff / Blame / History.
//! The frontend keeps the per-repository account and parent/fork choice; it falls back to the
//! public GitHub API for public repositories when gh is missing or signed out.

use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::process::Command;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::gh::{self, GhError};
use crate::{env, git, validate as v};

const LIST_TIMEOUT: Duration = Duration::from_secs(45);
const META_TIMEOUT: Duration = Duration::from_secs(20);

type CmdResult<T> = Result<T, String>;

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
    pub prs: Vec<PullRequest>,
    /// The list could not be read (nothing in `prs`).
    pub error: Option<GhError>,
    /// Open pull requests were read but the merged ones were not.
    pub merged_error: Option<GhError>,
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
    // The authority ends at the first '/'; user info is what precedes its last '@'. An '@'
    // later in the path never moves the host (`https://evil.example/x@github.com/o/r`).
    let authority_host = |rest: &str| -> Option<(String, String)> {
        let (authority, path) = rest.split_once('/')?;
        let host_port = authority.rsplit('@').next()?;
        Some((host_port.to_string(), path.to_string()))
    };
    let lower = trimmed.to_ascii_lowercase();
    let (host, path, is_ssh) = if lower.starts_with("https://") || lower.starts_with("http://") {
        let rest = &trimmed[trimmed.find("://")? + 3..];
        let (h, p) = authority_host(rest)?;
        (h, p, false)
    } else if lower.starts_with("ssh://") {
        let (h, p) = authority_host(&trimmed["ssh://".len()..])?;
        (h.split(':').next()?.to_string(), p, true)
    } else if lower.contains("://") {
        return None;
    } else if let Some((left, p)) = trimmed.split_once(':') {
        // SCP-style: git@github.com:owner/repo.git or git@github-work:owner/repo.git
        let h = left.split('@').next_back()?;
        if h.is_empty() || h.contains('/') {
            return None;
        }
        (h.to_string(), p.to_string(), true)
    } else {
        return None;
    };
    if host.is_empty() || host.contains('@') {
        return None;
    }

    let path = path.trim_start_matches('/').trim_end_matches(".git");
    let mut parts = path.split('/');
    let owner = parts.next()?.trim();
    let repo = parts.next()?.trim();
    if owner.is_empty() || repo.is_empty() || parts.next().is_some() {
        return None;
    }
    if !valid_repo_part(owner) || !valid_repo_part(repo) {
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

/// A remote of the clone that points at a github.com repository.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PrContextRemote {
    pub name: String,
    pub owner: String,
    pub repo: String,
    /// GitHub login the remote's SSH alias authenticates as (from the cached SSH report only,
    /// never probed here); a hint for choosing the gh account.
    pub ssh_login: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PrContext {
    /// github.com remotes, in `git remote` order.
    pub remotes: Vec<PrContextRemote>,
    /// "Which repository is this clone": `origin`, else `remote.pushDefault`, else the first
    /// remote in gh's order. The fork / parent question is asked about this one.
    pub anchor: Option<String>,
    /// The remote earlier versions listed pull requests of (gh's order: `gh repo set-default`,
    /// upstream, github, origin, …); used when the repository can't be looked up.
    pub legacy: Option<String>,
}

/// Same remote names as `pr_context` would return, picked from `remotes` (github.com ones).
/// `push_remotes`: where the current branch pushes (`branch.<name>.pushRemote`, then
/// `remote.pushDefault`), in that order.
pub(crate) fn pick_anchor(
    remotes: &[String],
    push_remotes: &[String],
    resolved: Option<&str>,
) -> (Option<String>, Option<String>) {
    let has = |n: &str| remotes.iter().any(|r| r == n);
    let legacy = remote_order(remotes, resolved).into_iter().next();
    let anchor = if has("origin") {
        Some("origin".to_string())
    } else if let Some(p) = push_remotes.iter().find(|p| has(p)) {
        Some(p.clone())
    } else {
        legacy.clone()
    };
    (anchor, legacy)
}

/// github.com resolution of SSH aliases / hosts, cached: `ssh -G` per alias is cheap but runs
/// on every PR refresh otherwise.
/// host -> (when resolved, github.com or not)
type HostCache = HashMap<String, (Instant, Option<String>)>;
static HOSTS: Mutex<Option<HostCache>> = Mutex::new(None);
const HOST_TTL: Duration = Duration::from_secs(10 * 60);

fn github_host(host: &str, is_ssh: bool) -> Option<String> {
    if is_github_com_host(host) {
        return Some("github.com".into());
    }
    if !is_ssh {
        return None;
    }
    if let Ok(c) = HOSTS.lock() {
        if let Some((at, v)) = c.as_ref().and_then(|m| m.get(host)) {
            if at.elapsed() < HOST_TTL {
                return v.clone();
            }
        }
    }
    let v = resolve_github_com_host(host, is_ssh);
    if let Ok(mut c) = HOSTS.lock() {
        c.get_or_insert_with(HashMap::new)
            .insert(host.to_string(), (Instant::now(), v.clone()));
    }
    v
}

/// The github.com repository remote `name` fetches from, if it is one.
fn remote_repo(repo: &Path, name: &str) -> Option<ParsedRemote> {
    let url = git::try_run(repo, &["remote", "get-url", name])?;
    let parsed = parse_remote_url(&url)?;
    github_host(&parsed.host, parsed.is_ssh)?;
    Some(parsed)
}

fn context(repo: &Path) -> PrContext {
    let names: Vec<String> = git::try_run(repo, &["remote"])
        .unwrap_or_default()
        .lines()
        .map(str::trim)
        .filter(|s| !s.is_empty() && v::remote(s).is_ok())
        .map(ToString::to_string)
        .collect();
    let mut remotes = Vec::new();
    for name in names {
        if let Some(p) = remote_repo(repo, &name) {
            let ssh_login = if p.is_ssh {
                crate::ssh::cached_login(&p.host)
            } else {
                None
            };
            remotes.push(PrContextRemote {
                name,
                owner: p.owner,
                repo: p.repo,
                ssh_login,
            });
        }
    }
    let gh_names: Vec<String> = remotes.iter().map(|r| r.name.clone()).collect();
    let resolved = git::try_run(
        repo,
        &["config", "--get-regexp", r"^remote\..*\.gh-resolved$"],
    )
    .and_then(|c| parse_gh_resolved(&c));
    let config = |key: &str| {
        git::try_run(repo, &["config", "--get", key])
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
    };
    let mut push_remotes = Vec::new();
    if let Some(branch) = git::try_run(repo, &["symbolic-ref", "--short", "-q", "HEAD"])
        .map(|s| s.trim().to_string())
        .filter(|b| !b.is_empty())
    {
        push_remotes.extend(config(&format!("branch.{branch}.pushRemote")));
    }
    push_remotes.extend(config("remote.pushDefault"));
    let (anchor, legacy) = pick_anchor(&gh_names, &push_remotes, resolved.as_deref());
    PrContext {
        remotes,
        anchor,
        legacy,
    }
}

#[tauri::command]
pub async fn pr_context(repo: String) -> CmdResult<PrContext> {
    tauri::async_runtime::spawn_blocking(move || Ok(context(&v::dir(&repo)?)))
        .await
        .map_err(|e| e.to_string())?
}

/// A GitHub owner or repository name as GitDiff passes it to gh / git (also what
/// `parse_remote_url` accepts).
pub(crate) fn valid_repo_part(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 100
        && !s.starts_with('-')
        && s != "."
        && s != ".."
        && s.chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
}

fn check_repo(owner: &str, name: &str) -> CmdResult<()> {
    if valid_repo_part(owner) && valid_repo_part(name) {
        Ok(())
    } else {
        Err(format!("无效的仓库：{owner}/{name}"))
    }
}

fn check_account(account: Option<&str>) -> CmdResult<()> {
    match account {
        Some(a) if !gh::valid_login(a) => Err("无效的 gh 账号名".into()),
        _ => Ok(()),
    }
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RepoId {
    pub owner: String,
    pub repo: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoMeta {
    /// Canonical owner/name (renames and case resolved by GitHub).
    pub owner: String,
    pub repo: String,
    pub fork: bool,
    pub parent: Option<RepoId>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoMetaResult {
    pub meta: Option<RepoMeta>,
    pub error: Option<GhError>,
}

#[derive(Deserialize)]
struct RawMeta {
    #[serde(default)]
    fork: bool,
    #[serde(default)]
    full: String,
    parent: Option<String>,
}

fn split_full(full: &str) -> Option<RepoId> {
    let (o, r) = full.split_once('/')?;
    (valid_repo_part(o) && valid_repo_part(r)).then(|| RepoId {
        owner: o.to_string(),
        repo: r.to_string(),
    })
}

pub(crate) fn parse_meta(out: &str) -> Option<RepoMeta> {
    let raw: RawMeta = serde_json::from_str(out.trim()).ok()?;
    let me = split_full(&raw.full)?;
    let parent = raw.parent.as_deref().and_then(split_full);
    Some(RepoMeta {
        owner: me.owner,
        repo: me.repo,
        fork: raw.fork && parent.is_some(),
        parent,
    })
}

fn no_gh() -> GhError {
    GhError::new("ghMissing", "未找到 gh 命令".into())
}

fn repo_meta(owner: &str, name: &str, account: Option<&str>) -> Result<RepoMeta, GhError> {
    let caps = gh::caps(false).ok_or_else(no_gh)?;
    let path = format!("repos/{owner}/{name}");
    let out = gh::run_as(
        &caps,
        account,
        &[
            "api",
            "--hostname",
            gh::HOST,
            &path,
            "--jq",
            "{fork: .fork, full: .full_name, parent: (.parent.full_name // null)}",
        ],
        META_TIMEOUT,
    )?;
    parse_meta(&String::from_utf8_lossy(&out))
        .ok_or_else(|| GhError::new("other", "无法解析仓库信息".into()))
}

/// Whether `owner/name` is a fork and of what, read as `account` (None: gh's active account).
#[tauri::command]
pub async fn pr_repo_meta(
    owner: String,
    repo: String,
    account: Option<String>,
) -> CmdResult<RepoMetaResult> {
    check_repo(&owner, &repo)?;
    check_account(account.as_deref())?;
    tauri::async_runtime::spawn_blocking(move || {
        Ok(match repo_meta(&owner, &repo, account.as_deref()) {
            Ok(m) => RepoMetaResult {
                meta: Some(m),
                error: None,
            },
            Err(e) => RepoMetaResult {
                meta: None,
                error: Some(e),
            },
        })
    })
    .await
    .map_err(|e| e.to_string())?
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
    caps: &gh::Caps,
    account: Option<&str>,
    owner: &str,
    name: &str,
    gh_state: &str,
    limit: &str,
    fields: &str,
) -> Result<Vec<u8>, GhError> {
    let repo_arg = format!("{}/{owner}/{name}", gh::HOST);
    gh::run_as(
        caps,
        account,
        &[
            "pr", "list", "--repo", &repo_arg, "--state", gh_state, "--limit", limit, "--json",
            fields,
        ],
        LIST_TIMEOUT,
    )
}

fn list_prs(
    caps: &gh::Caps,
    account: Option<&str>,
    owner: &str,
    name: &str,
    gh_state: &str,
    limit: &str,
) -> Result<Vec<PullRequest>, GhError> {
    let out = run_gh_pr_list(caps, account, owner, name, gh_state, limit, GH_JSON_FIELDS)?;
    let raw: Vec<GhPr> = serde_json::from_slice(&out)
        .map_err(|e| GhError::new("other", format!("解析 gh 输出失败：{e}")))?;
    Ok(raw.into_iter().map(map_gh_pr).collect())
}

/// Pull requests of github.com/`owner`/`repo`, read through gh as `account` (None: gh's active
/// account): open (up to 50) and, for "all", merged (up to 30) queried separately so newer
/// merged ones never crowd older open ones out.
#[tauri::command]
pub async fn pr_list(
    owner: String,
    repo: String,
    account: Option<String>,
    state: String,
) -> CmdResult<PrListResult> {
    check_repo(&owner, &repo)?;
    check_account(account.as_deref())?;
    tauri::async_runtime::spawn_blocking(move || {
        let fail = |e: GhError| PrListResult {
            prs: vec![],
            error: Some(e),
            merged_error: None,
        };
        let Some(caps) = gh::caps(false) else {
            return Ok(fail(no_gh()));
        };
        let acc = account.as_deref();
        let first = match state.as_str() {
            "closed" => "closed",
            "merged" => "merged",
            _ => "open",
        };
        let mut prs = match list_prs(&caps, acc, &owner, &repo, first, "50") {
            Ok(p) => p,
            Err(e) => return Ok(fail(e)),
        };
        let mut merged_error = None;
        if state == "all" {
            match list_prs(&caps, acc, &owner, &repo, "merged", "30") {
                Ok(batch) => {
                    let mut seen: HashSet<u64> = prs.iter().map(|p| p.number).collect();
                    prs.extend(batch.into_iter().filter(|p| seen.insert(p.number)));
                }
                Err(e) => merged_error = Some(e),
            }
        }
        Ok(PrListResult {
            prs,
            error: None,
            merged_error,
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Whether `account` can read the pull requests of github.com/`owner`/`repo` (one tiny
/// `gh pr list`): None when it can, else why not.
#[tauri::command]
pub async fn pr_probe(owner: String, repo: String, account: String) -> CmdResult<Option<GhError>> {
    check_repo(&owner, &repo)?;
    check_account(Some(&account))?;
    tauri::async_runtime::spawn_blocking(move || {
        let Some(caps) = gh::caps(false) else {
            return Ok(Some(no_gh()));
        };
        Ok(run_gh_pr_list(
            &caps,
            Some(&account),
            &owner,
            &repo,
            "open",
            "1",
            GH_JSON_FIELDS,
        )
        .err())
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

/// One path component of the local PR ref for a GitHub owner / repository name: lower case
/// (GitHub names are case-insensitive) with `.` spelled `%2e`, so `.github` or `a..b` still
/// make a valid ref name and different names never share one.
fn ref_part(s: &str) -> String {
    s.to_ascii_lowercase().replace('.', "%2e")
}

/// Where pull request `number` of `owner/repo` is fetched to. Parent and fork can both have a
/// #42, so the repository is part of the name; `prs/` keeps clear of the old
/// `refs/gitdiff/pr/<n>` refs (a numeric owner would otherwise collide with one).
pub(crate) fn pr_ref(owner: &str, repo: &str, number: u64) -> String {
    format!(
        "refs/gitdiff/prs/{}/{}/{number}",
        ref_part(owner),
        ref_part(repo)
    )
}

/// `remote` must fetch from github.com/`owner`/`name`: a remote that was re-pointed (or a
/// stale choice in the frontend) never supplies another repository's PR.
fn check_remote_is(repo: &Path, remote: &str, owner: &str, name: &str) -> CmdResult<()> {
    match remote_repo(repo, remote) {
        Some(p) if p.owner.eq_ignore_ascii_case(owner) && p.repo.eq_ignore_ascii_case(name) => {
            Ok(())
        }
        _ => Err(format!("remote {remote} 不指向 {owner}/{name}")),
    }
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn pr_fetch(
    repo: String,
    remote: String,
    owner: String,
    repo_name: String,
    number: u64,
    base_ref: String,
    base_sha_hint: Option<String>,
) -> CmdResult<PrLocalDiff> {
    tauri::async_runtime::spawn_blocking(move || {
        let _tx = git::try_enter_git_op()?;
        let repo_dir = v::dir(&repo)?;
        let remote = v::remote(&remote)?;
        check_repo(&owner, &repo_name)?;
        let base_ref = v::refspec_part(&base_ref)?;
        let base_hint = base_sha_hint
            .as_deref()
            .filter(|s| !s.is_empty())
            .map(v::sha)
            .transpose()?;
        if number == 0 {
            return Err("无效的 PR 编号".into());
        }
        check_remote_is(&repo_dir, &remote, &owner, &repo_name)?;
        let local_pr_ref = pr_ref(&owner, &repo_name, number);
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

/// `url` with its repository path replaced by `owner/name`: same scheme, host (SSH alias),
/// port and SSH user; HTTPS user info is dropped. None for forms this doesn't rewrite.
/// Callers check the result with `parse_remote_url` before using it.
/// `keep_user`: the repository's gh account. An HTTPS user name is kept only when it is that
/// login (multi-account HTTPS setups pick their credential by it); anything else in the userinfo
/// (a password, a token pasted as the user name) is dropped.
pub(crate) fn sibling_url(
    url: &str,
    owner: &str,
    name: &str,
    keep_user: Option<&str>,
) -> Option<String> {
    let u = url.trim();
    let lower = u.to_ascii_lowercase();
    for scheme in ["https://", "http://"] {
        if lower.starts_with(scheme) {
            let rest = &u[scheme.len()..];
            let authority = rest.split('/').next()?;
            let (userinfo, host_port) = match authority.rsplit_once('@') {
                Some((u, h)) => (Some(u), h),
                None => (None, authority),
            };
            if host_port.is_empty() {
                return None;
            }
            let user = userinfo
                .map(|u| u.split(':').next().unwrap_or(""))
                .filter(|u| keep_user.is_some_and(|k| !k.is_empty() && k.eq_ignore_ascii_case(u)));
            return Some(match user {
                Some(u) => format!("{scheme}{u}@{host_port}/{owner}/{name}.git"),
                None => format!("{scheme}{host_port}/{owner}/{name}.git"),
            });
        }
    }
    if lower.starts_with("ssh://") {
        let authority = u["ssh://".len()..].split('/').next()?;
        if authority.is_empty() {
            return None;
        }
        return Some(format!("ssh://{authority}/{owner}/{name}.git"));
    }
    if lower.contains("://") {
        return None;
    }
    let (left, _) = u.split_once(':')?;
    if left.is_empty() || left.contains('/') {
        return None;
    }
    Some(format!("{left}:{owner}/{name}.git"))
}

/// `v::clone_url`, plus the scp form without a user (`alias:owner/repo`, the user coming from
/// ~/.ssh/config) that git accepts and the fork's own remote may use. Never a one-letter host,
/// which Windows git reads as a drive.
fn check_new_url(url: &str) -> Result<String, String> {
    let u = url.trim();
    let no_user_scp = !u.contains("://")
        && u.split_once(':').is_some_and(|(h, _)| {
            h.len() > 1 && !h.contains('@') && !h.contains('/') && !h.contains('\\')
        });
    if no_user_scp {
        v::clone_url(&format!("git@{u}"))?;
        return Ok(u.to_string());
    }
    v::clone_url(u)
}

/// Add a remote for github.com/`owner`/`name` (a fork's parent that the clone has no remote
/// for), built from remote `from`'s address: same transport, host / SSH alias and port. Returns
/// the remote to use: an existing one that already points there, else the new `upstream` (or
/// `upstream-<owner>` when that name is taken).
#[tauri::command]
pub async fn pr_add_remote(
    repo: String,
    owner: String,
    repo_name: String,
    from: String,
    account: Option<String>,
) -> CmdResult<String> {
    check_account(account.as_deref())?;
    tauri::async_runtime::spawn_blocking(move || {
        let _tx = git::try_enter_git_op()?;
        let dir = v::dir(&repo)?;
        let from = v::remote(&from)?;
        check_repo(&owner, &repo_name)?;
        let ctx = context(&dir);
        if let Some(r) = ctx.remotes.iter().find(|r| {
            r.owner.eq_ignore_ascii_case(&owner) && r.repo.eq_ignore_ascii_case(&repo_name)
        }) {
            return Ok(r.name.clone());
        }
        if !ctx.remotes.iter().any(|r| r.name == from) {
            return Err(format!("remote {from} 不是 GitHub 仓库"));
        }
        let url = git::run(&dir, &["remote", "get-url", &from])?;
        let mut new_url = sibling_url(url.trim(), &owner, &repo_name, account.as_deref())
            .ok_or_else(|| "无法根据现有 remote 生成地址".to_string())?;
        // Over SSH, prefer the alias that signs in as the repository's gh account: the
        // parent may be private to that identity.
        if let Some(alias) = account
            .as_deref()
            .filter(|_| parse_remote_url(&new_url).is_some_and(|p| p.is_ssh))
            .and_then(crate::ssh::cached_alias_for)
        {
            if let Ok(u) = crate::ssh::rewrite_clone_url(&new_url, &alias) {
                new_url = u;
            }
        }
        let new_url = check_new_url(&new_url)?;
        // Whatever was built must still be github.com/<owner>/<name>.
        match parse_remote_url(&new_url) {
            Some(p)
                if p.owner.eq_ignore_ascii_case(&owner)
                    && p.repo.eq_ignore_ascii_case(&repo_name)
                    && github_host(&p.host, p.is_ssh).is_some() => {}
            _ => return Err("生成的地址不指向 GitHub 上的该仓库".into()),
        }
        let mut name = "upstream".to_string();
        if crate::commands::remote_name_clash(&dir, &name, None)?.is_some() {
            name = v::remote(&format!("upstream-{}", owner.to_ascii_lowercase()))?;
            if let Some(other) = crate::commands::remote_name_clash(&dir, &name, None)? {
                return Err(format!("remote {other} 已存在"));
            }
        }
        git::run_verbose(&dir, &["remote", "add", &name, &new_url])
            .map_err(|e| crate::commands::redact_credentials(&e))?;
        Ok(name)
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
        // an '@' in the path never moves the host
        assert_eq!(
            parse_remote_url("https://evil.example/x@github.com/acme/atlas.git").map(|p| p.host),
            None
        );
        assert_eq!(
            parse_remote_url("https://evil.example/acme@github.com/atlas")
                .map(|p| p.host)
                .as_deref(),
            None
        );
        assert_eq!(
            parse_remote_url("https://u:p@github.com/acme/atlas").map(|p| p.host),
            Some("github.com".into())
        );
        assert_eq!(
            parse_remote_url("ssh://git@ssh.github.com:443/acme/atlas.git").map(|p| p.host),
            Some("ssh.github.com".into())
        );
        assert_eq!(parse_remote_url("git://github.com/acme/atlas"), None);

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
    fn anchor_is_origin_then_push_default_then_gh_order() {
        let names = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        // classic fork layout: origin = fork, upstream = parent
        assert_eq!(
            pick_anchor(&names(&["origin", "upstream"]), &[], None),
            (Some("origin".into()), Some("upstream".into()))
        );
        assert_eq!(
            pick_anchor(&names(&["mine", "upstream"]), &names(&["mine"]), None),
            (Some("mine".into()), Some("upstream".into()))
        );
        // pushDefault naming a non-GitHub remote is ignored
        assert_eq!(
            pick_anchor(&names(&["upstream", "company"]), &names(&["gitlab"]), None),
            (Some("upstream".into()), Some("upstream".into()))
        );
        assert_eq!(
            pick_anchor(&names(&["a", "b"]), &[], Some("b")),
            (Some("b".into()), Some("b".into()))
        );
        // the branch's pushRemote before remote.pushDefault
        assert_eq!(
            pick_anchor(
                &names(&["fork", "mine", "upstream"]),
                &names(&["fork", "mine"]),
                None
            )
            .0,
            Some("fork".into())
        );
        assert_eq!(pick_anchor(&[], &[], None), (None, None));
    }

    #[test]
    fn repo_meta_from_gh_api() {
        let m = parse_meta(r#"{"fork":true,"full":"hodge1997/pltf-messages.as-in.com","parent":"AfterShip/pltf-messages.as-in.com"}"#).unwrap();
        assert!(m.fork);
        assert_eq!(
            (m.owner.as_str(), m.repo.as_str()),
            ("hodge1997", "pltf-messages.as-in.com")
        );
        assert_eq!(
            m.parent,
            Some(RepoId {
                owner: "AfterShip".into(),
                repo: "pltf-messages.as-in.com".into()
            })
        );
        let m = parse_meta(r#"{"fork":false,"full":"hodgekou/gitdiff","parent":null}"#).unwrap();
        assert!(!m.fork && m.parent.is_none());
        // a fork whose parent can't be read is treated as a plain repository
        let m = parse_meta(r#"{"fork":true,"full":"a/b","parent":null}"#).unwrap();
        assert!(!m.fork);
        assert!(parse_meta(r#"{"fork":true,"full":"bad","parent":null}"#).is_none());
        assert!(parse_meta("nope").is_none());
    }

    #[test]
    fn pr_refs_are_per_repository_and_valid() {
        assert_eq!(
            pr_ref("AfterShip", "x", 42),
            "refs/gitdiff/prs/aftership/x/42"
        );
        assert_ne!(pr_ref("AfterShip", "x", 42), pr_ref("hodge1997", "x", 42));
        assert_eq!(
            pr_ref("acme", ".github", 1),
            "refs/gitdiff/prs/acme/%2egithub/1"
        );
        assert_eq!(pr_ref("a", "b..c", 1), "refs/gitdiff/prs/a/b%2e%2ec/1");
        assert_eq!(pr_ref("a", "b.lock", 1), "refs/gitdiff/prs/a/b%2elock/1");
        assert!(valid_repo_part("pltf-messages.as-in.com"));
        assert!(valid_repo_part("jane_acme"));
        assert!(!valid_repo_part(".."));
        assert!(!valid_repo_part("-x"));
        assert!(!valid_repo_part("a/b"));
    }

    #[test]
    fn sibling_urls_keep_transport_and_host() {
        let o = |u: &str| sibling_url(u, "AfterShip", "x", Some("hodge1997"));
        assert_eq!(
            o("git@hodge1997_aftership:hodge1997/x.git").as_deref(),
            Some("git@hodge1997_aftership:AfterShip/x.git")
        );
        assert_eq!(
            o("https://user:tok@github.com/hodge1997/x.git").as_deref(),
            Some("https://github.com/AfterShip/x.git")
        );
        assert_eq!(
            o("https://hodge1997@github.com/hodge1997/x.git").as_deref(),
            Some("https://hodge1997@github.com/AfterShip/x.git")
        );
        assert_eq!(
            o("https://ghp_abcdefABCDEF0123456789@github.com/me/x.git").as_deref(),
            Some("https://github.com/AfterShip/x.git")
        );
        assert_eq!(
            o("https://a%40b:tok@github.com/hodge1997/x.git").as_deref(),
            Some("https://github.com/AfterShip/x.git")
        );
        assert_eq!(
            o("ssh://git@ssh.github.com:443/hodge1997/x").as_deref(),
            Some("ssh://git@ssh.github.com:443/AfterShip/x.git")
        );
        assert_eq!(
            o("HTTPS://github.com/a/b").as_deref(),
            Some("https://github.com/AfterShip/x.git")
        );
        assert_eq!(o("git://github.com/a/b"), None);
        assert_eq!(
            o("gh-work:me/x.git").as_deref(),
            Some("gh-work:AfterShip/x.git")
        );
        assert!(check_new_url("gh-work:AfterShip/x.git").is_ok());
        assert!(check_new_url("C:AfterShip/x.git").is_err());
        assert!(check_new_url("-oProxy:a/b").is_err());
        assert_eq!(o("/local/path"), None);
        // the renamed-fork case: the parent's name comes from the API, not the fork's URL
        assert_eq!(
            sibling_url("git@gh:hodge1997/x-httprunner.git", "AfterShip", "x", None).as_deref(),
            Some("git@gh:AfterShip/x.git")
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
