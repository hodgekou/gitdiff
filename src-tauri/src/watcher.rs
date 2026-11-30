//! File-system watcher: tells the frontend when refs or the working tree change so the
//! graph and WIP panel stay live (e.g. after commands run in the terminal).
//!
//! Cost model:
//! - What is watched. macOS (FSEvents) and Windows (ReadDirectoryChangesW) watch a whole
//!   tree with one stream / handle and no per-directory setup, so the work tree is
//!   watched recursively there (`Mode::Recursive`). On Windows a handle per top-level
//!   directory would also keep each of them open, which gets in the way of deleting and
//!   recreating them. Elsewhere (inotify: one watch per directory, set up by walking
//!   the tree, capped by `max_user_watches`) the root is watched non-recursively and
//!   every top-level directory recursively, except ignored ones without tracked files
//!   (`node_modules/`, `target/`, `.venv/`, `dist/`, ...; `Mode::Selective`). The
//!   top-level set is re-evaluated when a top-level directory appears or disappears,
//!   when ignore rules change and (for tracked files in excluded directories) when the
//!   index changes.
//! - What an event costs. Paths under `.git` are classified by name (`classify`); only
//!   ref / operation-state files count as ref changes, so IDE auto-fetches
//!   (`FETCH_HEAD`), reflogs, `ORIG_HEAD`, `COMMIT_EDITMSG`, ... don't make the UI
//!   reload refs and the graph. Work-tree paths only count if git doesn't ignore them;
//!   `IgnoreCache` remembers ignored directories per repository, so a build writing
//!   into `target/` asks `git check-ignore` once instead of every 350 ms batch.

use std::collections::{BTreeSet, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock, Weak};
use std::time::Duration;

use notify_debouncer_mini::notify::{RecommendedWatcher, RecursiveMode};
use notify_debouncer_mini::{new_debouncer, DebounceEventResult, DebouncedEventBatch, Debouncer};
use serde::Serialize;
use tauri::{AppHandle, Emitter, State};

use crate::git;
use crate::validate as v;

type SharedDebouncer = Arc<Mutex<Debouncer<RecommendedWatcher>>>;

#[derive(Default)]
pub struct WatchState(Mutex<HashMap<String, SharedDebouncer>>);

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RepoChanged {
    repo: String,
    refs: bool,
    worktree: bool,
    /// A path in the work tree that git doesn't ignore was created / edited / deleted.
    /// False when `worktree` is only set because the index, sparse-checkout or
    /// info/exclude changed.
    files: bool,
}

/// What one batch of events amounts to (the flags of `RepoChanged`).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
struct Changes {
    refs: bool,
    worktree: bool,
    files: bool,
}

/// Receives change notifications (the `repo-changed` event in the app).
pub(crate) type Emit = Box<dyn Fn(RepoChanged) + Send>;

/// How the work tree is watched (see the module docs).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Mode {
    Recursive,
    Selective,
}

const DEFAULT_MODE: Mode = if cfg!(any(target_os = "macos", windows)) {
    Mode::Recursive
} else {
    Mode::Selective
};

const DEBOUNCE: Duration = Duration::from_millis(350);

/// Working-tree paths checked against .gitignore per batch (in chunks, stopping at the
/// first non-ignored one). Larger batches just trigger a refresh.
const MAX_IGNORE_CHECK: usize = 20_000;
const IGNORE_CHUNK: usize = 2_000;
/// Directories learned per batch, and remembered as not ignored, at most.
const MAX_LEARN_DIRS: usize = 2_000;
const MAX_NOT_IGNORED: usize = 50_000;
/// Tracked files inside ignored directories remembered at most; above that those
/// directories are simply not cached.
const MAX_TRACKED_IN_IGNORED: usize = 10_000;

/// Repo-relative, '/'-separated form of a working-tree path.
fn worktree_rel(path: &Path, root: &Path) -> Option<String> {
    let rel = path.strip_prefix(root).ok()?;
    let rel = rel.to_string_lossy().replace('\\', "/");
    (!rel.is_empty()).then_some(rel)
}

/// `git check-ignore` over `paths` (repo-relative; directories with a trailing '/', so
/// `dir/` patterns match even when the directory is gone). Returns the ignored ones, or
/// None if git failed.
fn check_ignore(root: &Path, paths: &[String]) -> Option<HashSet<String>> {
    if paths.is_empty() {
        return Some(HashSet::new());
    }
    // check-ignore rejects pathspec magic (and GIT_LITERAL_PATHSPECS), so keep a leading
    // ':' from being parsed as magic; it echoes each path as given.
    let sent: Vec<String> = paths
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
    let out = git::exec(root, &["check-ignore", "-z", "--stdin"], Some(&input)).ok()?;
    match out.code {
        0 => {
            let stdout = String::from_utf8_lossy(&out.stdout);
            let echoed: HashSet<&str> = stdout.split('\0').filter(|s| !s.is_empty()).collect();
            Some(
                sent.iter()
                    .zip(paths)
                    .filter(|(s, _)| echoed.contains(s.as_str()))
                    .map(|(_, p)| p.clone())
                    .collect(),
            )
        }
        // None ignored.
        1 => Some(HashSet::new()),
        _ => None,
    }
}

/// The strict ancestor directories of a repo-relative path ("a/b/c" -> "a", "a/b").
fn ancestors(rel: &str) -> impl Iterator<Item = &str> {
    rel.match_indices('/').map(move |(i, _)| &rel[..i])
}

/// Per-repository knowledge about ignored directories, so changes under them (build
/// output, dependency folders) are dropped without running git. Ignore rules can't
/// re-include anything inside an ignored directory, so every *untracked* path below one
/// is ignored too; tracked files there (`git add -f`) still count and are remembered
/// per directory. Cleared when ignore rules may have changed (.gitignore, info/exclude,
/// config); the tracked lists are refreshed after index changes.
#[derive(Default)]
pub(crate) struct IgnoreCache {
    /// Ignored directories (topmost known, repo-relative) -> tracked files below them.
    ignored: HashMap<String, HashSet<String>>,
    /// Directories known not to be ignored themselves.
    not_ignored: HashSet<String>,
    /// The index changed since the tracked lists were read.
    tracked_stale: bool,
    /// git processes run, for tests and diagnostics.
    pub(crate) git_calls: usize,
}

impl IgnoreCache {
    pub(crate) fn invalidate(&mut self) {
        self.ignored.clear();
        self.not_ignored.clear();
        self.tracked_stale = false;
    }

