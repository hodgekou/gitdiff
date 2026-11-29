//! File-system watcher: tells the frontend when refs or the working tree change so the
//! graph and WIP panel stay live (e.g. after commands run in the terminal).

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

use notify_debouncer_mini::notify::{RecommendedWatcher, RecursiveMode};
use notify_debouncer_mini::{new_debouncer, DebounceEventResult, DebouncedEventBatch, Debouncer};
use serde::Serialize;
use tauri::{AppHandle, Emitter, State};

use crate::git;
use crate::validate as v;

#[derive(Default)]
pub struct WatchState(Mutex<HashMap<String, Debouncer<RecommendedWatcher>>>);

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct RepoChanged {
    repo: String,
    refs: bool,
    worktree: bool,
}

/// Working-tree paths checked against .gitignore per batch (in chunks, stopping at the
/// first non-ignored one). Larger batches just trigger a refresh.
const MAX_IGNORE_CHECK: usize = 20_000;
const IGNORE_CHUNK: usize = 2_000;

/// Repo-relative, '/'-separated form of a working-tree path.
fn worktree_rel(path: &Path, root: &Path) -> Option<String> {
    let rel = path.strip_prefix(root).ok()?;
    let rel = rel.to_string_lossy().replace('\\', "/");
    (!rel.is_empty()).then_some(rel)
}

/// True if any of `rels` (repo-relative paths) is not ignored by git, i.e. the change
/// can affect `git status`. Changes under ignored directories (`target/`,
/// `node_modules/`, ...) must not cause refresh storms during builds. Errs on the side
/// of "changed" when git can't tell.
pub(crate) fn any_unignored(root: &Path, rels: &[String]) -> bool {
    if rels.is_empty() {
        return false;
    }
    if rels.len() > MAX_IGNORE_CHECK {
        return true;
    }
    for chunk in rels.chunks(IGNORE_CHUNK) {
        // check-ignore rejects pathspec magic (and GIT_LITERAL_PATHSPECS), so keep a
        // leading ':' from being parsed as magic; it echoes each path as given.
        let sent: Vec<String> = chunk
            .iter()
            .map(|p| {
                if p.starts_with(':') {
                    format!("./{p}")
                } else {
                    p.clone()
                }
            })
            .collect();
        let mut input = Vec::with_capacity(sent.iter().map(|p| p.len() + 1).sum());
        for p in &sent {
            input.extend_from_slice(p.as_bytes());
            input.push(0);
        }
        let out = match git::exec(root, &["check-ignore", "-z", "--stdin"], Some(&input)) {
            Ok(o) => o,
            Err(_) => return true,
        };
        match out.code {
            // Some paths ignored: is every one of them?
            0 => {
                let stdout = String::from_utf8_lossy(&out.stdout);
                let ignored: HashSet<&str> = stdout.split('\0').filter(|s| !s.is_empty()).collect();
                if sent.iter().any(|p| !ignored.contains(p.as_str())) {
                    return true;
                }
            }
            // 1 = none ignored; anything else = error.
            _ => return true,
        }
    }
    false
}

/// Classify a changed path as (refs, worktree). `common_dir` is the repository's common
/// git dir when it differs from `git_dir`, i.e. `git_dir` belongs to a linked worktree
/// (`<common>/worktrees/<name>`): branches, tags, packed-refs and the stash live there.
fn classify(path: &Path, root: &Path, git_dir: &Path, common_dir: Option<&Path>) -> (bool, bool) {
    // The worktree's own git dir first: it lies inside the common dir.
    if let Ok(rel) = path.strip_prefix(git_dir) {
        let rel = rel.to_string_lossy().replace('\\', "/");
        // Object store, lock files, and submodule / LFS storage (their churn during a
        // submodule update or LFS download says nothing about this repo's refs).
        let under = |dir: &str| rel == dir || rel.starts_with(&format!("{dir}/"));
        if under("objects")
            || under("modules")
            || under("lfs")
            || rel.ends_with(".lock")
            || rel.is_empty()
        {
            return (false, false);
        }
        if rel == "index" {
            return (false, true);
        }
        return (true, false);
    }
    if let Some(common) = common_dir {
        if let Ok(rel) = path.strip_prefix(common) {
            let rel = rel.to_string_lossy().replace('\\', "/");
            // Shared refs and config (remotes / upstreams). Everything else there is the
            // main worktree's own state (HEAD, index, ...), other worktrees' git dirs
            // (worktrees/**) or object-store noise.
            let shared = rel == "refs"
                || rel.starts_with("refs/")
                || rel == "packed-refs"
                || rel == "config";
            return (shared && !rel.ends_with(".lock"), false);
        }
    }
    if path.starts_with(root) {
        return (false, true);
    }
    (false, false)
}

