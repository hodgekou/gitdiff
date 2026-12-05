//! Branch and worktree cleanup: list local / remote branches with their last commit time and
//! whether the one chosen base branch (a remote's default branch, else the local `master` /
//! `main`) contains them (by history, or by content after a squash / rebase merge, see
//! cleanup_content.rs), check the linked worktrees, and delete remote branches in bulk. What to
//! offer and protect is decided by the frontend (src/lib/branchCleanup.ts).

use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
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

/// A branch that can serve as the base: the local `master` / `main`, or one remote's default
/// branch (`refs/remotes/<r>/HEAD`, else its `master`, else its `main`).
#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct BaseCandidate {
    /// `refs/heads/master`, `refs/remotes/upstream/master`
    pub full: String,
    /// Branch name without the remote (`master`).
    pub name: String,
    /// None: the local branch.
    pub remote: Option<String>,
    pub sha: String,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct CleanupScan {
    /// Branch name of the base (`master`), None when no candidate exists.
    pub base: Option<String>,
    /// The base the branches were compared with: the one asked for, else `auto_base`.
    pub base_ref: Option<BaseCandidate>,
    /// Every candidate: the local ones first, then one per remote in `git remote` order.
    pub base_candidates: Vec<BaseCandidate>,
    /// Full ref picked when none is asked for (see `auto_base`).
    pub auto_base: Option<String>,
    /// remote → its default branch (`refs/remotes/<r>/HEAD`), for the remotes that have one.
    pub remote_defaults: BTreeMap<String, String>,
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

/// Never deleted on a remote, whatever the caller asks for; nor is the remote's default branch
/// or the base. The frontend protects the same (`isSystemProtected` in src/lib/branchCleanup.ts).
const PROTECTED: [&str; 2] = ["master", "main"];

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

/// Every remote's default branch: where `refs/remotes/<r>/HEAD` points (`origin/HEAD` →
/// `master`), for the remotes that have one.
fn remote_defaults(repo: &Path, all: &[String]) -> BTreeMap<String, String> {
    let out = git::try_run(
        repo,
        &[
            "for-each-ref",
            "--format=%(refname)%00%(symref)",
            "refs/remotes",
        ],
    )
    .unwrap_or_default();
    let mut map = BTreeMap::new();
    for line in out.lines() {
        let Some((name, target)) = line.split_once('\0') else {
            continue;
        };
        let Some(rest) = name.strip_prefix("refs/remotes/") else {
            continue;
        };
        let Some(r) = remote_of(rest, all) else {
            continue;
        };
        if rest.len() != r.len() + 5 || !rest.ends_with("/HEAD") {
            continue;
        }
        if let Some(branch) = target
            .strip_prefix("refs/remotes/")
            .and_then(|t| t.strip_prefix(r.as_str()))
            .and_then(|t| t.strip_prefix('/'))
            .filter(|t| !t.is_empty())
        {
            map.insert(r.clone(), branch.to_string());
        }
    }
    map
}

/// Base candidates from `for-each-ref SCAN_FORMAT refs/heads refs/remotes` (every remote, not
/// only cleanable ones: the base may be read from a remote that is never cleaned up): the local
/// `master` / `main`, then per remote (in `all` order) its default branch, else `master`, else
/// `main`.
fn base_candidates(
    out: &str,
    all: &[String],
    defaults: &BTreeMap<String, String>,
) -> Vec<BaseCandidate> {
    let shas: HashMap<&str, &str> = out
        .lines()
        .filter_map(|l| {
            let mut f = l.split('\0');
            let full = f.next()?;
            let sha = f.next().filter(|s| !s.is_empty())?;
            Some((full, sha))
        })
        .collect();
    let mut list = Vec::new();
    for name in BASE_NAMES {
        let full = format!("refs/heads/{name}");
        if let Some(sha) = shas.get(full.as_str()) {
            list.push(BaseCandidate {
                full,
                name: name.to_string(),
                remote: None,
                sha: sha.to_string(),
            });
        }
    }
    for r in all {
        let names = defaults
            .get(r)
            .map(String::as_str)
            .into_iter()
            .chain(BASE_NAMES);
        for name in names {
            let full = format!("refs/remotes/{r}/{name}");
            // `refs/remotes/a/b/master` may belong to remote `a/b`, not `a`
            let owner = remote_of(&full["refs/remotes/".len()..], all);
            if let (Some(sha), Some(owner)) = (shas.get(full.as_str()), owner) {
                if owner == r {
                    list.push(BaseCandidate {
                        full,
                        name: name.to_string(),
                        remote: Some(r.clone()),
                        sha: sha.to_string(),
                    });
                    break;
                }
            }
        }
    }
    list
}

/// The base used when none is asked for: the first remote in `gh`'s order that has a
/// candidate (the `gh repo set-default` one, `upstream`, `github`, `origin`, then the rest),
/// else the local `master`, else the local `main`.
/// Remotes the base is picked from automatically, in order: the one `gh repo set-default` chose,
/// then `upstream`, `github`, `origin`. Any other remote (an `archive`, a colleague's fork) is
/// used only when chosen by hand.
fn base_remotes(all: &[String], resolved: Option<&str>) -> Vec<String> {
    crate::pr::remote_order(all, resolved)
        .into_iter()
        .filter(|r| {
            Some(r.as_str()) == resolved || ["upstream", "github", "origin"].contains(&r.as_str())
        })
        .collect()
}

fn auto_base(
    candidates: &[BaseCandidate],
    all: &[String],
    resolved: Option<&str>,
) -> Option<String> {
    base_remotes(all, resolved)
        .iter()
        .find_map(|r| candidates.iter().find(|c| c.remote.as_ref() == Some(r)))
        .or_else(|| candidates.iter().find(|c| c.remote.is_none()))
        .map(|c| c.full.clone())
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

/// The remote `gh repo set-default` chose, if any.
fn gh_resolved(repo: &Path) -> Option<String> {
    git::try_run(
        repo,
        &["config", "--get-regexp", r"^remote\..*\.gh-resolved$"],
    )
    .and_then(|c| crate::pr::parse_gh_resolved(&c))
}

/// What `fetch_for_cleanup` returns when everything but the base's remote was fetched.
pub(crate) const BASE_STALE: &str = "base-stale";

/// Fetch the cleanable remotes (`all`), or only the user's own (see `own_remotes`), then bring
/// the base up to date (`refresh_base`). Returns BASE_STALE when only the latter failed.
pub(crate) fn fetch_for_cleanup(repo: &Path, all: bool, base: Option<&str>) -> CmdResult<String> {
    let names = remote_names(repo)?;
    let mut list = cleanable(repo, &names);
    if !all {
        let (push_remote, _) = push_and_upstream(repo)?;
        list = own_remotes(repo, &names, &list, &push_remote);
    }
    for rm in &list {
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
                rm,
                &mapping,
            ],
        )
        .map_err(|e| redact_credentials(&e))?;
    }
    Ok(match refresh_base(repo, &names, &list, base) {
        Ok(()) => String::new(),
        Err(()) => BASE_STALE.to_string(),
    })
}