    pub(crate) fn index_changed(&mut self) {
        self.tracked_stale |= !self.ignored.is_empty();
    }

    /// The cached ignored directory `rel` is (or is inside).
    fn ignored_dir_of(&self, rel: &str) -> Option<&HashSet<String>> {
        if self.ignored.is_empty() {
            return None;
        }
        ancestors(rel)
            .chain(std::iter::once(rel))
            .find_map(|d| self.ignored.get(d))
    }

    fn known_ignored(&self, rel: &str) -> bool {
        self.ignored_dir_of(rel)
            .is_some_and(|tracked| !tracked.contains(rel))
    }

    fn ls_tracked(&mut self, root: &Path, dirs: &[&String]) -> Option<Vec<String>> {
        let mut args = vec!["ls-files", "-z", "--cached", "--"];
        args.extend(dirs.iter().map(|d| d.as_str()));
        self.git_calls += 1;
        let out = git::exec_literal(root, &args, None)
            .ok()
            .filter(|o| o.code == 0)?;
        let files: Vec<String> = String::from_utf8_lossy(&out.stdout)
            .split('\0')
            .filter(|s| !s.is_empty())
            .map(String::from)
            .collect();
        (files.len() <= MAX_TRACKED_IN_IGNORED).then_some(files)
    }

    /// Cache `dirs` (topmost ignored directories) with the tracked files below them.
    fn cache_ignored(&mut self, root: &Path, dirs: Vec<String>) {
        if dirs.is_empty() {
            return;
        }
        let refs: Vec<&String> = dirs.iter().collect();
        let Some(files) = self.ls_tracked(root, &refs) else {
            return;
        };
        let mut map: HashMap<String, HashSet<String>> =
            dirs.into_iter().map(|d| (d, HashSet::new())).collect();
        for f in files {
            let dir = ancestors(&f)
                .find(|a| map.contains_key(*a))
                .map(String::from);
            if let Some(tracked) = dir.and_then(|d| map.get_mut(&d)) {
                tracked.insert(f);
            }
        }
        self.ignored.extend(map);
    }

    /// Re-read the tracked files below the cached ignored directories if the index
    /// changed since.
    fn ensure_tracked_fresh(&mut self, root: &Path) {
        if std::mem::take(&mut self.tracked_stale) && !self.ignored.is_empty() {
            let dirs: Vec<String> = self.ignored.drain().map(|(d, _)| d).collect();
            self.cache_ignored(root, dirs);
        }
    }

    /// Learn which of `dirs` (repo-relative directories, not yet known) are ignored,
    /// together with `files` in the same `check-ignore` run. Returns the ignored subset
    /// of `files`, or None if git failed.
    fn learn(
        &mut self,
        root: &Path,
        dirs: Vec<String>,
        files: &[&String],
    ) -> Option<HashSet<String>> {
        let mut query: Vec<String> = dirs.iter().map(|d| format!("{d}/")).collect();
        query.extend(files.iter().map(|f| f.to_string()));
        self.git_calls += 1;
        let ignored = check_ignore(root, &query)?;
        if self.not_ignored.len() > MAX_NOT_IGNORED {
            self.not_ignored.clear();
        }
        let mut newly = Vec::new();
        for d in dirs {
            if ignored.contains(&format!("{d}/")) {
                newly.push(d);
            } else {
                self.not_ignored.insert(d);
            }
        }
        // Keep only the topmost ones.
        let set: HashSet<&String> = newly.iter().collect();
        let topmost: Vec<String> = newly
            .iter()
            .filter(|d| !ancestors(d).any(|a| set.contains(&a.to_string())))
            .filter(|d| self.ignored_dir_of(d).is_none())
            .cloned()
            .collect();
        self.cache_ignored(root, topmost);
        Some(ignored)
    }

    /// True if any of `rels` (repo-relative paths) is not ignored by git, i.e. the change
    /// can affect `git status`. Changes under ignored directories must not cause refresh
    /// storms during builds. Errs on the side of "changed" when git can't tell.
    pub(crate) fn any_unignored(&mut self, root: &Path, rels: &[String]) -> bool {
        if rels.is_empty() {
            return false;
        }
        if self.tracked_stale && rels.iter().any(|r| self.ignored_dir_of(r).is_some()) {
            self.ensure_tracked_fresh(root);
        }
        let mut pending: Vec<&String> = rels.iter().filter(|r| !self.known_ignored(r)).collect();
        if pending.is_empty() {
            return false;
        }
        // Unknown parent directories go into the first check-ignore run: an ignored one
        // covers every later change below it. The shallowest ones if there are many.
        let mut dirs: Vec<String> = {
            let mut set: BTreeSet<&str> = BTreeSet::new();
            for p in &pending {
                for a in ancestors(p) {
                    if !self.not_ignored.contains(a) && !self.ignored.contains_key(a) {
                        set.insert(a);
                    }
                }
            }
            let mut v: Vec<&str> = set.into_iter().collect();
            v.sort_by_key(|d| d.matches('/').count());
            v.truncate(MAX_LEARN_DIRS);
            v.into_iter().map(String::from).collect()
        };
        // A big batch (`npm install` into a nested node_modules/): learn the directories
        // first, they usually cover most of it.
        if pending.len() > IGNORE_CHUNK && !dirs.is_empty() {
            if self.learn(root, std::mem::take(&mut dirs), &[]).is_none() {
                return true;
            }
            pending.retain(|p| !self.known_ignored(p));
            if pending.is_empty() {
                return false;
            }
        }
        if pending.len() > MAX_IGNORE_CHECK {
            return true;
        }
        let first = &pending[..pending.len().min(IGNORE_CHUNK)];
        let Some(ignored) = self.learn(root, dirs, first) else {
            return true;
        };
        if first.iter().any(|p| !ignored.contains(*p)) {
            return true;
        }
        let rest: Vec<&String> = pending[first.len()..]
            .iter()
            .copied()
            .filter(|p| !self.known_ignored(p))
            .collect();
        for chunk in rest.chunks(IGNORE_CHUNK) {
            let paths: Vec<String> = chunk.iter().map(|p| p.to_string()).collect();
            self.git_calls += 1;
            match check_ignore(root, &paths) {
                Some(ignored) if paths.iter().all(|p| ignored.contains(p)) => {}
                _ => return true,
            }
        }
        false
    }

