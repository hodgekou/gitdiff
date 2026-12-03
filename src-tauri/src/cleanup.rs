//! Branch cleanup: list local / remote branches with their last commit time and whether the
//! base branch (`master` / `main`) contains them (by history, or by content after a squash /
//! rebase merge, see cleanup_content.rs), and delete remote branches in bulk. What to offer and
//! protect is decided by the frontend (src/lib/branchCleanup.ts).

use std::collections::HashSet;
use std::path::Path;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::cleanup_content;
use crate::commands::{blocking, redact_credentials, CmdResult};
use crate::git;
use crate::validate as v;

/// Base branch names, in order of preference.
const BASE_NAMES: [&str; 2] = ["master", "main"];

/// Time the content check of one scan may take; branches left unchecked stay unmerged.
const CONTENT_BUDGET: Duration = Duration::from_secs(5);

/// How the base branch contains a branch.
#[derive(Serialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum MergeKind {
    /// The tip is reachable from the base (`--merged`).
    Ancestor,
    /// Only the changes are in the base (squash / rebase merge, cherry-pick).
    Content,
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CleanupBranch {
    /// "local" | "remote"
    pub kind: &'static str,
    /// "feat/x" | "origin/feat/x"
    pub name: String,
    pub full: String,
    /// A local branch's upstream (full ref, `refs/remotes/origin/feat/x`).
    pub upstream: Option<String>,
    /// A local branch whose configured upstream no longer exists (`[gone]` in `git branch -vv`):
    /// the remote branch was deleted, usually after its pull request was merged.
    pub gone: bool,
    pub remote: Option<String>,
    pub sha: String,
    /// Committer date of the tip (unix seconds).
    pub time: i64,
    /// None: not merged. Ancestor: the tip is reachable from the base branch (local or any
    /// remote's copy). Content: its changes are in the base: a local branch's in any copy of
    /// it, a remote branch's in the same remote's copy.
    pub merged: Option<MergeKind>,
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
    /// Where `git push` goes from the current branch (see `push_and_upstream`).
    pub push_remote: Option<String>,
    pub head_upstream: Option<String>,
    /// Every cleanable remote's branches are listed; else only `content_remotes`'.
    pub all_remotes: bool,
    /// The user's own remotes (push remote, SSH login = repository owner), whose branches are
    /// also compared by content. Other people's remotes never are.
    pub content_remotes: Vec<String>,
    /// The content check didn't finish for every branch (time budget, limits, old git):
    /// some branches merged that way may show as unmerged.
    pub content_incomplete: bool,
}

/// Never deleted on a remote, whatever the caller asks for (the frontend filters them too).
const PROTECTED: [&str; 3] = ["master", "main", "develop"];

const SCAN_FORMAT: &str =
    "--format=%(refname)%00%(objectname)%00%(committerdate:unix)%00%(upstream)%00%(upstream:track,nobracket)";

/// The configured remote a `refs/remotes/...` ref belongs to: the longest remote name that
/// prefixes it (remote names may contain `/`). None for refs of no configured remote.
fn remote_of<'a>(rest: &str, remotes: &'a [String]) -> Option<&'a String> {
    remotes
        .iter()
        .filter(|r| {
            rest.len() > r.len() && rest.starts_with(r.as_str()) && rest.as_bytes()[r.len()] == b'/'
        })
        .max_by_key(|r| r.len())
}

// A fetch pattern can name refs below this namespace, including through a broader wildcard.
fn overlaps_namespace(pattern: &str, namespace: &str) -> bool {
    pattern.starts_with(namespace)
        || pattern
            .split_once('*')
            .is_some_and(|(prefix, _)| namespace.starts_with(prefix))
}