/// Bring the base up to date on the remotes the scan picks it from: the one asked for (`base`, a
/// full ref; a local one needs nothing), else the automatic order, stopping at the first that has
/// a base (as `scan` does). A remote not fetched above (a read-only `upstream`) is fetched into
/// `refs/remotes/<remote>/*` only, whatever its own refspecs map (one could force-update a local
/// branch), and without pruning (`fetch.prune` would drop refs its other refspecs put there).
/// Then the remote says which branch is its default and whether its master / main (and the
/// branch asked for) still exist: the default is recorded as `refs/remotes/<remote>/HEAD`, and
/// the tracking ref of one that is gone is removed, so a retired master is never taken for the
/// base. An unreachable remote (a stale `upstream` URL) must not stop the cleanup of the user's
/// own remotes: Err, and the dialog says the base may be out of date.
fn refresh_base(
    repo: &Path,
    names: &[String],
    fetched: &[String],
    base: Option<&str>,
) -> Result<(), ()> {
    let (remotes, wanted): (Vec<String>, Option<String>) =
        match base.and_then(|b| b.strip_prefix("refs/remotes/")) {
            Some(rest) => match remote_of(rest, names) {
                Some(r) => (vec![r.clone()], Some(rest[r.len() + 1..].to_string())),
                None => return Ok(()),
            },
            None if base.is_some_and(|b| b.starts_with("refs/heads/")) => return Ok(()),
            None => (base_remotes(names, gh_resolved(repo).as_deref()), None),
        };
    for rm in remotes {
        let rm = v::remote(&rm).map_err(|_| ())?;
        if !fetched.contains(&rm) {
            let mapping = format!("+refs/heads/*:refs/remotes/{rm}/*");
            git::run(
                repo,
                &[
                    "fetch",
                    "--no-tags",
                    "--no-prune",
                    "--no-recurse-submodules",
                    "--no-write-fetch-head",
                    "--refmap=",
                    &rm,
                    &mapping,
                ],
            )
            .map_err(|_| ())?;
        }
        let mut check: Vec<String> = PROTECTED.iter().map(|n| n.to_string()).collect();
        if let Some(w) = wanted.as_ref().filter(|w| v::refspec_part(w).is_ok()) {
            if !check.contains(w) {
                check.push(w.clone());
            }
        }
        let mut args = vec![
            "ls-remote".to_string(),
            "--symref".into(),
            rm.clone(),
            "HEAD".into(),
        ];
        args.extend(check.iter().map(|n| format!("refs/heads/{n}")));
        let args: Vec<&str> = args.iter().map(String::as_str).collect();
        let out = git::exec(repo, &args, None).map_err(|_| ())?;
        if out.code != 0 {
            return Err(());
        }
        let (default, present) = parse_ls_remote_heads(&out.stdout_str());
        for n in &check {
            let tracking = format!("refs/remotes/{rm}/{n}");
            if !present.contains(n)
                && git::try_run(repo, &["rev-parse", "-q", "--verify", &tracking]).is_some()
            {
                let _ = git::run(repo, &["update-ref", "-d", &tracking]);
            }
        }
        if let Some(d) = default.as_deref().filter(|d| v::refspec_part(d).is_ok()) {
            let target = format!("refs/remotes/{rm}/{d}");
            if git::try_run(repo, &["rev-parse", "-q", "--verify", &target]).is_some() {
                let head = format!("refs/remotes/{rm}/HEAD");
                let _ = git::run(repo, &["symbolic-ref", &head, &target]);
            }
        }
        // the scan takes the first remote with a base: so does this
        if wanted.is_some() || default.is_some() || !present.is_empty() {
            break;
        }
    }
    Ok(())
}