    /// The directories among `names` (top-level, repo-relative) that are ignored and
    /// hold no tracked files: changes below them can never matter.
    pub(crate) fn excluded_dirs(&mut self, root: &Path, names: &[String]) -> HashSet<String> {
        self.ensure_tracked_fresh(root);
        let unknown: Vec<String> = names
            .iter()
            .filter(|n| !self.not_ignored.contains(*n) && self.ignored_dir_of(n).is_none())
            .cloned()
            .collect();
        if !unknown.is_empty() {
            let _ = self.learn(root, unknown, &[]);
        }
        names
            .iter()
            .filter(|n| self.ignored_dir_of(n).is_some_and(|t| t.is_empty()))
            .cloned()
            .collect()
    }
}

/// True if any of `rels` is not ignored by git (one-off, without a cache).
#[cfg(test)]
pub(crate) fn any_unignored(root: &Path, rels: &[String]) -> bool {
    IgnoreCache::default().any_unignored(root, rels)
}

/// What a changed path means for the UI.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Class {
    /// Irrelevant (object store, locks, reflogs, FETCH_HEAD, hooks, ...).
    Noise,
    /// Refs, HEAD or an operation in progress (merge / rebase / ...) changed.
    Refs,
    /// Repository config: remotes / upstreams (refs), maybe core.excludesFile.
    Config,
    /// The index (or sparse-checkout) changed: status may differ.
    Index,
    /// info/exclude: ignore rules (and so status) may differ.
    IgnoreRules,
    /// A working-tree path: matters unless ignored.
    Worktree,
    /// The worktree registry (`<common>/worktrees/<name>`, its `gitdir` and `locked`
    /// files): a worktree may have been added, removed, moved, locked or unlocked.
    /// Counts as a ref change if `registry_snapshot` really differs.
    Registry,
}

/// True for the registry paths inside a common git dir (`rel` relative to it).
fn is_registry_path(rel: &str) -> bool {
    let mut parts = rel.split('/');
    parts.next() == Some("worktrees")
        && matches!(
            (parts.next(), parts.next(), parts.next()),
            (None, ..) | (Some(_), None, _) | (Some(_), Some("gitdir" | "locked"), None)
        )
}

/// The registered linked worktrees: (name, locked, contents of `gitdir`), sorted.
/// Comparing snapshots keeps directory events that some platforms report whenever a
/// file inside `worktrees/<name>` is replaced (another worktree's index) from counting
/// as changes.
fn registry_snapshot(dir: &Path) -> Vec<(String, bool, Vec<u8>)> {
    let Ok(rd) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut entries: Vec<_> = rd
        .filter_map(Result::ok)
        .map(|e| {
            let p = e.path();
            (
                e.file_name().to_string_lossy().into_owned(),
                p.join("locked").exists(),
                std::fs::read(p.join("gitdir")).unwrap_or_default(),
            )
        })
        .collect();
    entries.sort();
    entries
}

/// Classify a path inside a git dir (`rel` relative to it). `shared`: the common dir of
/// a linked worktree, where only shared state counts (the main worktree's own HEAD,
/// index, ... and other worktrees' git dirs under worktrees/ don't).
fn classify_git_path(rel: &str, shared: bool) -> Class {
    let under = |dir: &str| rel == dir || rel.starts_with(&format!("{dir}/"));
    if is_registry_path(rel) {
        return Class::Registry;
    }
    if rel.is_empty() || rel.ends_with(".lock") {
        return Class::Noise;
    }
    // Shared between worktrees.
    match rel {
        "packed-refs" | "shallow" | "logs/refs/stash" => return Class::Refs,
        "config" => return Class::Config,
        "info/exclude" => return Class::IgnoreRules,
        _ if under("refs") || under("reftable") => return Class::Refs,
        _ => {}
    }
    if shared {
        return Class::Noise;
    }
    // Per worktree: HEAD and the state files `operation_in_progress` (commands.rs) reads.
    match rel {
        "index" | "info/sparse-checkout" => Class::Index,
        "config.worktree" => Class::Config,
        "HEAD" | "MERGE_HEAD" | "CHERRY_PICK_HEAD" | "REVERT_HEAD" | "BISECT_LOG"
        | "SQUASH_MSG" => Class::Refs,
        _ if under("rebase-merge") || under("rebase-apply") || under("sequencer") => Class::Refs,
        // FETCH_HEAD, ORIG_HEAD, AUTO_MERGE, COMMIT_EDITMSG, MERGE_MSG, description,
        // gc.pid / gc.log, logs/** (but the stash's), hooks/**, info/** (but exclude),
        // rr-cache/**, objects/**, modules/**, lfs/**, worktrees/**, ...
        _ => Class::Noise,
    }
}