/// Remotes whose remote-tracking refs map 1:1 onto their branches: the default fetch refspec
/// `refs/heads/*:refs/remotes/<r>/*`, and no other refspec writing under `refs/remotes/<r>/`
/// (e.g. `refs/pull/*:refs/remotes/<r>/pr/*`). Only then does `<r>/<x>` mean the remote's
/// `refs/heads/<x>`, so only their branches are offered and deleted.
/// `config` is `git config -z --get-regexp ^remote\..*\.fetch$` (`key\nvalue\0` per entry).
fn cleanable_remotes(config: &str, remotes: &[String]) -> Vec<String> {
    let mut specs: Vec<(String, String)> = Vec::new();
    for entry in config.split('\0').filter(|e| !e.is_empty()) {
        let Some((key, value)) = entry.split_once('\n') else {
            continue;
        };
        let Some(name) = key
            .strip_prefix("remote.")
            .and_then(|k| k.strip_suffix(".fetch"))
        else {
            continue;
        };
        specs.push((
            name.to_string(),
            value.trim().trim_start_matches('+').to_string(),
        ));
    }
    remotes
        .iter()
        .filter(|r| {
            let standard = format!("refs/heads/*:refs/remotes/{r}/*");
            let prefix = format!("refs/remotes/{r}/");
            let mut has_standard = false;
            for (name, spec) in &specs {
                if *spec == standard && name == *r {
                    has_standard = true;
                } else if (name == *r && spec.starts_with('^'))
                    || spec.split_once(':').is_some_and(|(src, dst)| {
                        overlaps_namespace(dst, &prefix)
                            || (name == *r
                                && (!src.starts_with("refs/")
                                    || overlaps_namespace(src, "refs/heads/")))
                    })
                {
                    return false;
                }
            }
            has_standard
        })
        .cloned()
        .collect()
}