/// The default branch and the branches listed by `git ls-remote --symref <remote> HEAD refs/heads/…`.
fn parse_ls_remote_heads(text: &str) -> (Option<String>, Vec<String>) {
    let default = parse_symref_head(text);
    let present = text
        .lines()
        .filter_map(|l| l.split_once('\t'))
        .filter_map(|(_, r)| r.strip_prefix("refs/heads/"))
        .map(String::from)
        .collect();
    (default, present)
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
/// the remote copies of local branches). `base`: the full ref of the base asked for (one of
/// the candidates), None or unknown = automatic (see `auto_base`).
fn scan(
    repo: &Path,
    include_remotes: bool,
    all_remotes: bool,
    base: Option<&str>,
) -> CmdResult<CleanupScan> {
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
    // `[gone]` is only known for upstreams on remotes just fetched (with `--prune`): a stale
    // tracking ref of another remote says nothing about the branch on that remote.
    for b in &mut branches {
        if b.gone {
            let remote = b
                .upstream
                .as_deref()
                .and_then(|u| u.strip_prefix("refs/remotes/"))
                .and_then(|u| remote_of(u, &all));
            b.gone = remote.is_some_and(|r| listed.contains(r));
        }
    }
    let defaults = remote_defaults(repo, &all);
    let candidates = base_candidates(&out, &all, &defaults);
    let auto = auto_base(&candidates, &all, gh_resolved(repo).as_deref());
    let chosen = base
        .and_then(|b| candidates.iter().find(|c| c.full == b))
        .or_else(|| {
            auto.as_ref()
                .and_then(|a| candidates.iter().find(|c| &c.full == a))
        })
        .cloned();
    let mut content_incomplete = false;
    if let Some(c) = &chosen {
        let list = git::run(
            repo,
            &[
                "for-each-ref",
                &format!("--merged={}", c.sha),
                "--format=%(refname)",
                "refs/heads",
                "refs/remotes",
            ],
        )?;
        let merged: std::collections::HashSet<&str> = list.lines().collect();
        for b in &mut branches {
            if merged.contains(b.full.as_str()) {
                b.merged = Some(MergeKind::Ancestor);
            }
        }
        content_incomplete = mark_content_merged(repo, &mut branches, c, &own);
    }
    Ok(CleanupScan {
        base: chosen.as_ref().map(|c| c.name.clone()),
        base_ref: chosen,
        base_candidates: candidates,
        auto_base: auto,
        remote_defaults: defaults,
        remotes: all,
        head_upstream,
        push_remote,
        branches,
        all_remotes: all_remotes && include_remotes,
        content_remotes: own,
        content_incomplete,
    })
}

/// Mark the branches whose changes (not history) are in `base`: local branches, and the
/// branches of the user's own remotes (`compare`) when the base is a remote's (a local base
/// says nothing about what any remote has; other people's remotes are never compared).
/// Returns whether the check was incomplete.
fn mark_content_merged(
    repo: &Path,
    branches: &mut [CleanupBranch],
    base: &BaseCandidate,
    compare: &[String],
) -> bool {
    let deadline = Instant::now() + CONTENT_BUDGET;
    let idx: Vec<usize> = branches
        .iter()
        .enumerate()
        .filter(|(_, b)| {
            b.merged.is_none()
                && b.full != base.full
                && match &b.remote {
                    None => true,
                    Some(r) => base.remote.is_some() && compare.contains(r),
                }
        })
        .map(|(i, _)| i)
        .collect();
    if idx.is_empty() {
        return false;
    }
    let mut tips: Vec<String> = idx.iter().map(|&i| branches[i].sha.clone()).collect();
    tips.sort();
    tips.dedup();
    let d = cleanup_content::detect(repo, &base.sha, &tips, deadline);
    for i in idx {
        if d.found.contains(&branches[i].sha) {
            branches[i].merged = Some(MergeKind::Content);
        }
    }
    d.incomplete
}

#[tauri::command]
pub async fn cleanup_scan(
    repo: String,
    include_remotes: bool,
    all_remotes: Option<bool>,
    base: Option<String>,
) -> CmdResult<CleanupScan> {
    let all_remotes = all_remotes.unwrap_or(true);
    blocking(move || {
        scan(
            &v::dir(&repo)?,
            include_remotes,
            all_remotes,
            base.as_deref(),
        )
    })
    .await
}

#[derive(Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct RemoteDelete {
    /// Branch name on the remote (without the `<remote>/` prefix).
    pub name: String,
    /// The tip the user reviewed: the remote branch is only deleted while it still points there.
    pub sha: String,
    /// Offered only because its changes are in the base (see `MergeKind::Content`): deleted
    /// only while the base branch is still where the scan saw it, on its own remote.
    #[serde(default)]
    pub content: bool,
}