/// Classify a changed path. `common_dir` is the repository's common git dir when it
/// differs from `git_dir`, i.e. `git_dir` belongs to a linked worktree
/// (`<common>/worktrees/<name>`): branches, tags, packed-refs and the stash live there.
fn classify(path: &Path, root: &Path, git_dir: &Path, common_dir: Option<&Path>) -> Class {
    let rel = |base: &Path| {
        path.strip_prefix(base)
            .ok()
            .map(|r| r.to_string_lossy().replace('\\', "/"))
    };
    // The worktree's own git dir first: it lies inside the common dir.
    if let Some(rel) = rel(git_dir) {
        // A linked worktree's git dir is its own registry entry.
        if common_dir.is_some() && matches!(rel.as_str(), "" | "gitdir" | "locked") {
            return Class::Registry;
        }
        return classify_git_path(&rel, false);
    }
    if let Some(rel) = common_dir.and_then(rel) {
        return classify_git_path(&rel, true);
    }
    if path.starts_with(root) {
        return Class::Worktree;
    }
    Class::Noise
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

/// Top-level directories of the work tree (not following symlinks), without `.git`.
fn top_level_dirs(root: &Path) -> Vec<String> {
    let Ok(rd) = std::fs::read_dir(root) else {
        return Vec::new();
    };
    let mut names: Vec<String> = rd
        .filter_map(Result::ok)
        .filter(|e| e.file_type().is_ok_and(|t| t.is_dir()))
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .filter(|n| n != ".git")
        .collect();
    names.sort();
    names
}

/// Top-level directories in `Mode::Selective`.
#[derive(Default)]
struct TopLevel {
    /// Watched recursively.
    watched: HashSet<String>,
    /// Not watched: ignored, no tracked files.
    excluded: HashSet<String>,
}

/// Runs on the debouncer thread for every batch.
struct Handler {
    key: String,
    root: PathBuf,
    git_dir: PathBuf,
    common: Option<PathBuf>,
    /// `<common dir>/worktrees` and its last `registry_snapshot`.
    registry_dir: PathBuf,
    registry: Vec<(String, bool, Vec<u8>)>,
    mode: Mode,
    cache: IgnoreCache,
    top: TopLevel,
    /// The debouncer this handler belongs to (to add / remove watches in Selective mode).
    debouncer: Arc<OnceLock<Weak<Mutex<Debouncer<RecommendedWatcher>>>>>,
    emit: Emit,
}

impl Handler {
    fn handle(&mut self, res: DebounceEventResult) {
        let events = match res {
            Ok(DebouncedEventBatch::Events(events)) => events,
            // Events were lost: refresh everything, forget what may be stale.
            Ok(DebouncedEventBatch::Rescan) => {
                self.cache.invalidate();
                if self.mode == Mode::Selective {
                    self.sync_top_level();
                }
                self.registry = registry_snapshot(&self.registry_dir);
                // Nobody knows what changed: files may have.
                self.send(Changes {
                    refs: true,
                    worktree: true,
                    files: true,
                });
                return;
            }
            // Non-exhaustive enum / watcher errors.
            _ => return,
        };
        let paths: Vec<PathBuf> = events.into_iter().map(|e| e.path).collect();
        let changes = self.process(&paths);
        if changes.refs || changes.worktree {
            self.send(changes);
        }
    }

    fn send(&self, c: Changes) {
        (self.emit)(RepoChanged {
            repo: self.key.clone(),
            refs: c.refs,
            worktree: c.worktree,
            files: c.files,
        });
    }

    /// What one batch changed: refs, working tree / index, unignored files.
    fn process(&mut self, paths: &[PathBuf]) -> Changes {
        let (mut refs, mut worktree, mut rules, mut index) = (false, false, false, false);
        let mut registry = false;
        let mut candidates: Vec<String> = Vec::new();
        let mut top_changes: Vec<&Path> = Vec::new();
        for p in paths {
            match classify(p, &self.root, &self.git_dir, self.common.as_deref()) {
                Class::Noise => {}
                Class::Refs => refs = true,
                Class::Registry => registry = true,
                Class::Config => {
                    refs = true;
                    rules = true;
                }
                Class::Index => {
                    worktree = true;
                    index = true;
                }
                Class::IgnoreRules => {
                    worktree = true;
                    rules = true;
                }
                Class::Worktree => {
                    if let Some(rel) = worktree_rel(p, &self.root) {
                        rules |= rel == ".gitignore" || rel.ends_with("/.gitignore");
                        if !rel.contains('/') {
                            top_changes.push(p);
                        }
                        candidates.push(rel);
                    }
                }
            }
        }
        if rules {
            self.cache.invalidate();
        }
        if index {
            self.cache.index_changed();
        }
        if self.mode == Mode::Selective {
            let resync = rules || (index && !self.top.excluded.is_empty());
            if resync {
                self.sync_top_level();
            } else if !top_changes.is_empty() {
                self.update_top_level(&top_changes);
            }
        }
        if registry {
            let now = registry_snapshot(&self.registry_dir);
            if now != self.registry {
                self.registry = now;
                refs = true;
            }
        }
        // Also asked when the index already made this a work-tree change: `files` tells
        // real file changes from index refreshes.
        let mut files = false;
        if !candidates.is_empty() {
            candidates.sort();
            candidates.dedup();
            files = self.cache.any_unignored(&self.root, &candidates);
        }
        Changes {
            refs,
            worktree: worktree || files,
            files,
        }
    }

    /// Run `f` on the watcher (None before the debouncer was registered or after the
    /// repository was unwatched).
    fn with_watcher(&self, f: impl FnOnce(&mut dyn notify_debouncer_mini::notify::Watcher)) {
        if let Some(d) = self.debouncer.get().and_then(Weak::upgrade) {
            if let Ok(mut d) = d.lock() {
                f(d.watcher());
            }
        }
    }

    /// New / removed top-level entries (Selective mode).
    fn update_top_level(&mut self, changed: &[&Path]) {
        let mut added = Vec::new();
        for p in changed {
            let Some(name) = p.file_name().map(|n| n.to_string_lossy().into_owned()) else {
                continue;
            };
            if name == ".git" {
                continue;
            }
            let is_dir = std::fs::symlink_metadata(p).is_ok_and(|m| m.is_dir());
            if !is_dir {
                if self.top.watched.remove(&name) {
                    // inotify drops the watch of a deleted directory by itself.
                    self.with_watcher(|w| {
                        let _ = w.unwatch(p);
                    });
                }
                self.top.excluded.remove(&name);
            } else if !self.top.watched.contains(&name) && !self.top.excluded.contains(&name) {
                added.push(name);
            }
        }
        if !added.is_empty() {
            let excluded = self.cache.excluded_dirs(&self.root, &added);
            for name in added {
                if excluded.contains(&name) {
                    self.top.excluded.insert(name);
                } else {
                    self.watch_top(name);
                }
            }
        }
    }

    fn watch_top(&mut self, name: String) {
        let path = self.root.join(&name);
        let mut ok = false;
        self.with_watcher(|w| ok = w.watch(&path, RecursiveMode::Recursive).is_ok());
        if ok {
            self.top.watched.insert(name);
        }
    }

    /// Re-evaluate every top-level directory (Selective mode).
    fn sync_top_level(&mut self) {
        let names = top_level_dirs(&self.root);
        let excluded = self.cache.excluded_dirs(&self.root, &names);
        let present: HashSet<&String> = names.iter().collect();
        let stale: Vec<String> = self
            .top
            .watched
            .iter()
            .filter(|n| !present.contains(n) || excluded.contains(*n))
            .cloned()
            .collect();
        for name in stale {
            let path = self.root.join(&name);
            self.with_watcher(|w| {
                let _ = w.unwatch(&path);
            });
            self.top.watched.remove(&name);
        }
        for name in names {
            if !excluded.contains(&name) && !self.top.watched.contains(&name) {
                self.watch_top(name);
            }
        }
        self.top.excluded = excluded;
    }
}

/// Start watching a repository: `root` (work tree), `git_dir` and, for a linked worktree,
/// the shared parts of `common` (its common git dir). Blocks while the watches are set up
/// (seconds for a huge tree on inotify), so never call it on the main thread.
pub(crate) fn start(
    key: String,
    root: PathBuf,
    git_dir: PathBuf,
    common: Option<PathBuf>,
    mode: Mode,
    emit: Emit,
) -> Result<SharedDebouncer, String> {
    let mut cache = IgnoreCache::default();
    // Learn the ignored top-level directories up front (`node_modules/`, `target/`, ...):
    // the first build / install then costs no git process either.
    let tops = top_level_dirs(&root);
    let excluded = cache.excluded_dirs(&root, &tops);
    let slot = Arc::new(OnceLock::new());
    let registry_dir = common.as_deref().unwrap_or(&git_dir).join("worktrees");
    let mut handler = Handler {
        key,
        root: root.clone(),
        git_dir: git_dir.clone(),
        common: common.clone(),
        registry: registry_snapshot(&registry_dir),
        registry_dir,
        mode,
        cache,
        top: TopLevel::default(),
        debouncer: slot.clone(),
        emit,
    };
    // Watches are added below, after the handler can reach the debouncer: no event can
    // arrive before that.
    let watches: Vec<(PathBuf, RecursiveMode)> = {
        let mut w = Vec::new();
        match mode {
            Mode::Recursive => w.push((root.clone(), RecursiveMode::Recursive)),
            Mode::Selective => {
                w.push((root.clone(), RecursiveMode::NonRecursive));
                for name in &tops {
                    if excluded.contains(name) {
                        handler.top.excluded.insert(name.clone());
                    } else {
                        handler.top.watched.insert(name.clone());
                        w.push((root.join(name), RecursiveMode::Recursive));
                    }
                }
            }
        }
        if mode == Mode::Selective || !git_dir.starts_with(&root) {
            w.push((git_dir.clone(), RecursiveMode::Recursive));
        }
        // Linked worktree: shared refs live in the common dir. Not recursively over all
        // of it (objects/): its top level (packed-refs, config), refs/ recursively, the
        // stash reflog, info/exclude and the worktree registry (worktrees/: recursive
        // for the `locked` files; other worktrees' own state there is classified as
        // noise). The main worktree sees the registry through its git dir.
        if let Some(common) = common.as_deref() {
            if !common.starts_with(&root) || mode == Mode::Selective {
                w.push((common.to_path_buf(), RecursiveMode::NonRecursive));
                for (sub, m) in [
                    ("refs", RecursiveMode::Recursive),
                    ("reftable", RecursiveMode::Recursive),
                    ("logs/refs", RecursiveMode::NonRecursive),
                    ("info", RecursiveMode::NonRecursive),
                    ("worktrees", RecursiveMode::Recursive),
                ] {
                    let p = common.join(sub);
                    if p.is_dir() {
                        w.push((p, m));
                    }
                }
            }
        }
        w
    };
    let debouncer = new_debouncer(DEBOUNCE, move |res: DebounceEventResult| {
        handler.handle(res)
    })
    .map_err(|e| e.to_string())?;
    let shared: SharedDebouncer = Arc::new(Mutex::new(debouncer));
    let _ = slot.set(Arc::downgrade(&shared));
    {
        let mut d = shared.lock().map_err(|e| e.to_string())?;
        for (i, (path, m)) in watches.iter().enumerate() {
            let res = d.watcher().watch(path, *m);
            // The work tree root is required; the rest is best effort.
            if i == 0 {
                res.map_err(|e| e.to_string())?;
            }
        }
    }
    Ok(shared)
}

/// Async: setting up watches and asking git about the repository must not block the
/// main thread.
#[tauri::command(async)]
pub fn watch_repo(
    app: AppHandle,
    state: State<'_, WatchState>,
    repo: String,
    git_dir: String,
) -> Result<(), String> {
    let root = v::dir(&repo)?;
    let gd = v::dir(&git_dir)?;
    let key = root.to_string_lossy().into_owned();
    if state
        .0
        .lock()
        .map_err(|e| e.to_string())?
        .contains_key(&key)
    {
        return Ok(());
    }
    // git and the file system are only touched outside the lock.
    let common = common_dir(&root, &gd);
    let emit: Emit = Box::new(move |ev| {
        let _ = app.emit("repo-changed", ev);
    });
    let watch = start(key.clone(), root, gd, common, DEFAULT_MODE, emit)?;
    let duplicate = {
        let mut map = state.0.lock().map_err(|e| e.to_string())?;
        match map.entry(key) {
            std::collections::hash_map::Entry::Occupied(_) => Some(watch),
            std::collections::hash_map::Entry::Vacant(e) => {
                e.insert(watch);
                None
            }
        }
    };
    // A concurrent call for the same repository won: stop ours (outside the lock).
    drop(duplicate);
    Ok(())
}

#[tauri::command(async)]
pub fn unwatch_repo(state: State<'_, WatchState>, repo: String) -> Result<(), String> {
    let removed = {
        let mut map = state.0.lock().map_err(|e| e.to_string())?;
        match v::dir(&repo) {
            Ok(p) => map.remove(&*p.to_string_lossy()),
            // The directory may be gone (deleted / unmounted): match the key as given and
            // in simplified form.
            Err(_) => {
                let simplified = v::simplify(PathBuf::from(&repo))
                    .to_string_lossy()
                    .into_owned();
                map.remove(&simplified).or_else(|| map.remove(&repo))
            }
        }
    };
    // Stopping the watcher (closing FSEvents streams / handles) happens outside the lock.
    drop(removed);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;

    fn c(p: &str) -> Class {
        classify(Path::new(p), Path::new("/r"), Path::new("/r/.git"), None)
    }

    #[test]
    fn classifies_paths() {
        use Class::*;
        assert_eq!(c("/r/.git/refs/heads/main"), Refs);
        assert_eq!(c("/r/.git/refs/remotes/origin/x"), Refs);
        assert_eq!(c("/r/.git/refs/stash"), Refs);
        assert_eq!(c("/r/.git/packed-refs"), Refs);
        assert_eq!(c("/r/.git/HEAD"), Refs);
        assert_eq!(c("/r/.git/reftable/tables.list"), Refs);
        assert_eq!(c("/r/.git/logs/refs/stash"), Refs);
        assert_eq!(c("/r/.git/config"), Config);
        assert_eq!(c("/r/.git/index"), Index);
        assert_eq!(c("/r/.git/info/exclude"), IgnoreRules);
        assert_eq!(c("/r/.git/info/sparse-checkout"), Index);
        // Operation state (`operation_in_progress`).
        for p in [
            "MERGE_HEAD",
            "CHERRY_PICK_HEAD",
            "REVERT_HEAD",
            "BISECT_LOG",
            "SQUASH_MSG",
            "rebase-merge",
            "rebase-merge/done",
            "rebase-apply/applying",
            "sequencer/todo",
        ] {
            assert_eq!(c(&format!("/r/.git/{p}")), Refs, "{p}");
        }
        // Noise: written by fetches, commits, hooks, gc, ... without changing refs.
        for p in [
            "FETCH_HEAD",
            "ORIG_HEAD",
            "AUTO_MERGE",
            "COMMIT_EDITMSG",
            "MERGE_MSG",
            "description",
            "gc.pid",
            "gc.log",
            "logs/HEAD",
            "logs/refs/heads/main",
            "logs/refs/remotes/origin/main",
            "hooks/pre-commit",
            "info/refs",
            "info/attributes",
            "rr-cache/abc/preimage",
            "objects/ab/cd",
            "objects/pack/pack-1.pack",
            "modules/sub/refs/heads/main",
            "modules/sub/index",
            "modules",
            "modulesx",
            "lfs/objects/ab/cd/abcd",
            "lfs/tmp/x",
            "worktrees/wt1/HEAD",
            "index.lock",
            "HEAD.lock",
            "refs/heads/main.lock",
            "packed-refs.lock",
            "config.lock",
            "",
        ] {
            let path = if p.is_empty() {
                "/r/.git".to_string()
            } else {
                format!("/r/.git/{p}")
            };
            assert_eq!(c(&path), Noise, "{p}");
        }
        // The worktree registry, seen from the main worktree.
        for p in [
            "worktrees",
            "worktrees/wt1",
            "worktrees/wt1/locked",
            "worktrees/wt1/gitdir",
        ] {
            assert_eq!(c(&format!("/r/.git/{p}")), Registry, "{p}");
        }
        assert_eq!(c("/r/.git/worktrees/wt1/index"), Noise);
        assert_eq!(c("/r/.git/locked"), Noise);
        assert_eq!(c("/r/src/a.rs"), Worktree);
        assert_eq!(c("/r/.gitignore"), Worktree);
        assert_eq!(c("/elsewhere/x"), Noise);
        let root = Path::new("/r");
        assert_eq!(
            worktree_rel(Path::new("/r/src/a.rs"), root).as_deref(),
            Some("src/a.rs")
        );
        assert_eq!(worktree_rel(Path::new("/r"), root), None);
        assert_eq!(worktree_rel(Path::new("/elsewhere/x"), root), None);
    }

    #[test]
    fn classifies_linked_worktree_paths() {
        use Class::*;
        let root = Path::new("/wt1");
        let common = Path::new("/main/.git");
        let gd = Path::new("/main/.git/worktrees/wt1");
        let c = |p: &str| classify(Path::new(p), root, gd, Some(common));
        // Per-worktree state in the worktree's own git dir.
        assert_eq!(c("/main/.git/worktrees/wt1/HEAD"), Refs);
        assert_eq!(c("/main/.git/worktrees/wt1/index"), Index);
        assert_eq!(c("/main/.git/worktrees/wt1/index.lock"), Noise);
        assert_eq!(c("/main/.git/worktrees/wt1/rebase-merge/done"), Refs);
        assert_eq!(c("/main/.git/worktrees/wt1/ORIG_HEAD"), Noise);
        assert_eq!(c("/main/.git/worktrees/wt1/logs/HEAD"), Noise);
        // The registry: this worktree's own entry and the others'.
        assert_eq!(c("/main/.git/worktrees/wt1"), Registry);
        assert_eq!(c("/main/.git/worktrees/wt1/locked"), Registry);
        assert_eq!(c("/main/.git/worktrees/wt1/gitdir"), Registry);
        assert_eq!(c("/main/.git/worktrees"), Registry);
        assert_eq!(c("/main/.git/worktrees/wt2"), Registry);
        assert_eq!(c("/main/.git/worktrees/wt2/locked"), Registry);
        assert_eq!(c("/main/.git/worktrees/wt2/gitdir"), Registry);
        assert_eq!(c("/main/.git/worktrees/wt2/gitdir.lock"), Noise);
        assert_eq!(c("/main/.git/worktrees/wt2/logs/HEAD"), Noise);
        assert_eq!(c("/main/.git/worktreesx"), Noise);
        // Shared refs in the common dir.
        assert_eq!(c("/main/.git/refs/heads/feat/x"), Refs);
        assert_eq!(c("/main/.git/refs/tags/v1"), Refs);
        assert_eq!(c("/main/.git/refs/stash"), Refs);
        assert_eq!(c("/main/.git/logs/refs/stash"), Refs);
        assert_eq!(c("/main/.git/refs"), Refs);
        assert_eq!(c("/main/.git/packed-refs"), Refs);
        assert_eq!(c("/main/.git/config"), Config);
        assert_eq!(c("/main/.git/info/exclude"), IgnoreRules);
        // Ignored: locks, objects, other worktrees, the main worktree's own state.
        assert_eq!(c("/main/.git/refs/heads/main.lock"), Noise);
        assert_eq!(c("/main/.git/packed-refs.lock"), Noise);
        assert_eq!(c("/main/.git/objects/ab/cd"), Noise);
        assert_eq!(c("/main/.git/worktrees/wt2/HEAD"), Noise);
        assert_eq!(c("/main/.git/worktrees/wt2/index"), Noise);
        assert_eq!(c("/main/.git/HEAD"), Noise);
        assert_eq!(c("/main/.git/index"), Noise);
        assert_eq!(c("/main/.git/MERGE_HEAD"), Noise);
        assert_eq!(c("/main/.git/FETCH_HEAD"), Noise);
        assert_eq!(c("/main/.git/logs/HEAD"), Noise);
        assert_eq!(c("/main/.git"), Noise);
        // Working tree.
        assert_eq!(c("/wt1/src/a.rs"), Worktree);
        assert_eq!(c("/elsewhere/x"), Noise);
    }

    fn temp_dir(name: &str) -> PathBuf {
        let base =
            std::env::temp_dir().join(format!("gitdiff-watcher-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).unwrap();
        crate::validate::simplify(std::fs::canonicalize(&base).unwrap())
    }

    fn git(cwd: &Path, args: &[&str]) {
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
    }

    #[test]
    fn resolves_common_dir_only_for_linked_worktrees() {
        let base = temp_dir("common");
        let main = base.join("main");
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

    fn strings(xs: &[&str]) -> Vec<String> {
        xs.iter().map(|x| x.to_string()).collect()
    }

    /// Build output under an ignored directory costs git once, then nothing; tracked
    /// files inside it and ignore-rule changes are still honoured.
    #[test]
    fn ignore_cache_learns_ignored_directories() {
        let dir = temp_dir("cache");
        git(&dir, &["init", "-q"]);
        std::fs::write(dir.join(".gitignore"), "target/\nnode_modules\n*.log\n").unwrap();
        for d in ["target/debug/deps", "node_modules/a/b", "src/x"] {
            std::fs::create_dir_all(dir.join(d)).unwrap();
        }
        std::fs::write(dir.join("target/keep.txt"), "x").unwrap();
        let mut cache = IgnoreCache::default();
        let build = strings(&[
            "target/debug/deps/a.o",
            "target/debug/deps/b.o",
            "target/debug",
            "node_modules/a/b/index.js",
            "src/x/out.log",
        ]);
        assert!(!cache.any_unignored(&dir, &build));
        let first = cache.git_calls;
        assert!(first <= 2, "{first}");
        // Same directories again (the next debounce batch of a running build): no git.
        let more = strings(&["target/debug/deps/c.o", "node_modules/a/b/c/d.js", "target"]);
        assert!(!cache.any_unignored(&dir, &more));
        assert_eq!(cache.git_calls, first);
        // A source file still counts (and needs git: `*.log`-style rules apply to files).
        assert!(cache.any_unignored(&dir, &strings(&["src/x/main.rs"])));
        // Tracked file inside an ignored directory: counts once the index says so.
        git(&dir, &["add", "-f", "target/keep.txt"]);
        cache.index_changed();
        assert!(cache.any_unignored(&dir, &strings(&["target/keep.txt"])));
        assert!(!cache.any_unignored(&dir, &strings(&["target/debug/deps/z.o"])));
        // Ignore rules changed: the cache is dropped and git decides again.
        std::fs::write(dir.join(".gitignore"), "node_modules\n").unwrap();
        cache.invalidate();
        assert!(cache.any_unignored(&dir, &strings(&["target/debug/deps/a.o"])));
        // A huge batch in a nested ignored directory: learned from the directories.
        let mut cache = IgnoreCache::default();
        let install: Vec<String> = (0..30_000)
            .map(|i| format!("src/x/node_modules/p{}/f{i}.js", i % 300))
            .collect();
        assert!(!cache.any_unignored(&dir, &install));
        assert!(cache.git_calls <= 2, "{}", cache.git_calls);
        // Top-level evaluation: ignored without tracked files only.
        let mut cache = IgnoreCache::default();
        std::fs::write(dir.join(".gitignore"), "target/\nnode_modules\n.venv/\n").unwrap();
        std::fs::create_dir_all(dir.join(".venv/lib")).unwrap();
        let excluded = cache.excluded_dirs(&dir, &top_level_dirs(&dir));
        let mut excluded: Vec<_> = excluded.into_iter().collect();
        excluded.sort();
        assert_eq!(excluded, strings(&[".venv", "node_modules"]));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// End to end with real file-system events, in both watch modes: changes in an
    /// ignored directory stay silent, FETCH_HEAD is noise, source edits and ref updates
    /// are reported, a new top-level directory gets watched (Selective).
    #[test]
    fn watcher_reports_relevant_changes_only() {
        use std::sync::mpsc;
        // Windows only ever uses Recursive (see the module docs).
        let modes: &[Mode] = if cfg!(windows) {
            &[DEFAULT_MODE]
        } else {
            &[Mode::Recursive, Mode::Selective]
        };
        for &mode in modes {
            let dir = temp_dir(&format!("live-{mode:?}"));
            git(&dir, &["init", "-q"]);
            std::fs::write(dir.join(".gitignore"), "node_modules/\n").unwrap();
            std::fs::create_dir_all(dir.join("node_modules/pkg")).unwrap();
            std::fs::create_dir_all(dir.join("src")).unwrap();
            std::fs::write(dir.join("src/a.rs"), "a").unwrap();
            git(&dir, &["add", "-A"]);
            git(&dir, &["commit", "-qm", "init"]);
            let (tx, rx) = mpsc::channel::<RepoChanged>();
            let tx = Mutex::new(tx);
            let emit: Emit = Box::new(move |e| {
                let _ = tx.lock().unwrap().send(e);
            });
            let gd = dir.join(".git");
            let watch = start("k".into(), dir.clone(), gd.clone(), None, mode, emit).unwrap();
            // Let FSEvents start (it may report events from just before).
            std::thread::sleep(Duration::from_millis(800));
            while rx.try_recv().is_ok() {}
            let wait = |what: &str| -> Option<RepoChanged> {
                let r = rx.recv_timeout(Duration::from_secs(5)).ok();
                eprintln!("{mode:?} {what}: {r:?}");
                r
            };
            let quiet = || rx.recv_timeout(Duration::from_millis(1200)).ok();

            for i in 0..50 {
                std::fs::write(dir.join(format!("node_modules/pkg/f{i}.js")), "x").unwrap();
            }
            std::fs::write(gd.join("FETCH_HEAD"), "x").unwrap();
            assert_eq!(quiet(), None, "{mode:?}: ignored dir / FETCH_HEAD");

            std::fs::write(dir.join("src/a.rs"), "b").unwrap();
            let ev = wait("source edit").expect("source edit reported");
            assert!(ev.worktree && ev.files && !ev.refs, "{ev:?}");
            while rx.recv_timeout(Duration::from_millis(500)).is_ok() {}

            // Only the index changes (what a `git status` / `git add` of another tool
            // does): a work-tree change without file changes.
            let index = std::fs::read(gd.join("index")).unwrap();
            std::fs::write(gd.join("index"), &index).unwrap();
            let ev = wait("index only").expect("index change reported");
            assert!(ev.worktree && !ev.files && !ev.refs, "{ev:?}");
            // The index together with an ignored file: still no file change.
            std::fs::write(dir.join("node_modules/pkg/late.js"), "x").unwrap();
            std::fs::write(gd.join("index"), &index).unwrap();
            let ev = wait("index + ignored file").expect("index change reported");
            assert!(ev.worktree && !ev.files, "{ev:?}");
            while rx.recv_timeout(Duration::from_millis(500)).is_ok() {}

            git(&dir, &["branch", "feature"]);
            let ev = wait("branch").expect("branch reported");
            assert!(ev.refs, "{ev:?}");
            while rx.recv_timeout(Duration::from_millis(500)).is_ok() {}

            // A new top-level directory, then a file inside it.
            std::fs::create_dir_all(dir.join("lib")).unwrap();
            assert!(wait("new dir").is_some());
            std::thread::sleep(Duration::from_millis(500));
            while rx.try_recv().is_ok() {}
            std::fs::write(dir.join("lib/b.rs"), "b").unwrap();
            let ev = wait("file in new dir").expect("file in new top-level dir reported");
            assert!(ev.worktree && ev.files, "{ev:?}");
            drop(watch);
            let _ = std::fs::remove_dir_all(&dir);
        }
    }

    /// `process` on its own: `files` only for unignored work-tree paths, whatever else
    /// is in the batch.
    #[test]
    fn files_flag_tells_file_changes_from_index_changes() {
        let dir = temp_dir("files-flag");
        git(&dir, &["init", "-q"]);
        std::fs::write(dir.join(".gitignore"), "build/\n").unwrap();
        std::fs::create_dir_all(dir.join("build")).unwrap();
        std::fs::write(dir.join("a.txt"), "a").unwrap();
        git(&dir, &["add", "-A"]);
        git(&dir, &["commit", "-qm", "init"]);
        let gd = dir.join(".git");
        let registry_dir = gd.join("worktrees");
        let mut h = Handler {
            key: "k".into(),
            root: dir.clone(),
            git_dir: gd.clone(),
            common: None,
            registry: registry_snapshot(&registry_dir),
            registry_dir,
            mode: Mode::Recursive,
            cache: IgnoreCache::default(),
            top: TopLevel::default(),
            debouncer: Arc::new(OnceLock::new()),
            emit: Box::new(|_| {}),
        };
        let ch = |refs, worktree, files| Changes {
            refs,
            worktree,
            files,
        };
        let (file, ignored) = (dir.join("a.txt"), dir.join("build/out.o"));
        let (index, head) = (gd.join("index"), gd.join("refs/heads/main"));
        assert_eq!(
            h.process(std::slice::from_ref(&file)),
            ch(false, true, true)
        );
        assert_eq!(
            h.process(std::slice::from_ref(&index)),
            ch(false, true, false)
        );
        assert_eq!(
            h.process(&[gd.join("info/exclude")]),
            ch(false, true, false)
        );
        assert_eq!(
            h.process(std::slice::from_ref(&ignored)),
            ch(false, false, false)
        );
        assert_eq!(
            h.process(&[index.clone(), ignored.clone()]),
            ch(false, true, false)
        );
        assert_eq!(
            h.process(&[index.clone(), file.clone()]),
            ch(false, true, true)
        );
        assert_eq!(
            h.process(&[head.clone(), index, ignored]),
            ch(true, true, false)
        );
        assert_eq!(h.process(&[head]), ch(true, false, false));
        assert_eq!(h.process(&[dir.join("gone.txt")]), ch(false, true, true));
        let json = serde_json::to_value(RepoChanged {
            repo: "k".into(),
            refs: true,
            worktree: false,
            files: false,
        })
        .unwrap();
        assert_eq!(
            json,
            serde_json::json!({"repo": "k", "refs": true, "worktree": false, "files": false})
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Adding, locking, unlocking and removing a worktree (none of which touches a
    /// ref here) reaches every open worktree of the family as a ref change, whichever
    /// worktree the command ran in; another worktree's own index does not.
    #[test]
    fn worktree_registry_changes_reach_the_whole_family() {
        use std::sync::mpsc;
        let modes: &[Mode] = if cfg!(windows) {
            &[DEFAULT_MODE]
        } else {
            &[Mode::Recursive, Mode::Selective]
        };
        for &mode in modes {
            let base = temp_dir(&format!("family-{mode:?}"));
            let main = base.join("main");
            std::fs::create_dir_all(&main).unwrap();
            git(&main, &["init", "-q"]);
            std::fs::write(main.join("a.txt"), "a").unwrap();
            git(&main, &["add", "-A"]);
            git(&main, &["commit", "-qm", "init"]);
            git(&main, &["worktree", "add", "-q", "--detach", "../wt1"]);
            let wt1 = base.join("wt1");
            let main_gd = main.join(".git");
            let wt1_gd = main_gd.join("worktrees").join("wt1");
            let watch = |key: &str, root: &Path, gd: &Path| {
                let (tx, rx) = mpsc::channel::<RepoChanged>();
                let tx = Mutex::new(tx);
                let emit: Emit = Box::new(move |e| {
                    let _ = tx.lock().unwrap().send(e);
                });
                let common = common_dir(root, gd);
                let w = start(
                    key.into(),
                    root.to_path_buf(),
                    gd.to_path_buf(),
                    common,
                    mode,
                    emit,
                )
                .unwrap();
                (w, rx)
            };
            let (w_main, rx_main) = watch("main", &main, &main_gd);
            let (w_wt1, rx_wt1) = watch("wt1", &wt1, &wt1_gd);
            std::thread::sleep(Duration::from_millis(800));
            let drain = || {
                while rx_main.recv_timeout(Duration::from_millis(600)).is_ok() {}
                while rx_wt1.try_recv().is_ok() {}
            };
            drain();
            // True if a ref change arrives within the timeout.
            let refs = |rx: &mpsc::Receiver<RepoChanged>, secs: u64| {
                let deadline = std::time::Instant::now() + Duration::from_secs(secs);
                loop {
                    let left = deadline.saturating_duration_since(std::time::Instant::now());
                    match rx.recv_timeout(left) {
                        Ok(ev) if ev.refs => return true,
                        Ok(_) => {}
                        Err(_) => return false,
                    }
                }
            };
            let both = |what: &str| {
                assert!(refs(&rx_main, 5), "{mode:?} {what}: main not notified");
                assert!(refs(&rx_wt1, 5), "{mode:?} {what}: wt1 not notified");
                drain();
            };

            git(&wt1, &["worktree", "add", "-q", "--detach", "../wt2"]);
            both("add from wt1");
            let wt2 = base.join("wt2");
            git(&main, &["worktree", "lock", "../wt2"]);
            both("lock wt2 from main");
            git(&wt2, &["worktree", "lock", "../wt1"]);
            both("lock wt1 from wt2");
            git(&wt1, &["worktree", "unlock", "../wt2"]);
            both("unlock wt2 from wt1");
            git(&main, &["worktree", "unlock", "../wt1"]);
            both("unlock wt1 from main");

            // wt2's index is its own business.
            std::fs::write(wt2.join("b.txt"), "b").unwrap();
            git(&wt2, &["add", "-A"]);
            assert!(!refs(&rx_main, 2), "{mode:?}: wt2 index woke main");
            assert!(!refs(&rx_wt1, 1), "{mode:?}: wt2 index woke wt1");

            git(&main, &["worktree", "remove", "--force", "../wt2"]);
            both("remove from main");
            drop((w_main, w_wt1));
            let _ = std::fs::remove_dir_all(&base);
        }
    }
}
