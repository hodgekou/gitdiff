//! Branch cleanup: list the local / remote branches with the time of their last commit and
//! whether the base branch (`master` / `main`) already contains them, and delete remote
//! branches in bulk. Which branches to offer and which to protect is decided by the
//! frontend (src/lib/branchCleanup.ts); local branches are deleted with the `deleteBranch`
//! action.

use std::collections::HashSet;
use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::commands::{blocking, redact_credentials, CmdResult};
use crate::git;
use crate::validate as v;

/// Base branch names, in order of preference.
const BASE_NAMES: [&str; 2] = ["master", "main"];

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CleanupBranch {
    /// "local" | "remote"
    pub kind: &'static str,
    /// "feat/x" | "origin/feat/x"
    pub name: String,
    pub full: String,
    pub remote: Option<String>,
    pub sha: String,
    /// Committer date of the tip (unix seconds).
    pub time: i64,
    /// The tip is reachable from the base branch (local or any remote's copy of it).
    pub merged: bool,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct CleanupScan {
    /// Short name of the base branch, None when the repository has neither `master` nor `main`.
    pub base: Option<String>,
    /// Full refs whose history counts as merged (`refs/heads/master`, `refs/remotes/origin/master`, …).
    pub base_refs: Vec<String>,
    pub branches: Vec<CleanupBranch>,
    /// Configured remotes (`git remote`).
    pub remotes: Vec<String>,
    /// `remote.pushDefault`, when set.
    pub push_default: Option<String>,
}

const SCAN_FORMAT: &str = "--format=%(refname)%00%(objectname)%00%(committerdate:unix)";

/// The remote a `refs/remotes/...` ref belongs to: the longest configured remote name that
/// prefixes it (remote names may contain `/`), else the first path component.
fn remote_of(rest: &str, remotes: &[String]) -> String {
    remotes
        .iter()
        .filter(|r| {
            rest.len() > r.len() && rest.starts_with(r.as_str()) && rest.as_bytes()[r.len()] == b'/'
        })
        .max_by_key(|r| r.len())
        .cloned()
        .unwrap_or_else(|| rest.split('/').next().unwrap_or(rest).to_string())
}

/// Branches from `for-each-ref SCAN_FORMAT refs/heads refs/remotes` (merged = false).
/// Skips `<remote>/HEAD` and malformed lines.
fn parse_branches(out: &str, remotes: &[String]) -> Vec<CleanupBranch> {
    out.lines()
        .filter_map(|line| {
            let f: Vec<&str> = line.split('\0').collect();
            if f.len() != 3 || f[1].is_empty() {
                return None;
            }
            let full = f[0];
            let (kind, name, remote) = if let Some(n) = full.strip_prefix("refs/heads/") {
                ("local", n.to_string(), None)
            } else {
                let n = full.strip_prefix("refs/remotes/")?;
                let remote = remote_of(n, remotes);
                if n.len() <= remote.len() + 1 || &n[remote.len() + 1..] == "HEAD" {
                    return None;
                }
                ("remote", n.to_string(), Some(remote))
            };
            Some(CleanupBranch {
                kind,
                name,
                full: full.to_string(),
                remote,
                sha: f[1].to_string(),
                time: f[2].trim().parse().unwrap_or(0),
                merged: false,
            })
        })
        .collect()
}

/// The base branch name and the refs that carry it: the local branch and every remote's
/// copy. `master` wins over `main` when both exist anywhere.
fn base_refs(branches: &[CleanupBranch]) -> (Option<String>, Vec<String>) {
    for base in BASE_NAMES {
        let refs: Vec<String> = branches
            .iter()
            .filter(|b| match b.kind {
                "local" => b.name == base,
                _ => b.remote.as_deref().is_some_and(|r| {
                    b.name.len() == r.len() + 1 + base.len() && b.name.ends_with(base)
                }),
            })
            .map(|b| b.full.clone())
            .collect();
        if !refs.is_empty() {
            return (Some(base.to_string()), refs);
        }
    }
    (None, Vec::new())
}

fn scan(repo: &Path) -> CmdResult<CleanupScan> {
    let remotes: Vec<String> = git::run(repo, &["remote"])?
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .map(String::from)
        .collect();
    let out = git::run(
        repo,
        &["for-each-ref", SCAN_FORMAT, "refs/heads", "refs/remotes"],
    )?;
    let mut branches = parse_branches(&out, &remotes);
    let (base, refs) = base_refs(&branches);
    let mut merged: HashSet<String> = HashSet::new();
    for r in &refs {
        let list = git::run(
            repo,
            &[
                "for-each-ref",
                &format!("--merged={r}"),
                "--format=%(refname)",
                "refs/heads",
                "refs/remotes",
            ],
        )?;
        merged.extend(list.lines().map(|l| l.trim().to_string()));
    }
    for b in &mut branches {
        b.merged = merged.contains(&b.full);
    }
    let push_default = git::try_run(repo, &["config", "--get", "remote.pushDefault"])
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    Ok(CleanupScan {
        base,
        base_refs: refs,
        remotes,
        push_default,
        branches,
    })
}

#[tauri::command]
pub async fn cleanup_scan(repo: String) -> CmdResult<CleanupScan> {
    blocking(move || scan(&v::dir(&repo)?)).await
}

#[derive(Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct RemoteDelete {
    /// Branch name on the remote (without the `<remote>/` prefix).
    pub name: String,
    /// The tip the user reviewed: the remote branch is only deleted while it still points there.
    pub sha: String,
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DeleteResult {
    pub name: String,
    pub ok: bool,
    pub message: Option<String>,
}

/// Branches per `git push`: keeps the command line far below the Windows limit
/// (each branch adds a lease and a refspec, ~2 × (name + 60) bytes).
const PUSH_CHUNK: usize = 40;

/// Per-branch results from `git push --porcelain` output (`<flag>\t<from>:<to>\t<summary>`).
/// `-` = deleted; anything else (`!` rejected, …) is a failure. A branch missing from the
/// output failed with `fallback` (e.g. authentication or connection errors).
fn parse_push(stdout: &str, names: &[String], fallback: &str) -> Vec<DeleteResult> {
    names
        .iter()
        .map(|n| {
            let target = format!(":refs/heads/{n}");
            let line = stdout.lines().find_map(|l| {
                let mut f = l.splitn(3, '\t');
                let flag = f.next()?;
                (f.next()? == target)
                    .then(|| (flag.to_string(), f.next().unwrap_or("").trim().to_string()))
            });
            match line {
                Some((flag, _)) if flag == "-" => DeleteResult {
                    name: n.clone(),
                    ok: true,
                    message: None,
                },
                Some((_, summary)) => DeleteResult {
                    name: n.clone(),
                    ok: false,
                    message: Some(summary),
                },
                None => DeleteResult {
                    name: n.clone(),
                    ok: false,
                    message: Some(fallback.to_string()),
                },
            }
        })
        .collect()
}

fn delete_remote(
    repo: &Path,
    remote: &str,
    branches: &[RemoteDelete],
) -> CmdResult<Vec<DeleteResult>> {
    let rm = v::remote(remote)?;
    let mut checked = Vec::with_capacity(branches.len());
    for b in branches {
        checked.push((v::refspec_part(&b.name)?, v::sha(&b.sha)?));
    }
    let mut results = Vec::with_capacity(checked.len());
    for chunk in checked.chunks(PUSH_CHUNK) {
        // `--force-with-lease=<ref>:<sha>`: a branch someone pushed to since the scan is
        // rejected ("stale info") instead of deleted. Full refs: a same-named tag is never hit.
        let leases: Vec<String> = chunk
            .iter()
            .map(|(n, sha)| format!("--force-with-lease=refs/heads/{n}:{sha}"))
            .collect();
        let specs: Vec<String> = chunk
            .iter()
            .map(|(n, _)| format!(":refs/heads/{n}"))
            .collect();
        let mut args: Vec<&str> = vec!["push", "--porcelain"];
        args.extend(leases.iter().map(String::as_str));
        args.push(&rm);
        args.extend(specs.iter().map(String::as_str));
        let out = git::exec(repo, &args, None).map_err(|e| redact_credentials(&e))?;
        let names: Vec<String> = chunk.iter().map(|(n, _)| n.clone()).collect();
        let fallback = redact_credentials(out.stderr.trim());
        let fallback = if fallback.is_empty() {
            out.message()
        } else {
            fallback
        };
        let mut chunk_results = parse_push(&out.stdout_str(), &names, &fallback);
        for r in &mut chunk_results {
            r.message = r.message.as_deref().map(redact_credentials);
        }
        results.extend(chunk_results);
    }
    Ok(results)
}

/// Delete branches of one remote (`git push --porcelain --force-with-lease=… <remote> :refs/heads/<name>…`).
/// One result per branch, in order; Err only when git could not run at all (or was cancelled).
#[tauri::command]
pub async fn delete_remote_branches(
    repo: String,
    remote: String,
    branches: Vec<RemoteDelete>,
) -> CmdResult<Vec<DeleteResult>> {
    blocking(move || {
        let _tx = git::try_enter_git_op()?;
        delete_remote(&v::dir(&repo)?, &remote, &branches)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn remotes() -> Vec<String> {
        vec!["origin".into(), "team/fork".into()]
    }

    #[test]
    fn parses_local_and_remote_branches() {
        let out = "refs/heads/master\x00aaa\x001700000000\n\
                   refs/heads/feat/x\x00bbb\x001600000000\n\
                   refs/remotes/origin/HEAD\x00aaa\x001700000000\n\
                   refs/remotes/origin/feat/x\x00bbb\x001600000000\n\
                   refs/remotes/team/fork/old\x00ccc\x001500000000\n\
                   garbage\n";
        let b = parse_branches(out, &remotes());
        let names: Vec<&str> = b.iter().map(|b| b.name.as_str()).collect();
        assert_eq!(
            names,
            ["master", "feat/x", "origin/feat/x", "team/fork/old"]
        );
        assert_eq!(b[1].time, 1600000000);
        assert_eq!(b[2].remote.as_deref(), Some("origin"));
        assert_eq!(b[3].remote.as_deref(), Some("team/fork"));
        assert_eq!(b[0].kind, "local");
    }

    #[test]
    fn base_prefers_master_and_collects_remote_copies() {
        let out = "refs/heads/main\x00a\x001\nrefs/remotes/origin/master\x00b\x001\nrefs/remotes/team/fork/master\x00c\x001\nrefs/remotes/origin/xmaster\x00d\x001\n";
        let (base, refs) = base_refs(&parse_branches(out, &remotes()));
        assert_eq!(base.as_deref(), Some("master"));
        assert_eq!(
            refs,
            [
                "refs/remotes/origin/master",
                "refs/remotes/team/fork/master"
            ]
        );
        let (base, refs) = base_refs(&parse_branches("refs/heads/main\x00a\x001\n", &remotes()));
        assert_eq!(base.as_deref(), Some("main"));
        assert_eq!(refs, ["refs/heads/main"]);
        assert_eq!(
            base_refs(&parse_branches("refs/heads/dev\x00a\x001\n", &remotes())).0,
            None
        );
    }

    #[test]
    fn push_porcelain_results() {
        let out = "To /tmp/origin\n-\t:refs/heads/a\t[deleted]\n!\t:refs/heads/b\t[rejected] (stale info)\nDone\n";
        let names = vec!["a".to_string(), "b".to_string(), "c".to_string()];
        let r = parse_push(out, &names, "boom");
        assert_eq!(
            r[0],
            DeleteResult {
                name: "a".into(),
                ok: true,
                message: None
            }
        );
        assert_eq!(r[1].message.as_deref(), Some("[rejected] (stale info)"));
        assert!(!r[1].ok);
        assert_eq!(r[2].message.as_deref(), Some("boom"));
    }
}