/// The base branch as scanned.
#[derive(Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct RemoteBase {
    /// The remote it is on (`upstream`, may differ from the one deleted from); None: the local
    /// branch, which never justifies deleting a remote branch by content.
    #[serde(default)]
    pub remote: Option<String>,
    /// Branch name on that remote (`main`).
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
/// The branch the remote's HEAD points at, read from the remote (None: it has none); Err when
/// the remote can't be read.
fn remote_head_now(repo: &Path, remote: &str) -> Result<Option<String>, ()> {
    let out = git::exec(repo, &["ls-remote", "--symref", remote, "HEAD"], None).map_err(|_| ())?;
    if out.code != 0 {
        return Err(());
    }
    Ok(parse_symref_head(&out.stdout_str()))
}

/// `ref: refs/heads/<name>\tHEAD` from `git ls-remote --symref <remote> HEAD`.
fn parse_symref_head(text: &str) -> Option<String> {
    text.lines().find_map(|l| {
        l.strip_prefix("ref: refs/heads/")?
            .strip_suffix("\tHEAD")
            .filter(|n| !n.is_empty())
            .map(String::from)
    })
}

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
    let names = remote_names(repo)?;
    // `<remote>/<x>` must mean the remote's `refs/heads/<x>`, or the wrong branch could go.
    if !cleanable(repo, &names).contains(&rm) {
        return Err(format!(
            "远端 {rm} 无法安全地将已扫描的分支映射到推送目标，不能批量清理"
        ));
    }
    // Content-merged branches are justified by the base as scanned, read again from the remote
    // it is on: if it moved since (force-push, revert, deletion) or can't be read, they are kept.
    let base_ok = branches.iter().any(|b| b.content)
        && base.is_some_and(|b| {
            b.remote.as_deref().is_some_and(|br| {
                v::remote(br).is_ok_and(|br| names.contains(&br))
                    && v::refspec_part(&b.name).is_ok()
                    && v::sha(&b.sha).is_ok()
                    && remote_base_now(repo, br, &b.name).is_some_and(|now| now == b.sha)
            })
        });
    // The remote's own default branch and the base are never deleted either.
    // The default as last fetched, and as the remote says now (it may have changed since, or
    // never been recorded); the push fails anyway when the remote can't be reached.
    let default = remote_defaults(repo, &names).remove(&rm);
    // unknown (the remote can't be read now): nothing is deleted there
    let live_default = remote_head_now(repo, &rm)
        .map_err(|_| format!("无法读取远端 {rm} 的默认分支，未删除任何分支"))?;
    let protected = |name: &str| {
        PROTECTED.contains(&name)
            || default.as_deref() == Some(name)
            || live_default.as_deref() == Some(name)
            || base.is_some_and(|b| b.name == name)
    };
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
        if protected(&name) {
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
/// `base`: the base branch as scanned, required by `content` branches.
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

/// A worktree as bulk cleanup sees it (`WorktreeCheck` in src/api/git.ts).
#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeCheck {
    pub path: String,
    pub head: Option<String>,
    pub branch: Option<String>,
    pub bare: bool,
    pub locked: bool,
    pub lock_reason: Option<String>,
    pub prunable: bool,
    pub is_main: bool,
    pub is_current: bool,
    /// Committer date of HEAD (unix seconds), 0 when unknown.
    pub time: i64,
    /// HEAD is reachable from the base asked for.
    pub merged: bool,
    /// "clean", "dirty" (`changes` entries), "op" (`op` in progress), "submodule",
    /// "unknown" (couldn't be checked in time), or "unchecked" (never removable: main, current,
    /// bare, locked, missing).
    pub state: &'static str,
    pub changes: usize,
    pub op: Option<&'static str>,
}