/// The common git dir if it differs from `git_dir` (linked worktree), canonicalized like
/// `git_dir`. `git rev-parse --git-common-dir` prints a path relative to the cwd (`.git`)
/// for the main worktree and an absolute one for linked worktrees.
fn common_dir(root: &Path, git_dir: &Path) -> Option<PathBuf> {
    let out = git::try_run(root, &["rev-parse", "--git-common-dir"])?;
    let out = out.trim_end_matches(['\n', '\r']);
    if out.is_empty() {
        return None;
    }
    let common = v::simplify(std::fs::canonicalize(root.join(out)).ok()?);
    (common != git_dir && common.is_dir()).then_some(common)
}

#[tauri::command]
pub fn watch_repo(
    app: AppHandle,
    state: State<'_, WatchState>,
    repo: String,
    git_dir: String,
) -> Result<(), String> {
    let root = v::dir(&repo)?;
    let gd = v::dir(&git_dir)?;
    let key = root.to_string_lossy().into_owned();
    let mut map = state.0.lock().map_err(|e| e.to_string())?;
    if map.contains_key(&key) {
        return Ok(());
    }
    let common = common_dir(&root, &gd);
    let (root_c, gd_c, key_c) = (root.clone(), gd.clone(), key.clone());
    let common_c = common.clone();
    let mut debouncer = new_debouncer(
        Duration::from_millis(350),
        move |res: DebounceEventResult| {
            let (mut refs, mut worktree) = (false, false);
            let events = match res {
                Ok(DebouncedEventBatch::Events(events)) => events,
                Ok(DebouncedEventBatch::Rescan) => {
                    let _ = app.emit(
                        "repo-changed",
                        RepoChanged {
                            repo: key_c.clone(),
                            refs: true,
                            worktree: true,
                        },
                    );
                    return;
                }
                _ => return,
            };
            let mut candidates: HashSet<String> = HashSet::new();
            for ev in events {
                let p: PathBuf = ev.path;
                let (r, w) = classify(&p, &root_c, &gd_c, common_c.as_deref());
                refs |= r;
                if w {
                    // .git classification (index) counts directly; working-tree paths only
                    // if git doesn't ignore them.
                    match (p.starts_with(&gd_c), worktree_rel(&p, &root_c)) {
                        (false, Some(rel)) => {
                            candidates.insert(rel);
                        }
                        _ => worktree = true,
                    }
                }
            }
            if !worktree && !candidates.is_empty() {
                let rels: Vec<String> = candidates.into_iter().collect();
                worktree = any_unignored(&root_c, &rels);
            }
            if refs || worktree {
                let _ = app.emit(
                    "repo-changed",
                    RepoChanged {
                        repo: key_c.clone(),
                        refs,
                        worktree,
                    },
                );
            }
        },
    )
    .map_err(|e| e.to_string())?;
    debouncer
        .watcher()
        .watch(&root, RecursiveMode::Recursive)
        .map_err(|e| e.to_string())?;
    if !gd.starts_with(&root) {
        let _ = debouncer.watcher().watch(&gd, RecursiveMode::Recursive);
    }
    // Linked worktree: shared refs live in the common dir. Not recursively over all of it
    // (objects/, other worktrees' git dirs under worktrees/): top level for packed-refs /
    // config, refs/ recursively.
    if let Some(common) = common.as_deref() {
        if !common.starts_with(&root) {
            let _ = debouncer
                .watcher()
                .watch(common, RecursiveMode::NonRecursive);
            let refs = common.join("refs");
            if refs.is_dir() {
                let _ = debouncer.watcher().watch(&refs, RecursiveMode::Recursive);
            }
        }
    }
    map.insert(key, debouncer);
    Ok(())
}