/// Branches from `for-each-ref SCAN_FORMAT refs/heads refs/remotes` (merged = None).
/// Remote-tracking refs count only for `cleanable` remotes (see `cleanable_remotes`); the
/// longest matching name among `all` remotes decides which remote a ref belongs to.
/// Skips `<remote>/HEAD` and malformed lines.
fn parse_branches(out: &str, all: &[String], cleanable: &[String]) -> Vec<CleanupBranch> {
    out.lines()
        .filter_map(|line| {
            let f: Vec<&str> = line.split('\0').collect();
            if !(3..=5).contains(&f.len()) || f[1].is_empty() {
                return None;
            }
            let full = f[0];
            if full.contains(char::REPLACEMENT_CHARACTER) {
                return None;
            }
            let (kind, name, remote) = if let Some(n) = full.strip_prefix("refs/heads/") {
                ("local", n.to_string(), None)
            } else {
                let n = full.strip_prefix("refs/remotes/")?;
                let remote = remote_of(n, all).filter(|r| cleanable.contains(r))?;
                if &n[remote.len() + 1..] == "HEAD" {
                    return None;
                }
                ("remote", n.to_string(), Some(remote.clone()))
            };
            let upstream = f
                .get(3)
                .map(|u| u.trim())
                .filter(|u| {
                    kind == "local" && !u.is_empty() && !u.contains(char::REPLACEMENT_CHARACTER)
                })
                .map(str::to_string);
            let gone = upstream.is_some() && f.get(4).is_some_and(|t| t.trim() == "gone");
            Some(CleanupBranch {
                kind,
                name,
                full: full.to_string(),
                upstream,
                gone,
                remote,
                sha: f[1].to_string(),
                time: f[2].trim().parse().unwrap_or(0),
                merged: None,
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

fn remote_names(repo: &Path) -> CmdResult<Vec<String>> {
    Ok(git::run(repo, &["remote"])?
        .lines()
        .filter(|l| !l.is_empty())
        .map(String::from)
        .collect())
}

fn cleanable(repo: &Path, all: &[String]) -> Vec<String> {
    let config = git::try_run(
        repo,
        &["config", "-z", "--get-regexp", r"^remote\..*\.fetch$"],
    )
    .unwrap_or_default();
    cleanable_remotes(&config, all)
        .into_iter()
        .filter(|rm| v::remote(rm).is_ok() && !rm.contains(char::REPLACEMENT_CHARACTER))
        .filter(|rm| same_push_destination(repo, rm))
        .collect()
}

// Compare effective URLs (including Git rewrites) without logging either URL.
fn same_push_destination(repo: &Path, remote: &str) -> bool {
    let urls = |args: &[&str]| {
        git::exec(repo, args, None)
            .ok()
            .filter(|out| out.code == 0)
            .map(|out| out.stdout)
    };
    let Some(fetch) = urls(&["remote", "get-url", "--all", remote]) else {
        return false;
    };
    let Some(url) = fetch.strip_suffix(b"\n") else {
        return false;
    };
    !url.is_empty()
        && !url.contains(&b'\n')
        && urls(&["remote", "get-url", "--push", "--all", remote]).as_ref() == Some(&fetch)
}

/// Fetch the cleanable remotes (`all`), or only the user's own (see `own_remotes`).
pub(crate) fn fetch_for_cleanup(repo: &Path, all: bool) -> CmdResult<String> {
    let names = remote_names(repo)?;
    let mut list = cleanable(repo, &names);
    if !all {
        let (push_remote, _) = push_and_upstream(repo)?;
        list = own_remotes(repo, &names, &list, &push_remote);
    }
    for rm in list {
        let mapping = format!("+refs/heads/*:refs/remotes/{rm}/*");
        git::run(
            repo,
            &[
                "fetch",
                "--no-tags",
                "--no-prune-tags",
                "--no-recurse-submodules",
                "--prune",
                "--refmap=",
                &rm,
                &mapping,
            ],
        )
        .map_err(|e| redact_credentials(&e))?;
    }
    Ok(String::new())
}

/// Where `git push` goes from the current branch (`branch.<name>.pushRemote`,
/// `remote.pushDefault`, `branch.<name>.remote`), else `remote.pushDefault`; and the current
/// branch's upstream (full ref).
fn push_and_upstream(repo: &Path) -> CmdResult<(Option<String>, Option<String>)> {
    let heads = git::run(
        repo,
        &[
            "for-each-ref",
            "--format=%(HEAD)%00%(push:remotename)%00%(upstream)",
            "refs/heads",
        ],
    )?;
    let (push, upstream) = heads
        .lines()
        .find_map(|line| line.strip_prefix("*\0")?.split_once('\0'))
        .unwrap_or_default();
    let push_remote = Some(push.to_string())
        .filter(|s| !s.is_empty())
        .or_else(|| {
            git::try_run(repo, &["config", "--get", "remote.pushDefault"])
                .map(|s| s.trim_end_matches(['\r', '\n']).to_string())
        })
        .filter(|s| !s.is_empty());
    Ok((
        push_remote,
        Some(upstream.to_owned()).filter(|s| !s.is_empty()),
    ))
}

/// The user's own cleanable remotes: the push remote (else `origin`, else the only remote, like
/// `ownRemote` in src/lib/branchCleanup.ts) first, then those whose SSH login owns the
/// repository. Other people's remotes are never among them.
fn own_remotes(
    repo: &Path,
    all: &[String],
    cleanable: &[String],
    push_remote: &Option<String>,
) -> Vec<String> {
    let default_remote = match push_remote {
        Some(r) => Some(r.clone()),
        None if all.iter().any(|r| r == "origin") => Some("origin".to_string()),
        None if all.len() == 1 => all.first().cloned(),
        None => None,
    };
    let mut own: Vec<String> = default_remote
        .into_iter()
        .filter(|r| cleanable.contains(r))
        .collect();
    // Asking SSH who the user is only matters when there are other remotes.
    if cleanable.iter().any(|r| !own.contains(r)) {
        for r in crate::ssh::own_remotes(repo) {
            if cleanable.contains(&r) && !own.contains(&r) {
                own.push(r);
            }
        }
    }
    own
}

/// `include_remotes`: false lists local branches only (fetching failed). `all_remotes`: list
/// the branches of every cleanable remote; else only of the user's own remotes (needed for
/// their base branches and for the remote copies of local branches).
fn scan(repo: &Path, include_remotes: bool, all_remotes: bool) -> CmdResult<CleanupScan> {
    let all = remote_names(repo)?;
    let cleanable_list = if include_remotes {
        cleanable(repo, &all)
    } else {
        Vec::new()
    };
    let (push_remote, head_upstream) = push_and_upstream(repo)?;
    let own = own_remotes(repo, &all, &cleanable_list, &push_remote);
    let listed = if all_remotes {
        cleanable_list.clone()
    } else {
        own.clone()
    };
    let out = git::run(
        repo,
        &["for-each-ref", SCAN_FORMAT, "refs/heads", "refs/remotes"],
    )?;
    let mut branches = parse_branches(&out, &all, &listed);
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
        merged.extend(list.lines().map(str::to_string));
    }
    for b in &mut branches {
        if merged.contains(&b.full) {
            b.merged = Some(MergeKind::Ancestor);
        }
    }
    let content_incomplete = mark_content_merged(repo, &mut branches, &refs, &own);
    Ok(CleanupScan {
        base,
        base_refs: refs,
        remotes: all,
        head_upstream,
        push_remote,
        branches,
        all_remotes: all_remotes && include_remotes,
        content_remotes: own,
        content_incomplete,
    })
}

/// Mark the branches whose changes (not history) are in a base ref, comparing only with
/// `compare` remotes (in that order) and the local base. Remote branches are checked against
/// their own remote's base only (a fork having the change says nothing about another remote);
/// local ones against each of those bases. Returns whether the check was incomplete.
fn mark_content_merged(
    repo: &Path,
    branches: &mut [CleanupBranch],
    base_refs: &[String],
    compare: &[String],
) -> bool {
    let deadline = Instant::now() + CONTENT_BUDGET;
    let mut incomplete = false;
    let bases: Vec<(String, Option<String>)> = {
        let mut list: Vec<(String, Option<String>)> = branches
            .iter()
            .filter(|b| base_refs.contains(&b.full))
            .filter(|b| b.remote.as_ref().is_none_or(|r| compare.contains(r)))
            .map(|b| (b.sha.clone(), b.remote.clone()))
            .collect();
        // compare order, the local base last
        list.sort_by_key(|(_, remote)| match remote {
            Some(r) => compare.iter().position(|c| c == r).unwrap_or(usize::MAX),
            None => usize::MAX,
        });
        list
    };
    let mut checked: HashSet<(String, String)> = HashSet::new();
    for (base_sha, base_remote) in bases {
        let idx: Vec<usize> = branches
            .iter()
            .enumerate()
            .filter(|(_, b)| {
                b.merged.is_none()
                    && !base_refs.contains(&b.full)
                    && !checked.contains(&(base_sha.clone(), b.sha.clone()))
                    && match &base_remote {
                        Some(r) => b.kind == "local" || b.remote.as_ref() == Some(r),
                        None => b.kind == "local",
                    }
            })
            .map(|(i, _)| i)
            .collect();
        if idx.is_empty() {
            continue;
        }
        let tips: Vec<String> = idx.iter().map(|&i| branches[i].sha.clone()).collect();
        let d = cleanup_content::detect(repo, &base_sha, &tips, deadline);
        incomplete |= d.incomplete;
        for i in idx {
            let b = &mut branches[i];
            if d.found.contains(&b.sha) {
                b.merged = Some(MergeKind::Content);
            } else if !d.incomplete {
                checked.insert((base_sha.clone(), b.sha.clone()));
            }
        }
    }
    incomplete
}

#[tauri::command]
pub async fn cleanup_scan(
    repo: String,
    include_remotes: bool,
    all_remotes: Option<bool>,
) -> CmdResult<CleanupScan> {
    let all_remotes = all_remotes.unwrap_or(true);
    blocking(move || scan(&v::dir(&repo)?, include_remotes, all_remotes)).await
}

#[derive(Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct RemoteDelete {
    /// Branch name on the remote (without the `<remote>/` prefix).
    pub name: String,
    /// The tip the user reviewed: the remote branch is only deleted while it still points there.
    pub sha: String,
    /// Offered only because its changes are in the base (see `MergeKind::Content`): deleted
    /// only while the remote's base branch is still where the scan saw it.
    #[serde(default)]
    pub content: bool,
}

/// The remote's base branch as scanned.
#[derive(Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct RemoteBase {
    /// Branch name on the remote (`main`).
    pub name: String,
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

/// Where the remote's base branch is now (`git ls-remote`), None when that can't be told.
fn remote_base_now(repo: &Path, remote: &str, base: &str) -> Option<String> {
    let target = format!("refs/heads/{base}");
    let out = git::exec(repo, &["ls-remote", remote, &target], None).ok()?;
    if out.code != 0 {
        return None;
    }
    let text = out.stdout_str();
    let mut lines = text.lines().filter(|l| !l.is_empty());
    let (sha, name) = lines.next()?.split_once('\t')?;
    (name == target && lines.next().is_none()).then(|| sha.to_string())
}

fn delete_remote(
    repo: &Path,
    remote: &str,
    branches: &[RemoteDelete],
    base: Option<&RemoteBase>,
) -> CmdResult<Vec<DeleteResult>> {
    let rm = v::remote(remote)?;
    // `<remote>/<x>` must mean the remote's `refs/heads/<x>`, or the wrong branch could go.
    if !cleanable(repo, &remote_names(repo)?).contains(&rm) {
        return Err(format!(
            "远端 {rm} 无法安全地将已扫描的分支映射到推送目标，不能批量清理"
        ));
    }
    // Content-merged branches are justified by the base as scanned: if it moved since
    // (force-push, revert, deletion) or can't be read, they are kept.
    let base_ok = branches.iter().any(|b| b.content)
        && base.is_some_and(|b| {
            v::refspec_part(&b.name).is_ok()
                && v::sha(&b.sha).is_ok()
                && remote_base_now(repo, &rm, &b.name).is_some_and(|now| now == b.sha)
        });
    let mut results = Vec::with_capacity(branches.len());
    let mut checked = Vec::with_capacity(branches.len());
    for (index, b) in branches.iter().enumerate() {
        // These names always appear inside a fully qualified destination ref. Git permits
        // names such as "+release" here even though a standalone refspec cannot use them.
        let name = v::refspec_part(&b.name).or_else(|error| {
            if b.name.len() <= 1024
                && git::try_run(
                    repo,
                    &["check-ref-format", &format!("refs/heads/{}", b.name)],
                )
                .is_some()
            {
                Ok(b.name.clone())
            } else {
                Err(error)
            }
        })?;
        let sha = v::sha(&b.sha)?;
        if PROTECTED.contains(&name.as_str()) {
            results.push((
                index,
                DeleteResult {
                    name,
                    ok: false,
                    message: Some("受保护分支，未删除".into()),
                },
            ));
        } else if b.content && !base_ok {
            results.push((
                index,
                DeleteResult {
                    name,
                    ok: false,
                    message: Some("基准分支在扫描后发生了变化，未删除，请重新检查".into()),
                },
            ));
        } else {
            checked.push((index, name, sha));
        }
    }
    let mut remaining = checked.as_slice();
    while !remaining.is_empty() {
        let (chunk, rest) = remaining.split_at(remaining.len().min(PUSH_CHUNK));
        // `--force-with-lease=<ref>:<sha>`: a branch someone pushed to since the scan is
        // rejected ("stale info") instead of deleted. Full refs: a same-named tag is never hit.
        let leases: Vec<String> = chunk
            .iter()
            .map(|(_, n, sha)| format!("--force-with-lease=refs/heads/{n}:{sha}"))
            .collect();
        let specs: Vec<String> = chunk
            .iter()
            .map(|(_, n, _)| format!(":refs/heads/{n}"))
            .collect();
        let mut args: Vec<&str> = vec!["push", "--porcelain"];
        args.extend(leases.iter().map(String::as_str));
        args.push(&rm);
        args.extend(specs.iter().map(String::as_str));
        let out = match git::exec(repo, &args, None) {
            Ok(out) => out,
            Err(error) => {
                let message = redact_credentials(&error);
                results.extend(remaining.iter().map(|(index, name, _)| {
                    (
                        *index,
                        DeleteResult {
                            name: name.clone(),
                            ok: false,
                            message: Some(message.clone()),
                        },
                    )
                }));
                break;
            }
        };
        remaining = rest;
        let names: Vec<String> = chunk.iter().map(|(_, n, _)| n.clone()).collect();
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
        results.extend(chunk.iter().map(|(index, _, _)| *index).zip(chunk_results));
    }
    results.sort_by_key(|(index, _)| *index);
    Ok(results.into_iter().map(|(_, result)| result).collect())
}

/// Delete branches of one remote (`git push --porcelain --force-with-lease=… <remote> :refs/heads/<name>…`).
/// One result per branch in request order. Invalid requests are rejected before pushing.
/// `base`: the remote's base branch as scanned, required by `content` branches.
#[tauri::command]
pub async fn delete_remote_branches(
    repo: String,
    remote: String,
    branches: Vec<RemoteDelete>,
    base: Option<RemoteBase>,
) -> CmdResult<Vec<DeleteResult>> {
    blocking(move || {
        let _tx = git::try_enter_git_op()?;
        delete_remote(&v::dir(&repo)?, &remote, &branches, base.as_ref())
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
        let b = parse_branches(out, &remotes(), &remotes());
        let names: Vec<&str> = b.iter().map(|b| b.name.as_str()).collect();
        assert_eq!(
            names,
            ["master", "feat/x", "origin/feat/x", "team/fork/old"]
        );
        assert_eq!(b[1].time, 1600000000);
        assert_eq!(b[2].remote.as_deref(), Some("origin"));
        assert_eq!(b[3].remote.as_deref(), Some("team/fork"));
        assert_eq!(b[0].kind, "local");
        assert!(b.iter().all(|b| !b.gone));
    }

    #[test]
    fn marks_local_branches_whose_upstream_is_gone() {
        let out = "refs/heads/a\x00a\x001\x00refs/remotes/origin/a\x00gone\n\
                   refs/heads/b\x00b\x001\x00refs/remotes/origin/b\x00ahead 1\n\
                   refs/heads/c\x00c\x001\x00refs/remotes/origin/c\x00\n\
                   refs/heads/d\x00d\x001\x00\x00\n\
                   refs/remotes/origin/b\x00b\x001\x00\x00\n";
        let branches = parse_branches(out, &remotes(), &remotes());
        let gone: Vec<(&str, bool)> = branches.iter().map(|b| (b.name.as_str(), b.gone)).collect();
        assert_eq!(
            gone,
            [
                ("a", true),
                ("b", false),
                ("c", false),
                ("d", false),
                ("origin/b", false)
            ]
        );
    }

    #[test]
    fn base_prefers_master_and_collects_remote_copies() {
        let out = "refs/heads/main\x00a\x001\nrefs/remotes/origin/master\x00b\x001\nrefs/remotes/team/fork/master\x00c\x001\nrefs/remotes/origin/xmaster\x00d\x001\n";
        let (base, refs) = base_refs(&parse_branches(out, &remotes(), &remotes()));
        assert_eq!(base.as_deref(), Some("master"));
        assert_eq!(
            refs,
            [
                "refs/remotes/origin/master",
                "refs/remotes/team/fork/master"
            ]
        );
        let (base, refs) = base_refs(&parse_branches(
            "refs/heads/main\x00a\x001\n",
            &remotes(),
            &remotes(),
        ));
        assert_eq!(base.as_deref(), Some("main"));
        assert_eq!(refs, ["refs/heads/main"]);
        assert_eq!(
            base_refs(&parse_branches(
                "refs/heads/dev\x00a\x001\n",
                &remotes(),
                &remotes()
            ))
            .0,
            None
        );
    }

    #[test]
    fn only_remotes_with_the_default_fetch_mapping_are_cleanable() {
        let all: Vec<String> = ["origin", "fork", "mirror", "single", "gone"]
            .map(String::from)
            .to_vec();
        let config = "remote.origin.fetch\n+refs/heads/*:refs/remotes/origin/*\x00\
                      remote.fork.fetch\nrefs/heads/*:refs/remotes/fork/*\x00\
                      remote.fork.fetch\n+refs/pull/*/head:refs/remotes/fork/pr/*\x00\
                      remote.mirror.fetch\n+refs/heads/*:refs/remotes/mirror/team/*\x00\
                      remote.single.fetch\n+refs/heads/main:refs/remotes/single/main\x00";
        assert_eq!(cleanable_remotes(config, &all), ["origin"]);
        for extra in [
            "remote.origin.fetch\n^refs/heads/private/*",
            "remote.mirror.fetch\n+refs/*:refs/*",
        ] {
            assert!(cleanable_remotes(&format!("{config}{extra}\0"), &all).is_empty());
        }
        // refs of a remote that isn't cleanable (or isn't configured) are left out
        let out = "refs/remotes/origin/a\x00x\x001\nrefs/remotes/fork/pr/1\x00y\x001\nrefs/remotes/stale/b\x00z\x001\n";
        let names: Vec<String> = parse_branches(out, &all, &cleanable_remotes(config, &all))
            .into_iter()
            .map(|b| b.name)
            .collect();
        assert_eq!(names, ["origin/a"]);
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