/// Time one worktree's checks may take; past it the worktree counts as "unknown".
const WORKTREE_BUDGET: Duration = Duration::from_secs(8);
/// Worktrees checked at once.
const WORKTREE_PARALLEL: usize = 4;
/// `git status` output kept per worktree; more means "dirty" all the same.
const STATUS_MAX: usize = 1 << 20;

/// Entries of `git status --porcelain=v1 -z` (a rename / copy carries a second path).
fn count_status(out: &[u8]) -> usize {
    let mut n = 0;
    let mut fields = out.split(|&c| c == 0).filter(|f| !f.is_empty());
    while let Some(f) = fields.next() {
        n += 1;
        if matches!(f.first(), Some(b'R' | b'C')) {
            fields.next();
        }
    }
    n
}

/// True when `git worktree remove` would refuse for submodules: the worktree's git dir has
/// `modules`, or a gitlink of its index is checked out (has a `.git`).
fn has_submodules(dir: &Path, gd: &Path) -> bool {
    if gd.join("modules").is_dir() {
        return true;
    }
    if !dir.join(".gitmodules").exists() {
        return false;
    }
    let Some(out) = git::try_run(dir, &["ls-files", "--stage", "-z"]) else {
        return true;
    };
    out.split('\0').any(|e| {
        e.strip_prefix("160000 ")
            .and_then(|r| r.split_once('\t'))
            .is_some_and(|(_, path)| dir.join(path).join(".git").exists())
    })
}

/// Files `git status` doesn't look at: marked assume-unchanged (any change goes unseen), or
/// skip-worktree and present on disk (a sparse checkout leaves them out; one that is there may
/// hold changes). None: the index can't be read.
fn hidden_files(dir: &Path) -> Option<bool> {
    let out = git::try_run(dir, &["ls-files", "-v", "-z"])?;
    Some(out.split('\0').any(|e| {
        let Some((tag, path)) = e.split_once(' ') else {
            return false;
        };
        let assumed = tag.len() == 1 && tag.chars().all(|c| c.is_ascii_lowercase());
        assumed || (tag == "S" && dir.join(path).symlink_metadata().is_ok())
    }))
}