#[tauri::command]
pub fn unwatch_repo(state: State<'_, WatchState>, repo: String) -> Result<(), String> {
    let mut map = state.0.lock().map_err(|e| e.to_string())?;
    match v::dir(&repo) {
        Ok(p) => {
            map.remove(&*p.to_string_lossy());
        }
        // The directory may be gone (deleted / unmounted): match the key as given and
        // in simplified form.
        Err(_) => {
            let simplified = v::simplify(PathBuf::from(&repo))
                .to_string_lossy()
                .into_owned();
            map.remove(&simplified);
            map.remove(&repo);
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{classify, common_dir, worktree_rel};
    use std::path::Path;

    #[test]
    fn classifies_paths() {
        let root = Path::new("/r");
        let gd = Path::new("/r/.git");
        assert_eq!(
            classify(Path::new("/r/.git/refs/heads/main"), root, gd, None),
            (true, false)
        );
        assert_eq!(
            classify(Path::new("/r/.git/index"), root, gd, None),
            (false, true)
        );
        assert_eq!(
            classify(Path::new("/r/.git/objects/ab/cd"), root, gd, None),
            (false, false)
        );
        assert_eq!(
            classify(Path::new("/r/.git/index.lock"), root, gd, None),
            (false, false)
        );
        assert_eq!(
            classify(Path::new("/r/src/a.rs"), root, gd, None),
            (false, true)
        );
        let c = |p: &str| classify(Path::new(p), root, gd, None);
        assert_eq!(c("/r/.git/modules/sub/refs/heads/main"), (false, false));
        assert_eq!(c("/r/.git/modules/sub/index"), (false, false));
        assert_eq!(c("/r/.git/modules"), (false, false));
        assert_eq!(c("/r/.git/lfs/objects/ab/cd/abcd"), (false, false));
        assert_eq!(c("/r/.git/lfs/tmp/x"), (false, false));
        assert_eq!(c("/r/.git/modulesx"), (true, false));
        assert_eq!(c("/r/.git/FETCH_HEAD"), (true, false));
        assert_eq!(c("/r/.git/packed-refs"), (true, false));
        assert_eq!(c("/r/.git/HEAD"), (true, false));
        assert_eq!(
            worktree_rel(Path::new("/r/src/a.rs"), root).as_deref(),
            Some("src/a.rs")
        );
        assert_eq!(worktree_rel(Path::new("/r"), root), None);
        assert_eq!(worktree_rel(Path::new("/elsewhere/x"), root), None);
    }

    #[test]
    fn classifies_linked_worktree_paths() {
        let root = Path::new("/wt1");
        let common = Path::new("/main/.git");
        let gd = Path::new("/main/.git/worktrees/wt1");
        let c = |p: &str| classify(Path::new(p), root, gd, Some(common));
        // Per-worktree state in the worktree's own git dir: unchanged behaviour.
        assert_eq!(c("/main/.git/worktrees/wt1/HEAD"), (true, false));
        assert_eq!(c("/main/.git/worktrees/wt1/index"), (false, true));
        assert_eq!(c("/main/.git/worktrees/wt1/index.lock"), (false, false));
        assert_eq!(c("/main/.git/worktrees/wt1"), (false, false));
        // Shared refs in the common dir.
        assert_eq!(c("/main/.git/refs/heads/feat/x"), (true, false));
        assert_eq!(c("/main/.git/refs/tags/v1"), (true, false));
        assert_eq!(c("/main/.git/refs/stash"), (true, false));
        assert_eq!(c("/main/.git/refs"), (true, false));
        assert_eq!(c("/main/.git/packed-refs"), (true, false));
        assert_eq!(c("/main/.git/config"), (true, false));
        // Ignored: locks, objects, other worktrees, the main worktree's own HEAD / index.
        assert_eq!(c("/main/.git/refs/heads/main.lock"), (false, false));
        assert_eq!(c("/main/.git/packed-refs.lock"), (false, false));
        assert_eq!(c("/main/.git/objects/ab/cd"), (false, false));
        assert_eq!(c("/main/.git/worktrees/wt2/HEAD"), (false, false));
        assert_eq!(c("/main/.git/worktrees/wt2/index"), (false, false));
        assert_eq!(c("/main/.git/HEAD"), (false, false));
        assert_eq!(c("/main/.git/index"), (false, false));
        assert_eq!(c("/main/.git/logs/HEAD"), (false, false));
        assert_eq!(c("/main/.git"), (false, false));
        // Working tree.
        assert_eq!(c("/wt1/src/a.rs"), (false, true));
        assert_eq!(c("/elsewhere/x"), (false, false));
    }

    #[test]
    fn resolves_common_dir_only_for_linked_worktrees() {
        use std::process::Command;
        let base = std::env::temp_dir().join(format!("gitdiff-watcher-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).unwrap();
        let base = crate::validate::simplify(std::fs::canonicalize(&base).unwrap());
        let main = base.join("main");
        let git = |cwd: &Path, args: &[&str]| {
            let ok = Command::new("git")
                .current_dir(cwd)
                .args([
                    "-c",
                    "user.name=t",
                    "-c",
                    "user.email=t@t",
                    "-c",
                    "init.defaultBranch=main",
                ])
                .args(args)
                .output()
                .map(|o| o.status.success())
                .unwrap_or(false);
            assert!(ok, "git {args:?} failed");
        };
        std::fs::create_dir_all(&main).unwrap();
        git(&main, &["init", "-q"]);
        git(&main, &["commit", "-q", "--allow-empty", "-m", "init"]);
        git(&main, &["worktree", "add", "-q", "../wt1", "-b", "wt1"]);
        let main_gd = main.join(".git");
        assert_eq!(common_dir(&main, &main_gd), None);
        let wt = base.join("wt1");
        let wt_gd = main_gd.join("worktrees").join("wt1");
        assert_eq!(common_dir(&wt, &wt_gd), Some(main_gd));
        let _ = std::fs::remove_dir_all(&base);
    }
}
