//! Compare two tags: both are fetched from the remote first (so they match what the remote has, e.g.
//! GitHub), then the commits and changed files between them are computed locally for read-only
//! Diff viewing. Nothing is written except the two fetched tags.

use serde::Serialize;

use std::path::Path;

use crate::commands::redact_credentials;
use crate::pr::{parse_commits, parse_pr_files, PrCommit, PrFileChange};
use crate::{git, validate as v};

type CmdResult<T> = Result<T, String>;

/// Commits listed at most (newest first); `total_commits` has the full count.
const MAX_COMMITS: u32 = 250;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TagCompare {
    pub base: String,
    pub head: String,
    pub base_sha: String,
    pub head_sha: String,
    /// commits in `head` but not in `base`, newest first, at most `MAX_COMMITS`
    pub commits: Vec<PrCommit>,
    pub total_commits: u64,
    /// `git diff base head`: what changed from the `base` tag's tree to the `head` tag's
    pub files: Vec<PrFileChange>,
    /// The fetch from the remote failed (offline, tag missing there, or a local tag of the same name
    /// points elsewhere): the comparison used the local tags.
    pub fetch_error: Option<String>,
}

/// A tag name git accepts as `refs/tags/<name>` (so `+release` and `@` are fine), that can't be
/// read as an option and has no `:` (it goes into a fetch refspec).
fn tag_name(repo: &Path, s: &str) -> Result<String, String> {
    v::rev(s)?;
    git::run(repo, &["check-ref-format", &format!("refs/tags/{s}")])
        .map(|_| s.to_string())
        .map_err(|_| format!("非法的标签名：{s}"))
}

/// The diff view's flags (commands.rs): name-status / numstat don't run textconv or an external
/// diff today, and these keep it that way.
const DIFF_FLAGS: [&str; 3] = ["--no-color", "--no-ext-diff", "--no-textconv"];

#[tauri::command]
pub async fn compare_tags(
    repo: String,
    remote: Option<String>,
    base: String,
    head: String,
) -> CmdResult<TagCompare> {
    tauri::async_runtime::spawn_blocking(move || {
        let _tx = git::try_enter_git_op()?;
        let repo_dir = v::dir(&repo)?;
        let remote = remote.as_deref().map(v::remote).transpose()?;
        let base = tag_name(&repo_dir, &base)?;
        let head = tag_name(&repo_dir, &head)?;
        let base_ref = format!("refs/tags/{base}");
        let head_ref = format!("refs/tags/{head}");

        // No `+`: a local tag that points elsewhere is never overwritten; the fetch fails instead and
        // the local tags are compared (the frontend says so). `--refmap=`: only these two refs are
        // written, whatever fetch mappings the remote has configured. git echoes the remote URL in
        // its errors: credentials in it are hidden before the text reaches the UI.
        let fetch_error = remote.and_then(|rm| {
            git::run_verbose(
                &repo_dir,
                &[
                    "fetch",
                    "--no-tags",
                    "--no-recurse-submodules",
                    "--refmap=",
                    &rm,
                    &format!("{base_ref}:{base_ref}"),
                    &format!("{head_ref}:{head_ref}"),
                ],
            )
            .err()
            .map(|e| redact_credentials(&e))
        });

        let peel = |r: &str| {
            git::run(
                &repo_dir,
                &["rev-parse", "--verify", "-q", &format!("{r}^{{commit}}")],
            )
            .map(|s| s.trim().to_string())
            .map_err(|e| fetch_error.clone().unwrap_or(e))
        };
        let base_sha = peel(&base_ref)?;
        let head_sha = peel(&head_ref)?;

        let range = format!("{base_sha}..{head_sha}");
        let log_raw = git::run(
            &repo_dir,
            &[
                "log",
                "--no-show-signature",
                &format!("--max-count={MAX_COMMITS}"),
                "--format=%H%x00%P%x00%an%x00%ae%x00%at%x00%s%x1e",
                &range,
            ],
        )?;
        let total_commits = git::run(&repo_dir, &["rev-list", "--count", &range])?
            .trim()
            .parse::<u64>()
            .unwrap_or(0);
        let diff = |kind: &str| {
            let mut args = vec!["diff"];
            args.extend(DIFF_FLAGS);
            args.extend([kind, "-z", "-M", &base_sha, &head_sha]);
            git::run(&repo_dir, &args)
        };
        let ns = diff("--name-status")?;
        let num = diff("--numstat")?;

        Ok(TagCompare {
            base,
            head,
            base_sha,
            head_sha,
            commits: parse_commits(&log_raw),
            total_commits,
            files: parse_pr_files(&ns, &num),
            fetch_error,
        })
    })
    .await
    .map_err(|e| e.to_string())?
}