/// (state, changed entries, operation in progress)
pub(crate) type WorktreeState = (&'static str, usize, Option<&'static str>);

/// State of one removable worktree: in-progress operation, submodules, then `git status`
/// (untracked files always listed, whatever `status.showUntrackedFiles` says).
pub(crate) fn check_worktree(dir: &Path) -> WorktreeState {
    let deadline = Instant::now() + WORKTREE_BUDGET;
    let Some(gd) = git::try_run(dir, &["rev-parse", "--absolute-git-dir"])
        .map(|s| PathBuf::from(s.trim_end_matches(['\r', '\n'])))
    else {
        return ("unknown", 0, None);
    };
    if let Some(op) = crate::commands::operation_in_progress(dir, &gd) {
        return ("op", 0, Some(op));
    }
    if has_submodules(dir, &gd) {
        return ("submodule", 0, None);
    }
    match hidden_files(dir) {
        Some(false) => {}
        Some(true) => return ("hidden", 0, None),
        None => return ("unknown", 0, None),
    }
    let status: &[&str] = &[
        "--no-optional-locks",
        "status",
        "--porcelain=v1",
        "-z",
        "--untracked-files=all",
        "--ignore-submodules=none",
    ];
    match git::pipeline(dir, &[status], b"", deadline, STATUS_MAX) {
        Ok(git::Piped::Done(out)) if out.code == 0 => match count_status(&out.stdout) {
            0 => ("clean", 0, None),
            n => ("dirty", n, None),
        },
        // too many to count: dirty, number unknown (0)
        Ok(git::Piped::Truncated) => ("dirty", 0, None),
        _ => ("unknown", 0, None),
    }
}

fn worktree_checks(repo: &Path, base: Option<&str>) -> CmdResult<Vec<WorktreeCheck>> {
    let list = crate::commands::list_worktrees(repo)?;
    let base = base.map(v::sha).transpose()?;
    let heads: Vec<&str> = {
        // an unborn worktree lists an all-zero HEAD: no commit to read
        let mut h: Vec<&str> = list
            .iter()
            .filter_map(|w| w.head.as_deref())
            .filter(|h| h.bytes().any(|b| b != b'0'))
            .collect();
        h.sort_unstable();
        h.dedup();
        h
    };
    let mut times: HashMap<String, i64> = HashMap::new();
    if !heads.is_empty() {
        // one commit that can't be read must not lose every other one's time
        let mut args = vec![
            "log",
            "--no-walk=unsorted",
            "--ignore-missing",
            "--no-show-signature",
            "--format=%H %ct",
        ];
        args.extend(heads.iter().copied());
        for line in git::try_run(repo, &args).unwrap_or_default().lines() {
            if let Some((sha, t)) = line.split_once(' ') {
                times.insert(sha.to_string(), t.trim().parse().unwrap_or(0));
            }
        }
    }
    let merged = |head: &str| {
        base.as_deref().is_some_and(|b| {
            git::exec(repo, &["merge-base", "--is-ancestor", head, b], None)
                .is_ok_and(|o| o.code == 0)
        })
    };
    let removable = |w: &crate::commands::WorktreeInfo| {
        !w.is_main && !w.is_current && !w.bare && !w.locked && !w.prunable && w.head.is_some()
    };
    let todo: Vec<usize> = (0..list.len()).filter(|&i| removable(&list[i])).collect();
    let mut states: HashMap<usize, WorktreeState> = HashMap::new();
    for chunk in todo.chunks(WORKTREE_PARALLEL) {
        let done: Vec<(usize, WorktreeState)> = std::thread::scope(|sc| {
            let jobs: Vec<_> = chunk
                .iter()
                .map(|&i| {
                    let dir = PathBuf::from(&list[i].path);
                    (i, sc.spawn(move || check_worktree(&dir)))
                })
                .collect();
            jobs.into_iter()
                .map(|(i, j)| (i, j.join().unwrap_or(("unknown", 0, None))))
                .collect()
        });
        states.extend(done);
    }
    Ok(list
        .iter()
        .enumerate()
        .map(|(i, w)| {
            let (state, changes, op) = states.get(&i).copied().unwrap_or(("unchecked", 0, None));
            let head = w.head.clone();
            WorktreeCheck {
                path: w.path.clone(),
                time: head
                    .as_ref()
                    .and_then(|h| times.get(h))
                    .copied()
                    .unwrap_or(0),
                merged: head.as_deref().is_some_and(merged),
                head,
                branch: w.branch.clone(),
                bare: w.bare,
                locked: w.locked,
                lock_reason: w.lock_reason.clone(),
                prunable: w.prunable,
                is_main: w.is_main,
                is_current: w.is_current,
                state,
                changes,
                op,
            }
        })
        .collect())
}

/// Every worktree of `repo`'s repository with what bulk cleanup needs to know: whether it can
/// be removed without losing anything (`state`), and whether its HEAD is in `base` (a sha).
#[tauri::command]
pub async fn cleanup_worktrees(
    repo: String,
    base: Option<String>,
) -> CmdResult<Vec<WorktreeCheck>> {
    blocking(move || worktree_checks(&v::dir(&repo)?, base.as_deref())).await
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
    fn parses_the_remote_head_symref() {
        assert_eq!(
            parse_symref_head("ref: refs/heads/release\tHEAD\n0123abcd\tHEAD\n").as_deref(),
            Some("release")
        );
        assert_eq!(parse_symref_head("0123abcd\tHEAD\n"), None);
        assert_eq!(parse_symref_head(""), None);
    }

    #[test]
    fn base_candidates_one_per_remote_and_the_auto_pick_follows_gh() {
        let all: Vec<String> = ["origin", "team/fork", "upstream", "team"]
            .map(String::from)
            .to_vec();
        let out = "refs/heads/main\x00a\x001\n\
                   refs/heads/master\x00b\x001\n\
                   refs/remotes/origin/master\x00c\x001\n\
                   refs/remotes/origin/xmaster\x00d\x001\n\
                   refs/remotes/team/fork/master\x00e\x001\n\
                   refs/remotes/upstream/main\x00f\x001\n\
                   refs/remotes/upstream/trunk\x00g\x001\n";
        let mut defaults = BTreeMap::new();
        defaults.insert("upstream".to_string(), "trunk".to_string());
        let c = base_candidates(out, &all, &defaults);
        let view: Vec<(&str, Option<&str>, &str)> = c
            .iter()
            .map(|c| (c.full.as_str(), c.remote.as_deref(), c.sha.as_str()))
            .collect();
        // master before main locally; a remote's HEAD wins over its master / main; `team` has
        // no branch of its own (`team/fork/master` belongs to `team/fork`)
        assert_eq!(
            view,
            [
                ("refs/heads/master", None, "b"),
                ("refs/heads/main", None, "a"),
                ("refs/remotes/origin/master", Some("origin"), "c"),
                ("refs/remotes/team/fork/master", Some("team/fork"), "e"),
                ("refs/remotes/upstream/trunk", Some("upstream"), "g"),
            ]
        );
        // upstream before origin; `gh repo set-default` before both
        assert_eq!(
            auto_base(&c, &all, None).as_deref(),
            Some("refs/remotes/upstream/trunk")
        );
        assert_eq!(
            auto_base(&c, &all, Some("team/fork")).as_deref(),
            Some("refs/remotes/team/fork/master")
        );
        // any other remote only by hand: the local master before `team/fork`
        let fork_only: Vec<BaseCandidate> = c
            .iter()
            .filter(|x| {
                x.remote.as_deref() != Some("origin") && x.remote.as_deref() != Some("upstream")
            })
            .cloned()
            .collect();
        assert_eq!(
            auto_base(&fork_only, &all, None).as_deref(),
            Some("refs/heads/master")
        );
        // no remote has one: the local master
        let local = base_candidates("refs/heads/master\x00b\x001\n", &all, &BTreeMap::new());
        assert_eq!(
            auto_base(&local, &all, None).as_deref(),
            Some("refs/heads/master")
        );
        assert!(base_candidates("refs/heads/dev\x00a\x001\n", &all, &BTreeMap::new()).is_empty());
    }

    #[test]
    fn counts_status_entries_with_renames() {
        assert_eq!(count_status(b""), 0);
        assert_eq!(count_status(b" M a.txt\0?? new\0"), 2);
        assert_eq!(count_status(b"R  new name\0old name\0 D gone\0"), 2);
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
