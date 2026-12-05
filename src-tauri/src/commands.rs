//! Tauri commands exposed to the frontend. All git work runs on a blocking thread
//! pool so the UI thread never waits on a git process.

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use tauri::AppHandle;
use tauri_plugin_opener::OpenerExt;

use crate::git;
use crate::validate as v;

pub(crate) type CmdResult<T> = Result<T, String>;

pub(crate) async fn blocking<T, F>(f: F) -> CmdResult<T>
where
    T: Send + 'static,
    F: FnOnce() -> CmdResult<T> + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| e.to_string())?
}

/// Used with `-z`: fields are NUL-terminated, so a record is always `LOG_FIELDS` tokens
/// whatever bytes names / subjects hold.
const LOG_FORMAT: &str = "%H%x00%P%x00%an%x00%ae%x00%at%x00%cn%x00%ce%x00%ct%x00%s";
const LOG_FIELDS: usize = 9;

// ---- Types ----

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoInfo {
    root: String,
    name: String,
    git_dir: String,
    /// The git dir shared by every worktree of the repository: `git_dir` itself for a
    /// normal repository, the main repository's `.git` for a linked worktree.
    common_dir: String,
    /// Root of the main worktree (None for a bare repository).
    main_root: Option<String>,
}

/// One entry of `git worktree list` (`WorktreeInfo` in src/api/git.ts).
#[derive(Serialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeInfo {
    /// Canonical when the directory exists, otherwise as git printed it.
    pub(crate) path: String,
    pub(crate) head: Option<String>,
    /// Short branch name (`feat/x`); None when detached or bare.
    pub(crate) branch: Option<String>,
    pub(crate) detached: bool,
    pub(crate) bare: bool,
    pub(crate) locked: bool,
    pub(crate) lock_reason: Option<String>,
    /// The directory is gone: `git worktree prune` would drop the entry.
    pub(crate) prunable: bool,
    pub(crate) prunable_reason: Option<String>,
    /// The first entry: the main worktree (or the bare repository).
    pub(crate) is_main: bool,
    /// This entry is the repository the list was read for.
    pub(crate) is_current: bool,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct RefInfo {
    kind: &'static str, // local | remote | tag
    name: String,       // short name: "feat/x", "origin/feat/x", "v1.0"
    full: String,       // refs/heads/feat/x
    sha: String,        // peeled target commit
    remote: Option<String>,
    upstream: Option<String>,
    upstream_ref: Option<String>,
    upstream_remote: Option<String>,
    upstream_remote_ref: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    tag_created_at: Option<i64>,
    ahead: u32,
    behind: u32,
    gone: bool,
    is_head: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StashInfo {
    index: u32,
    sha: String,
    parents: Vec<String>,
    time: i64,
    message: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HeadInfo {
    branch: Option<String>,
    sha: Option<String>,
    detached: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoState {
    head: HeadInfo,
    refs: Vec<RefInfo>,
    stashes: Vec<StashInfo>,
    remotes: Vec<String>,
    operation: Option<&'static str>,
    submodules: Vec<String>,
    user_name: Option<String>,
    user_email: Option<String>,
    /// Every worktree, main first; empty when there are no linked worktrees.
    worktrees: Vec<WorktreeInfo>,
}

/// A graph commit (`Commit` in src/api/git.ts), borrowing from git's output.
#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Commit<'a> {
    sha: &'a str,
    parents: Parents<'a>,
    author: &'a str,
    email: &'a str,
    time: i64,
    committer: &'a str,
    committer_email: &'a str,
    commit_time: i64,
    subject: &'a str,
}

/// `%P` (space-separated parent shas), serialized as a JSON array.
#[derive(Debug, PartialEq)]
pub struct Parents<'a>(&'a str);

impl Serialize for Parents<'_> {
    fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        s.collect_seq(self.0.split_whitespace())
    }
}

impl Parents<'_> {
    #[cfg(test)]
    fn list(&self) -> Vec<&str> {
        self.0.split_whitespace().collect()
    }
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct FileChange {
    path: String,
    old_path: Option<String>,
    status: String,
    /// Porcelain v2 submodule field ("S.M.", "SC..", ...) when the path is a submodule.
    #[serde(skip_serializing_if = "Option::is_none")]
    submodule: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitDetail {
    sha: String,
    parents: Vec<String>,
    author: String,
    email: String,
    time: i64,
    committer: String,
    committer_email: String,
    commit_time: i64,
    message: String,
    files: Vec<FileChange>,
    /// Files only present in a stash's untracked-files commit (3rd parent).
    untracked: Vec<FileChange>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Conflict {
    path: String,
    xy: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkStatus {
    staged: Vec<FileChange>,
    unstaged: Vec<FileChange>,
    conflicted: Vec<Conflict>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffRequest {
    kind: String, // unstaged | staged | untracked | commit
    path: String,
    old_path: Option<String>,
    sha: Option<String>,
    parent: Option<String>, // commit kind: parent sha, None = root, "EMPTY" = empty tree
    context: u32,
    ignore_whitespace: bool,
    /// Soft output limit in bytes (clamped to `MAX_DIFF`, the default); beyond it the
    /// result is `too_large`.
    #[serde(default)]
    max_bytes: Option<f64>,
}

impl DiffRequest {
    fn limit(&self) -> usize {
        match self.max_bytes {
            Some(n) if n.is_finite() && n >= 0.0 => (n.min(MAX_DIFF as f64)) as usize,
            _ => MAX_DIFF,
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffResult {
    text: String,
    binary: bool,
    too_large: bool,
    /// The diff is not valid UTF-8: patches built from `text` would corrupt the file.
    lossy: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BlameCommit {
    author: String,
    email: String,
    time: i64,
    summary: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BlameLine {
    sha: String,
    text: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BlameResult {
    commits: HashMap<String, BlameCommit>,
    lines: Vec<BlameLine>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryEntry {
    sha: String,
    parents: Vec<String>,
    author: String,
    email: String,
    time: i64,
    subject: String,
    path: String,
    old_path: Option<String>,
    status: String,
}

// ---- Parsing helpers ----

/// Parse `git log -z --format=LOG_FORMAT` output. Lazy: commits borrow from `out`.
fn parse_log(out: &str) -> impl Iterator<Item = Commit<'_>> {
    let out = out.strip_suffix('\0').unwrap_or(out);
    let mut toks = out.split('\0').filter(|_| !out.is_empty());
    std::iter::from_fn(move || {
        // An incomplete trailing record (which git never writes) is dropped.
        let mut f = [""; LOG_FIELDS];
        for field in f.iter_mut() {
            *field = toks.next()?;
        }
        Some(Commit {
            sha: f[0].trim_start_matches(['\n', '\r']),
            parents: Parents(f[1]),
            author: f[2],
            email: f[3],
            time: f[4].parse().unwrap_or(0),
            committer: f[5],
            committer_email: f[6],
            commit_time: f[7].parse().unwrap_or(0),
            subject: f[8],
        })
    })
}

/// Serializes `git log` output as a JSON array without collecting the commits first.
struct LogJson<'a>(&'a str);

impl Serialize for LogJson<'_> {
    fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        s.collect_seq(parse_log(self.0))
    }
}

fn parse_name_status_z(out: &str) -> Vec<FileChange> {
    let mut res = Vec::new();
    let mut it = out.split('\0').filter(|s| !s.is_empty());
    while let Some(st) = it.next() {
        let code = st.chars().next().unwrap_or('M');
        if code == 'R' || code == 'C' {
            let old = it.next().unwrap_or_default().to_string();
            let new = it.next().unwrap_or_default().to_string();
            res.push(FileChange {
                path: new,
                old_path: Some(old),
                status: code.to_string(),
                submodule: None,
            });
        } else if let Some(p) = it.next() {
            res.push(FileChange {
                path: p.to_string(),
                old_path: None,
                status: code.to_string(),
                submodule: None,
            });
        }
    }
    res
}

fn parse_track(track: &str) -> (u32, u32, bool) {
    let mut ahead = 0;
    let mut behind = 0;
    if track.trim() == "gone" {
        return (0, 0, true);
    }
    for part in track.split(',') {
        let part = part.trim();
        if let Some(n) = part.strip_prefix("ahead ") {
            ahead = n.parse().unwrap_or(0);
        } else if let Some(n) = part.strip_prefix("behind ") {
            behind = n.parse().unwrap_or(0);
        }
    }
    (ahead, behind, false)
}

fn head_exists(repo: &Path) -> bool {
    git::try_run(repo, &["rev-parse", "-q", "--verify", "HEAD"]).is_some()
}

/// Current HEAD commit (None when unborn) and branch (None when detached).
fn head_position(repo: &Path) -> (Option<String>, Option<String>) {
    let head = git::try_run(repo, &["rev-parse", "-q", "--verify", "HEAD^{commit}"])
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let branch = git::try_run(repo, &["symbolic-ref", "-q", "--short", "HEAD"])
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    (head, branch)
}

fn git_dir(repo: &Path) -> PathBuf {
    git::try_run(repo, &["rev-parse", "--absolute-git-dir"])
        .map(|s| PathBuf::from(s.trim()))
        .unwrap_or_else(|| repo.join(".git"))
}

/// Canonical, simplified form of a path that may not exist (then as given).
fn canonical(p: &Path) -> PathBuf {
    std::fs::canonicalize(p)
        .map(v::simplify)
        .unwrap_or_else(|_| native_separators(v::simplify(p.to_path_buf())))
}

/// For paths that can't be canonicalized: git prints `C:/x/y` on Windows, canonical
/// paths are `C:\x\y`, and the two must compare equal as strings in the UI.
fn native_separators(p: PathBuf) -> PathBuf {
    if cfg!(windows) {
        // `/` is never part of a file name on Windows
        PathBuf::from(p.to_string_lossy().replace('/', "\\"))
    } else {
        p
    }
}

/// The common git dir from what `git rev-parse --git-common-dir` printed in `repo`
/// (relative to it for the main worktree, absolute for a linked one).
fn resolve_common_dir(repo: &Path, printed: &str) -> PathBuf {
    canonical(&repo.join(printed.trim_end_matches(['\n', '\r'])))
}

/// Undo git's C-style quoting (`"why\ntwo"`), which porcelain output without `-z`
/// applies to values with special characters. Anything else is returned as is.
fn unquote_c_style(s: &str) -> String {
    let Some(inner) = s.strip_prefix('"').and_then(|r| r.strip_suffix('"')) else {
        return s.to_string();
    };
    let b = inner.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] != b'\\' || i + 1 == b.len() {
            out.push(b[i]);
            i += 1;
            continue;
        }
        i += 1;
        let octal = |c: u8| (b'0'..=b'7').contains(&c);
        if octal(b[i]) {
            let mut n = 0u32;
            let mut len = 0;
            while len < 3 && i < b.len() && octal(b[i]) {
                n = n * 8 + u32::from(b[i] - b'0');
                i += 1;
                len += 1;
            }
            out.push(n as u8);
            continue;
        }
        out.push(match b[i] {
            b'a' => 0x07,
            b'b' => 0x08,
            b'f' => 0x0c,
            b'n' => b'\n',
            b'r' => b'\r',
            b't' => b'\t',
            b'v' => 0x0b,
            c => c,
        });
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Parse `git worktree list --porcelain` (`nul`: with `-z`). Paths are as git printed
/// them; `is_main` / `is_current` are left for `list_worktrees`.
fn parse_worktrees(out: &str, nul: bool) -> Vec<WorktreeInfo> {
    let mut res = Vec::new();
    let mut cur: Option<WorktreeInfo> = None;
    for line in out.split(if nul { '\0' } else { '\n' }) {
        let line = if nul {
            line
        } else {
            line.strip_suffix('\r').unwrap_or(line)
        };
        if line.is_empty() {
            res.extend(cur.take());
            continue;
        }
        let (key, val) = line.split_once(' ').unwrap_or((line, ""));
        if key == "worktree" {
            res.extend(cur.take());
            cur = Some(WorktreeInfo {
                path: val.to_string(),
                ..Default::default()
            });
            continue;
        }
        let Some(w) = cur.as_mut() else { continue };
        // Only the reasons are quoted (and only without `-z`).
        let reason = || {
            let text = if nul {
                val.to_string()
            } else {
                unquote_c_style(val)
            };
            (!text.is_empty()).then_some(text)
        };
        match key {
            "HEAD" => w.head = Some(val.to_string()),
            "branch" => w.branch = Some(val.strip_prefix("refs/heads/").unwrap_or(val).to_string()),
            "detached" => w.detached = true,
            "bare" => w.bare = true,
            "locked" => {
                w.locked = true;
                w.lock_reason = reason();
            }
            "prunable" => {
                w.prunable = true;
                w.prunable_reason = reason();
            }
            _ => {}
        }
    }
    res.extend(cur);
    res
}

/// `git worktree list --porcelain -z` works (git >= 2.36). Cleared for good the first
/// time `-z` fails and the plain form succeeds.
static WORKTREE_LIST_Z: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(true);

/// Every worktree of `repo`'s repository (`repo`: a canonical root) in git's order:
/// main first, then linked ones sorted by path.
pub(crate) fn list_worktrees(repo: &Path) -> CmdResult<Vec<WorktreeInfo>> {
    use std::sync::atomic::Ordering;
    let z = WORKTREE_LIST_Z.load(Ordering::Relaxed).then(|| {
        git::exec(repo, &["worktree", "list", "--porcelain", "-z"], None)
            .ok()
            .filter(|o| o.code == 0)
    });
    let mut list = match z.flatten() {
        Some(out) => parse_worktrees(&out.stdout_str(), true),
        None => {
            let out = git::run(repo, &["worktree", "list", "--porcelain"])?;
            WORKTREE_LIST_Z.store(false, Ordering::Relaxed);
            parse_worktrees(&out, false)
        }
    };
    for (i, w) in list.iter_mut().enumerate() {
        let path = canonical(Path::new(&w.path));
        w.is_main = i == 0;
        w.is_current = path == repo;
        w.path = path.to_string_lossy().into_owned();
    }
    Ok(list)
}

/// True if linked worktrees are registered (their directories may be gone).
fn has_linked_worktrees(common: &Path) -> bool {
    std::fs::read_dir(common.join("worktrees")).is_ok_and(|mut d| d.next().is_some())
}

/// Root of the main worktree: the parent of a `.git` common dir; otherwise `repo` when
/// it is the main worktree (its git dir `gd` is the common dir), else git's first entry.
/// None for a bare repository, or when git only names the git dir (linked worktree of a
/// separate-git-dir repository without `core.worktree`).
fn main_root(repo: &Path, gd: &Path, common: &Path) -> Option<PathBuf> {
    if common.file_name().is_some_and(|n| n == ".git") {
        return common.parent().map(Path::to_path_buf);
    }
    let first = list_worktrees(repo).ok()?.into_iter().next()?;
    if first.bare {
        return None;
    }
    if canonical(gd) == common {
        return Some(repo.to_path_buf());
    }
    let path = PathBuf::from(first.path);
    if path != common {
        return path.is_dir().then_some(path);
    }
    // git printed the git dir: `core.worktree` (set for submodules) says where the
    // work tree is, relative to the git dir.
    let gd_arg = format!("--git-dir={}", common.display());
    let configured = git::try_run(common, &[&gd_arg, "config", "--get", "core.worktree"])?;
    let root = canonical(&common.join(configured.trim_end_matches(['\n', '\r'])));
    (root != common && root.is_dir()).then_some(root)
}

fn empty_tree(repo: &Path) -> Result<String, String> {
    git::run_stdin(repo, &["hash-object", "-t", "tree", "--stdin"], b"")
        .map(|s| s.trim().to_string())
}

fn has_unmerged(repo: &Path) -> bool {
    git::try_run(repo, &["ls-files", "-u", "-z"]).is_some_and(|s| !s.is_empty())
}

/// The operation in progress, as reported to the UI (`Operation` in git.ts). `gd` is
/// the repository's (absolute) git dir.
pub(crate) fn operation_in_progress(repo: &Path, gd: &Path) -> Option<&'static str> {
    if gd.join("rebase-apply").join("applying").exists() {
        return Some("am");
    }
    if gd.join("rebase-merge").exists() || gd.join("rebase-apply").exists() {
        return Some("rebase");
    }
    if gd.join("MERGE_HEAD").exists() {
        return Some("merge");
    }
    if gd.join("CHERRY_PICK_HEAD").exists() {
        return Some("cherry-pick");
    }
    if gd.join("REVERT_HEAD").exists() {
        return Some("revert");
    }
    // A multi-commit cherry-pick / revert stopped between commits: work still queued.
    if let Ok(todo) = std::fs::read_to_string(gd.join("sequencer").join("todo")) {
        let first = todo
            .lines()
            .map(str::trim)
            .find(|l| !l.is_empty() && !l.starts_with('#'))
            .and_then(|l| l.split_whitespace().next())
            .unwrap_or("");
        return Some(if first == "revert" {
            "revert"
        } else {
            "cherry-pick"
        });
    }
    // A conflicted `merge --squash` writes no MERGE_HEAD.
    if gd.join("SQUASH_MSG").exists() && has_unmerged(repo) {
        return Some("merge");
    }
    if gd.join("BISECT_LOG").exists() {
        return Some("bisect");
    }
    None
}

// ---- Repository / read commands ----

#[tauri::command]
pub async fn resolve_repo(path: String) -> CmdResult<RepoInfo> {
    blocking(move || {
        let dir = v::dir(&path)?;
        let out = git::exec(&dir, &["rev-parse", "--show-toplevel"], None)?;
        if out.code != 0 {
            let err = out.stderr.to_ascii_lowercase();
            if err.contains("dubious ownership") || err.contains("safe.directory") {
                // Never add the exception ourselves: trusting a folder owned by someone else
                // is the user's decision.
                return Err(format!(
                    "该仓库目录的所有者不是当前用户，git 出于安全考虑拒绝访问（dubious ownership）。\n如果你信任这个目录，请在终端中自行运行：\ngit config --global --add safe.directory '{}'",
                    dir.display()
                ));
            }
            return Err(format!("不是 git 仓库：{}", dir.display()));
        }
        let root = out.stdout_str();
        let root = v::simplify(PathBuf::from(root.trim()));
        let root = std::fs::canonicalize(&root)
            .map(v::simplify)
            .unwrap_or(root);
        let gd = git_dir(&root);
        let common = git::try_run(&root, &["rev-parse", "--git-common-dir"])
            .filter(|s| !s.trim().is_empty())
            .map(|s| resolve_common_dir(&root, &s))
            .unwrap_or_else(|| gd.clone());
        let main_root = main_root(&root, &gd, &common);
        let name = root
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| root.to_string_lossy().into_owned());
        Ok(RepoInfo {
            root: root.to_string_lossy().into_owned(),
            name,
            git_dir: gd.to_string_lossy().into_owned(),
            common_dir: common.to_string_lossy().into_owned(),
            main_root: main_root.map(|p| p.to_string_lossy().into_owned()),
        })
    })
    .await
}

#[tauri::command]
pub async fn init_repo(path: String) -> CmdResult<()> {
    blocking(move || {
        let _tx = git::try_enter_git_op()?;
        let dir = v::dir(&path)?;
        git::run(&dir, &["init"]).map(|_| ())
    })
    .await
}

/// Clone into `<parent>/<name>`. `on_progress` gets git's progress lines ("Receiving
/// objects:  45% (…)"), at most about ten a second plus every line that finishes a phase.
#[tauri::command]
pub async fn clone_repo(
    url: String,
    parent: String,
    name: String,
    ssh_alias: Option<String>,
    on_progress: tauri::ipc::Channel<String>,
) -> CmdResult<String> {
    blocking(move || {
        let _tx = git::try_enter_git_op()?;
        let url = match ssh_alias
            .as_deref()
            .map(str::trim)
            .filter(|a| !a.is_empty())
        {
            Some(alias) => crate::ssh::rewrite_clone_url(&url, alias)?,
            None => url,
        };
        let url = v::clone_url(&url)?;
        let parent = v::dir(&parent)?;
        let name = name.trim().to_string();
        if name.is_empty()
            || name.starts_with('-')
            || name.starts_with('.')
            || name.contains(['/', '\\', '\0', ':'])
        {
            return Err(format!("非法的目录名：{name}"));
        }
        let target = parent.join(&name);
        if target.exists() {
            return Err(format!("目标目录已存在：{}", target.display()));
        }
        let args = ["clone", "--progress", "--", &url, &name];
        let mut last: Option<std::time::Instant> = None;
        let send = move |line: &str| {
            let due = last.is_none_or(|t| t.elapsed() >= std::time::Duration::from_millis(100));
            if due || line.ends_with("done.") {
                last = Some(std::time::Instant::now());
                let _ = on_progress.send(redact_credentials(line));
            }
        };
        redact_result(git::run_verbose_progress(&parent, &args, Box::new(send)))?;
        Ok(target.to_string_lossy().into_owned())
    })
    .await
}

/// URLs of one remote for the edit dialog, as git reads them from its config (no
/// `insteadOf` rewriting).
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteUrls {
    /// The URL git fetches from (the first one when several are configured).
    url: String,
    /// Separate push URL, when one is configured (the first of several).
    push_url: Option<String>,
    /// False when the URL can't be changed here (see `RemoteConfig`).
    url_editable: bool,
    push_url_editable: bool,
}

/// What git's config holds for one remote. A key is editable only when the repository's
/// own config file is the sole source of at most one value: `git remote set-url` can't
/// change included / global / per-worktree values, and several values are ambiguous.
struct RemoteConfig {
    url: Vec<String>,
    push_url: Vec<String>,
    /// All entries are in the repository's own config file.
    local: bool,
    url_editable: bool,
    push_url_editable: bool,
}

fn remote_config(repo: &Path, name: &str) -> Result<RemoteConfig, String> {
    let section = format!("remote.{name}");
    let entries = |local| -> Result<Vec<(String, String)>, String> {
        let mut args = vec!["config"];
        if local {
            args.extend(["--local", "--no-includes"]);
        }
        args.extend(["--null", "--get-regexp", r"^remote\."]);
        let out = git::exec(repo, &args, None)?;
        match out.code {
            0 => Ok(out
                .stdout_str()
                .split('\0')
                .filter_map(|entry| {
                    let (key, value) = entry.split_once('\n').unwrap_or((entry, ""));
                    let (key_section, variable) = key.rsplit_once('.')?;
                    (key_section == section).then(|| (variable.to_string(), value.to_string()))
                })
                .collect()),
            1 if out.stderr.is_empty() => Ok(Vec::new()),
            _ => Err(redact_credentials(&out.message())),
        }
    };
    let all = entries(false)?;
    let local = entries(true)?;
    fn values(entries: &[(String, String)], name: &str) -> Vec<String> {
        entries
            .iter()
            .filter(|(key, _)| key == name)
            .map(|(_, value)| value.clone())
            .collect()
    }
    let url = values(&all, "url");
    let push_url = values(&all, "pushurl");
    Ok(RemoteConfig {
        local: !local.is_empty() && all == local,
        url_editable: url.len() == 1 && url == values(&local, "url"),
        push_url_editable: push_url.len() <= 1 && push_url == values(&local, "pushurl"),
        url,
        push_url,
    })
}

/// Hide the user-info part of URLs (`https://user:token@host/…` -> `https://***@host/…`)
/// in text shown to the user: git echoes the URL it was given in its error messages.
pub(crate) fn redact_credentials(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(i) = rest.find("://") {
        let (head, tail) = rest.split_at(i + 3);
        out.push_str(head);
        let end = tail
            .find(|c: char| {
                matches!(c, '/' | '?' | '#' | '\'' | '"' | ')' | '>' | '`') || c.is_whitespace()
            })
            .unwrap_or(tail.len());
        let authority = &tail[..end];
        match authority.rfind('@') {
            Some(at) => {
                out.push_str("***");
                out.push_str(&authority[at..]);
            }
            None => out.push_str(authority),
        }
        rest = &tail[end..];
    }
    out.push_str(rest);
    out
}

fn redact_result(res: Result<String, String>) -> Result<String, String> {
    res.map(|s| redact_credentials(&s))
        .map_err(|e| redact_credentials(&e))
}

#[tauri::command]
pub async fn remote_urls(repo: String, name: String) -> CmdResult<RemoteUrls> {
    blocking(move || {
        let repo = v::dir(&repo)?;
        let n = v::remote(&name)?;
        let cfg = remote_config(&repo, &n)?;
        Ok(RemoteUrls {
            url: cfg
                .url
                .first()
                .map(|url| redact_credentials(url))
                .ok_or_else(|| format!("remote {n} 不存在或没有配置 URL"))?,
            push_url: cfg.push_url.first().map(|url| redact_credentials(url)),
            url_editable: cfg.url_editable,
            push_url_editable: cfg.push_url_editable,
        })
    })
    .await
}

/// An existing remote other than `except` whose name equals `name` ignoring case: two
/// such remotes would share `refs/remotes/<name>/` on case-insensitive file systems.
pub(crate) fn remote_name_clash(
    repo: &Path,
    name: &str,
    except: Option<&str>,
) -> Result<Option<String>, String> {
    let wanted = name.to_lowercase();
    Ok(git::run(repo, &["remote"])?
        .lines()
        .map(str::trim)
        .find(|l| Some(*l) != except && l.to_lowercase() == wanted)
        .map(str::to_string))
}

/// `git remote rename`. A case-only change (`origin` -> `Origin`) goes through a
/// temporary name: done directly, git fails on a case-insensitive file system after
/// renaming the config section, leaving branches without their upstream.
fn rename_remote(repo: &Path, old: &str, new: &str) -> Result<(), String> {
    if old.to_lowercase() != new.to_lowercase() {
        return git::run_verbose(repo, &["remote", "rename", old, new]).map(|_| ());
    }
    let mut tmp = format!("{new}-gitdiff-renaming");
    while remote_name_clash(repo, &tmp, None)?.is_some() {
        tmp.push('_');
    }
    git::run_verbose(repo, &["remote", "rename", old, &tmp])?;
    git::run_verbose(repo, &["remote", "rename", &tmp, new])
        .map(|_| ())
        .map_err(|e| {
            // Back to the old name; if even that fails, say what the remote is called now.
            match git::run_verbose(repo, &["remote", "rename", &tmp, old]) {
                Ok(_) => e,
                Err(_) => format!("{e}\nremote 目前名为 {tmp}，请手动改名。"),
            }
        })
}

/// Rename a remote and / or change its URLs. Everything that can be checked is checked
/// before the first write, so a refused edit leaves the remote exactly as it was.
fn edit_remote(
    r: &Path,
    name: &str,
    new_name: &str,
    url: Option<&str>,
    push_url: Option<&str>,
) -> Result<String, String> {
    let old = v::remote(name)?;
    let new = v::remote(new_name.trim())?;
    let url = url.map(v::clone_url).transpose()?;
    // None = leave as is, Some(None) = remove the separate push URL.
    let push = match push_url.map(str::trim) {
        None => None,
        Some("") => Some(None),
        Some(p) => Some(Some(v::clone_url(p)?)),
    };
    let cfg = remote_config(r, &old)?;
    if cfg.url.is_empty() {
        return Err(format!("remote {old} 不存在或没有配置 URL"));
    }
    let locked = |what: &str| {
        format!(
            "remote {old} 的{what}有多个值，或定义在仓库配置文件之外（include / 全局配置），无法在这里修改，请直接编辑 git 配置。未做任何改动。"
        )
    };
    if new != old {
        if !cfg.local {
            return Err(locked("配置"));
        }
        if let Some(other) = remote_name_clash(r, &new, Some(&old))? {
            return Err(format!("remote {other} 已存在"));
        }
    }
    if url.is_some() && !cfg.url_editable {
        return Err(locked(" URL "));
    }
    if push.is_some() && !cfg.push_url_editable {
        return Err(locked("推送 URL "));
    }

    if new != old {
        rename_remote(r, &old, &new)?;
    }
    if let Some(u) = &url {
        git::run_verbose(r, &["remote", "set-url", &new, u])?;
    }
    match &push {
        Some(Some(p)) => {
            git::run_verbose(r, &["remote", "set-url", "--push", &new, p])?;
        }
        Some(None) => {
            let key = format!("remote.{new}.pushurl");
            if !cfg.push_url.is_empty() {
                git::run_verbose(r, &["config", "--local", "--unset-all", &key])?;
            }
            // Never report success while git would still push somewhere else.
            if !remote_config(r, &new)?.push_url.is_empty() {
                return Err(format!("remote {new} 仍然配置了单独的推送 URL，未能移除"));
            }
        }
        None => {}
    }
    Ok(String::new())
}

#[tauri::command]
pub async fn repo_state(repo: String) -> CmdResult<RepoState> {
    blocking(move || repo_state_sync(&v::dir(&repo)?)).await
}

/// One `RefInfo` from a `for-each-ref` line (`REF_FORMAT` fields), None for refs the UI
/// doesn't list (`<remote>/HEAD`, refs outside heads / remotes / tags).
fn parse_ref_line(line: &str) -> Option<RefInfo> {
    let f: Vec<&str> = line.split('\0').collect();
    if f.len() < 6 {
        return None;
    }
    let full = f[0];
    let target = if f[2].is_empty() { f[1] } else { f[2] };
    let (kind, name, remote) = if let Some(n) = full.strip_prefix("refs/heads/") {
        ("local", n.to_string(), None)
    } else if let Some(n) = full.strip_prefix("refs/remotes/") {
        if n.ends_with("/HEAD") {
            return None;
        }
        let remote = n.split('/').next().map(String::from);
        ("remote", n.to_string(), remote)
    } else {
        ("tag", full.strip_prefix("refs/tags/")?.to_string(), None)
    };
    let (ahead, behind, gone) = parse_track(f[4]);
    Some(RefInfo {
        kind,
        name,
        full: full.to_string(),
        sha: target.to_string(),
        remote,
        upstream: Some(f[3].to_string()).filter(|s| !s.is_empty()),
        upstream_ref: f.get(6).filter(|s| !s.is_empty()).map(|s| s.to_string()),
        upstream_remote: f.get(7).filter(|s| !s.is_empty()).map(|s| s.to_string()),
        upstream_remote_ref: f.get(8).filter(|s| !s.is_empty()).map(|s| s.to_string()),
        tag_created_at: if kind == "tag" {
            f.get(9).and_then(|s| s.parse().ok())
        } else {
            None
        },
        ahead,
        behind,
        gone,
        is_head: f[5] == "*",
    })
}

/// `for-each-ref` format for `parse_ref_line`. `%(upstream:track)` is most of the cost
/// (~35 ms for 150 tracking branches, 20k commits) but the UI shows it on every branch.
const REF_FORMAT: &str = "--format=%(refname)%00%(objectname)%00%(*objectname)%00%(upstream:short)%00%(upstream:track,nobracket)%00%(HEAD)%00%(upstream)%00%(upstream:remotename)%00%(upstream:remoteref)%00%(if:equals=refs/tags)%(refname:rstrip=-2)%(then)%(creatordate:unix)%(end)";

/// user.name / user.email / remote names from one `git config -z --get-regexp` process.
#[derive(Default, Debug, PartialEq)]
struct ConfigInfo {
    user_name: Option<String>,
    user_email: Option<String>,
    /// Sorted and unique, like `git remote`.
    remotes: Vec<String>,
}

const CONFIG_REGEXP: &str = r"^(user\.(name|email)$|remote\..+\.)";

/// Parse `git config -z --get-regexp CONFIG_REGEXP` (`key\nvalue\0`, or `key\0` without
/// value). Like `git config <key>` the last value wins; a value-less last one gives None.
fn parse_config_info(out: &str) -> ConfigInfo {
    let mut info = ConfigInfo::default();
    for entry in out.split('\0').filter(|e| !e.is_empty()) {
        let (key, value) = match entry.split_once('\n') {
            Some((k, v)) => (k, Some(v.trim().to_string())),
            None => (entry, None),
        };
        match key {
            "user.name" => info.user_name = value,
            "user.email" => info.user_email = value,
            // `remote.<name>.<var>`: the name may contain dots.
            _ => {
                if let Some((name, _)) = key
                    .strip_prefix("remote.")
                    .and_then(|rest| rest.rsplit_once('.'))
                {
                    if !name.is_empty() {
                        info.remotes.push(name.to_string());
                    }
                }
            }
        }
    }
    info.remotes.sort();
    info.remotes.dedup();
    info
}

/// `repo_state` without the thread hop: typically 4 git processes, plus one each for
/// stashes, a .gitmodules and linked worktrees.
fn repo_state_sync(repo: &Path) -> CmdResult<RepoState> {
    // git dir, common dir and HEAD's commit in one process. With an unborn HEAD
    // `--verify` fails after the directories were printed.
    let rp = git::exec(
        repo,
        &[
            "rev-parse",
            "--absolute-git-dir",
            "--git-common-dir",
            "-q",
            "--verify",
            "HEAD",
        ],
        None,
    )?;
    let rp_out = rp.stdout_str();
    let mut rp_lines = rp_out.lines();
    let gd = rp_lines
        .next()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| repo.join(".git"));
    let common = rp_lines
        .next()
        .filter(|l| !l.trim().is_empty())
        .map(|l| resolve_common_dir(repo, l))
        .unwrap_or_else(|| gd.clone());
    let sha = rp_lines
        .next()
        .filter(|_| rp.code == 0)
        .map(|s| s.trim().to_string());
    let branch = git::try_run(repo, &["symbolic-ref", "-q", "--short", "HEAD"])
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let detached = branch.is_none() && sha.is_some();

    // refs/stash too, only to know whether listing stashes is needed at all.
    let out = git::run(
        repo,
        &[
            "for-each-ref",
            REF_FORMAT,
            "refs/heads",
            "refs/remotes",
            "refs/tags",
            "refs/stash",
        ],
    )?;
    let mut has_stash = false;
    let mut refs = Vec::new();
    for line in out.lines() {
        match parse_ref_line(line) {
            Some(r) => refs.push(r),
            None => has_stash |= line.starts_with("refs/stash\0"),
        }
    }

    // What `git stash list` runs, minus its extra process: the reflog of refs/stash.
    let stash_out = if has_stash {
        git::try_run(
            repo,
            &[
                "log",
                "-g",
                "--first-parent",
                "--format=%H%x00%P%x00%ct%x00%s",
                "refs/stash",
                "--",
            ],
        )
        .unwrap_or_default()
    } else {
        String::new()
    };
    let stashes = stash_out
        .lines()
        .enumerate()
        .filter_map(|(i, l)| {
            let f: Vec<&str> = l.splitn(4, '\0').collect();
            (f.len() == 4).then(|| StashInfo {
                index: i as u32,
                sha: f[0].to_string(),
                parents: f[1].split_whitespace().map(String::from).collect(),
                time: f[2].parse().unwrap_or(0),
                message: f[3].to_string(),
            })
        })
        .collect();

    let config = parse_config_info(
        &git::try_run(repo, &["config", "-z", "--get-regexp", CONFIG_REGEXP]).unwrap_or_default(),
    );

    let operation = operation_in_progress(repo, &gd);

    let submodules = if repo.join(".gitmodules").exists() {
        // `-z`: each entry is `key\nvalue\0`, so paths with spaces stay intact.
        git::try_run(
            repo,
            &[
                "config",
                "-z",
                "--file",
                ".gitmodules",
                "--get-regexp",
                r"^submodule\..*\.path$",
            ],
        )
        .unwrap_or_default()
        .split('\0')
        .filter_map(|e| e.split_once('\n').map(|(_, p)| p.to_string()))
        .filter(|p| !p.is_empty())
        .collect()
    } else {
        Vec::new()
    };

    // Runs on every refresh: only ask git when `<common>/worktrees` has entries. An
    // empty list (not even the main worktree) means "no linked worktrees".
    let worktrees = if has_linked_worktrees(&common) {
        list_worktrees(repo).unwrap_or_default()
    } else {
        Vec::new()
    };

    Ok(RepoState {
        head: HeadInfo {
            branch,
            sha,
            detached,
        },
        refs,
        stashes,
        remotes: config.remotes,
        operation,
        submodules,
        user_name: config.user_name,
        user_email: config.user_email,
        worktrees,
    })
}

/// Commit graph data. `tips` empty => all branches, remotes, tags and HEAD. Returns the
/// JSON of `Commit[]` (pre-serialized: see `log_json`).
#[tauri::command]
pub async fn log(repo: String, tips: Vec<String>, limit: u32) -> CmdResult<tauri::ipc::Response> {
    log_json(repo, tips, limit)
        .await
        .map(tauri::ipc::Response::new)
}

/// `log` as a JSON string, serialized straight from git's output: for 5000 commits that
/// saves ~40k allocations and ~3 MB of copies (measured by `perf_repo_state_and_log`).
pub async fn log_json(repo: String, tips: Vec<String>, limit: u32) -> CmdResult<String> {
    blocking(move || {
        let repo = v::dir(&repo)?;
        let tips = tips
            .iter()
            .map(|t| v::rev(t))
            .collect::<Result<Vec<_>, _>>()?;
        let limit = format!("--max-count={}", limit.clamp(1, 200_000));
        let fmt = format!("--format={LOG_FORMAT}");
        let mut args: Vec<&str> = vec!["log", "-z", "--date-order", &limit, &fmt];
        if tips.is_empty() {
            args.extend(["--branches", "--remotes", "--tags"]);
        } else {
            args.extend(tips.iter().map(String::as_str));
        }
        let rest = args.len();
        // HEAD optimistically (saves a check); only an unborn HEAD makes this fail.
        if tips.is_empty() {
            args.push("HEAD");
        }
        args.push("--");
        let mut o = git::exec(&repo, &args, None)?;
        if o.code != 0 && tips.is_empty() && !head_exists(&repo) {
            args.remove(rest);
            o = git::exec(&repo, &args, None)?;
            // Empty repository / no refs at all.
            if o.code != 0 {
                return Ok("[]".to_string());
            }
        }
        if o.code != 0 {
            return Err(o.message());
        }
        // No copy when valid UTF-8 (only broken commits make it invalid).
        let out = String::from_utf8(o.stdout)
            .unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned());
        serde_json::to_string(&LogJson(&out)).map_err(|e| e.to_string())
    })
    .await
}

#[tauri::command]
pub async fn commit_detail(repo: String, sha: String) -> CmdResult<CommitDetail> {
    blocking(move || {
        let repo = v::dir(&repo)?;
        let sha = v::sha(&sha)?;
        let out = git::run(
            &repo,
            &[
                "show",
                "-s",
                "--format=%H%x00%P%x00%an%x00%ae%x00%at%x00%cn%x00%ce%x00%ct%x00%B",
                &sha,
                "--",
            ],
        )?;
        let f: Vec<&str> = out.splitn(9, '\0').collect();
        if f.len() < 9 {
            return Err("无法解析提交".into());
        }
        let parents: Vec<String> = f[1].split_whitespace().map(String::from).collect();
        let files_out = if let Some(p) = parents.first() {
            git::run(
                &repo,
                &["diff-tree", "-r", "-M", "-z", "--name-status", p, &sha],
            )?
        } else {
            git::run(
                &repo,
                &[
                    "diff-tree",
                    "--root",
                    "--no-commit-id",
                    "-r",
                    "-M",
                    "-z",
                    "--name-status",
                    &sha,
                ],
            )?
        };
        // A stash commit's third parent holds untracked files.
        let mut untracked = Vec::new();
        if parents.len() == 3 {
            let is_stash = git::try_run(&repo, &["stash", "list", "--format=%H"])
                .map(|s| s.lines().any(|l| l.trim() == sha))
                .unwrap_or(false);
            if is_stash {
                if let Some(out) =
                    git::try_run(&repo, &["ls-tree", "-r", "-z", "--name-only", &parents[2]])
                {
                    untracked = out
                        .split('\0')
                        .filter(|s| !s.is_empty())
                        .map(|p| FileChange {
                            path: p.to_string(),
                            old_path: None,
                            status: "A".into(),
                            submodule: None,
                        })
                        .collect();
                }
            }
        }
        Ok(CommitDetail {
            sha: f[0].to_string(),
            parents,
            author: f[2].to_string(),
            email: f[3].to_string(),
            time: f[4].parse().unwrap_or(0),
            committer: f[5].to_string(),
            committer_email: f[6].to_string(),
            commit_time: f[7].parse().unwrap_or(0),
            message: f[8].trim_end().to_string(),
            files: parse_name_status_z(&files_out),
            untracked,
        })
    })
    .await
}

#[tauri::command]
pub async fn status(repo: String) -> CmdResult<WorkStatus> {
    blocking(move || {
        let repo = v::dir(&repo)?;
        status_sync(&repo)
    })
    .await
}

fn status_sync(repo: &Path) -> CmdResult<WorkStatus> {
    let out = git::run(
        repo,
        &["status", "--porcelain=v2", "-z", "--untracked-files=all"],
    )?;
    let mut staged = Vec::new();
    let mut unstaged = Vec::new();
    let mut conflicted = Vec::new();
    let mut toks = out.split('\0');
    while let Some(t) = toks.next() {
        if t.is_empty() {
            continue;
        }
        match t.as_bytes()[0] {
            b'1' | b'2' => {
                let n = if t.starts_with('1') { 9 } else { 10 };
                let parts: Vec<&str> = t.splitn(n, ' ').collect();
                if parts.len() < n {
                    continue;
                }
                let xy: Vec<char> = parts[1].chars().collect();
                let path = parts[n - 1].to_string();
                // `<sub>`: "N..." for a non-submodule, "S<c><m><u>" for a submodule.
                let submodule = Some(parts[2].to_string()).filter(|s| s.starts_with('S'));
                let orig = if t.starts_with('2') {
                    toks.next().map(String::from)
                } else {
                    None
                };
                if xy[0] != '.' {
                    staged.push(FileChange {
                        path: path.clone(),
                        old_path: if xy[0] == 'R' || xy[0] == 'C' {
                            orig.clone()
                        } else {
                            None
                        },
                        status: xy[0].to_string(),
                        submodule: submodule.clone(),
                    });
                }
                if xy.len() > 1 && xy[1] != '.' {
                    // An unstaged rename (intent-to-add after a move): the origin belongs here,
                    // so staging it stages the removal of the old path too.
                    let old_path = if xy[0] == '.' && (xy[1] == 'R' || xy[1] == 'C') {
                        orig
                    } else {
                        None
                    };
                    unstaged.push(FileChange {
                        path,
                        old_path,
                        status: xy[1].to_string(),
                        submodule,
                    });
                }
            }
            b'u' => {
                let parts: Vec<&str> = t.splitn(11, ' ').collect();
                if parts.len() == 11 {
                    conflicted.push(Conflict {
                        path: parts[10].to_string(),
                        xy: parts[1].to_string(),
                    });
                }
            }
            b'?' if t.len() > 2 => {
                unstaged.push(FileChange {
                    path: t[2..].to_string(),
                    old_path: None,
                    status: "?".into(),
                    submodule: None,
                });
            }
            _ => {}
        }
    }
    Ok(WorkStatus {
        staged,
        unstaged,
        conflicted,
    })
}

/// Largest diff output we hand to the UI (hard cap of `DiffRequest::max_bytes`).
const MAX_DIFF: usize = 40 * 1024 * 1024;

/// Error for an untracked directory entry (`?? nested/`): git lists untracked folders
/// only when they are separate repositories (or can't be read).
const NESTED_REPO: &str = "这是一个嵌套的 git 仓库（或无法读取的目录）";

/// Size of a working-tree file (not following symlinks: git diffs the link text).
fn worktree_size(repo: &Path, path: &str) -> Option<u64> {
    std::fs::symlink_metadata(repo.join(path))
        .ok()
        .filter(|m| m.is_file())
        .map(|m| m.len())
}

#[tauri::command]
pub async fn diff(repo: String, req: DiffRequest) -> CmdResult<DiffResult> {
    blocking(move || {
        let repo = v::dir(&repo)?;
        let path = v::rel_path(&req.path)?;
        let old_path = req.old_path.as_deref().map(v::rel_path).transpose()?;
        let ctx = format!("-U{}", req.context.min(1_000_000));
        let limit = req.limit();
        let too_large = || DiffResult {
            text: String::new(),
            binary: false,
            too_large: true,
            lossy: false,
        };
        let mut args: Vec<String> = Vec::new();
        // Partial staging/discarding builds patches from these diffs: they must show real
        // blob contents in a fixed format (no textconv / external diff / diff.submodule).
        // textconv would also run a program from the repository's config on every click.
        let common = [
            "--no-color",
            "--no-ext-diff",
            "--no-textconv",
            "--submodule=short",
            "--src-prefix=a/",
            "--dst-prefix=b/",
        ];
        let push_common = |args: &mut Vec<String>, cmd: &[&str]| {
            args.extend(cmd.iter().map(|s| s.to_string()));
            args.extend(common.iter().map(|s| s.to_string()));
            args.push(ctx.clone());
        };
        let mut ok_codes = vec![0];
        match req.kind.as_str() {
            // `diff-files`, not `diff`: porcelain `git diff` refreshes and rewrites
            // .git/index even with optional locks off.
            "unstaged" => {
                if worktree_size(&repo, &path).is_some_and(|n| n > MAX_DIFF as u64) {
                    return Ok(too_large());
                }
                push_common(&mut args, &["diff-files", "-p"]);
            }
            "staged" => {
                push_common(&mut args, &["diff", "--cached", "-M"]);
            }
            "untracked" => {
                let meta =
                    std::fs::symlink_metadata(repo.join(&path)).map_err(|e| e.to_string())?;
                if meta.is_dir() {
                    return Err(NESTED_REPO.into());
                }
                if meta.is_file() && meta.len() > MAX_DIFF as u64 {
                    return Ok(too_large());
                }
                push_common(&mut args, &["diff", "--no-index"]);
                ok_codes.push(1);
            }
            "commit" => {
                let sha = v::sha(req.sha.as_deref().unwrap_or(""))?;
                match req.parent.as_deref() {
                    Some("EMPTY") => {
                        push_common(&mut args, &["diff"]);
                        args.push(empty_tree(&repo)?);
                        args.push(sha);
                    }
                    Some(p) => {
                        let p = v::sha(p)?;
                        push_common(&mut args, &["diff", "-M"]);
                        args.push(p);
                        args.push(sha);
                    }
                    None => {
                        push_common(&mut args, &["diff-tree", "-p", "--root", "-r", "-M"]);
                        args.push(sha);
                    }
                }
            }
            k => return Err(format!("unknown diff kind {k}")),
        }
        if req.ignore_whitespace {
            args.push("-w".into());
        }
        args.push("--".into());
        if req.kind == "untracked" {
            args.push("/dev/null".into());
            args.push(path);
        } else {
            if let Some(op) = old_path {
                if op != path {
                    args.push(op);
                }
            }
            args.push(path);
        }
        let argv: Vec<&str> = args.iter().map(String::as_str).collect();
        // Never more than `limit` bytes in memory: git is stopped at the limit.
        let capped = git::exec_capped(&repo, &argv, git::Pathspec::Literal, &[], limit)?;
        if capped.truncated {
            return Ok(too_large());
        }
        let out = capped.out;
        if !ok_codes.contains(&out.code) {
            return Err(out.message());
        }
        let (text, lossy) = match String::from_utf8(out.stdout) {
            Ok(t) => (t, false),
            Err(e) => (String::from_utf8_lossy(e.as_bytes()).into_owned(), true),
        };
        let binary = text
            .lines()
            .take(12)
            .any(|l| l.starts_with("Binary files ") || l.starts_with("GIT binary patch"));
        Ok(DiffResult {
            text: if binary { String::new() } else { text },
            binary,
            too_large: false,
            lossy: lossy && !binary,
        })
    })
    .await
}

/// File content at a revision. `rev`: None = working tree, ":" = index, otherwise a commit.
#[tauri::command]
pub async fn file_content(repo: String, rev: Option<String>, path: String) -> CmdResult<String> {
    blocking(move || {
        let repo = v::dir(&repo)?;
        let path = v::rel_path(&path)?;
        const MAX: usize = 10 * 1024 * 1024;
        let bytes = match rev.as_deref() {
            None => {
                use std::io::Read as _;
                let full = repo.join(&path);
                let canon = std::fs::canonicalize(&full).map_err(|e| e.to_string())?;
                if !v::simplify(canon.clone()).starts_with(&repo) {
                    return Err("文件不在仓库内".into());
                }
                let file = std::fs::File::open(&canon).map_err(|e| e.to_string())?;
                let meta = file.metadata().map_err(|e| e.to_string())?;
                if !meta.is_file() {
                    return Err("只能读取普通文件".into());
                }
                if meta.len() > MAX as u64 {
                    return Err("文件过大".into());
                }
                let mut buf = Vec::with_capacity((meta.len() as usize).min(MAX));
                file.take((MAX + 1) as u64)
                    .read_to_end(&mut buf)
                    .map_err(|e| e.to_string())?;
                buf
            }
            Some(r) => {
                let spec = if r == ":" {
                    format!(":0:{path}")
                } else {
                    format!("{}:{path}", v::rev(r)?)
                };
                // At most MAX bytes, and only of a blob (never a directory tree).
                let o = git::exec_capped(
                    &repo,
                    &["cat-file", "blob", &spec],
                    git::Pathspec::Default,
                    &[],
                    MAX,
                )?;
                if o.truncated {
                    return Err("文件过大".into());
                }
                if o.out.code != 0 {
                    return Err(o.out.message());
                }
                o.out.stdout
            }
        };
        if bytes.len() > MAX {
            return Err("文件过大".into());
        }
        if bytes.iter().take(8000).any(|b| *b == 0) {
            return Err("二进制文件".into());
        }
        Ok(String::from_utf8_lossy(&bytes).into_owned())
    })
    .await
}

#[cfg(windows)]
const NULL_DEVICE: &str = "NUL";
#[cfg(not(windows))]
const NULL_DEVICE: &str = "/dev/null";

/// Largest `blame --porcelain` output read (~2x the file plus a header per line group).
const MAX_BLAME: usize = 64 * 1024 * 1024;

#[tauri::command]
pub async fn blame(repo: String, rev: Option<String>, path: String) -> CmdResult<BlameResult> {
    blocking(move || {
        let repo = v::dir(&repo)?;
        let path = v::rel_path(&path)?;
        let rev = rev.as_deref().map(v::rev).transpose()?;
        // --no-textconv: a textconv filter is a program the repository's config picks.
        let mut args = vec!["blame", "--porcelain", "--no-textconv"];
        if let Some(r) = rev.as_deref() {
            args.push(r);
        }
        args.push("--");
        args.push(&path);
        let lit = git::Pathspec::Literal;
        let mut o = git::exec_capped(&repo, &args, lit, &[], MAX_BLAME)?;
        // A global `blame.ignoreRevsFile` makes blame fail in every repository lacking the
        // file, and `-c blame.ignoreRevsFile=` can't clear it: retry once without the
        // global config (git >= 2.32).
        if !o.truncated
            && o.out.code != 0
            && o.out.stderr.contains("could not open object name list")
        {
            let env = [("GIT_CONFIG_GLOBAL", NULL_DEVICE)];
            o = git::exec_capped(&repo, &args, lit, &env, MAX_BLAME)?;
        }
        if o.truncated {
            return Err("文件过大".into());
        }
        if o.out.code != 0 {
            return Err(o.out.message());
        }
        let out = o.out.stdout_str();
        let mut commits: HashMap<String, BlameCommit> = HashMap::new();
        let mut lines = Vec::new();
        let mut cur = String::new();
        for line in out.split('\n') {
            if let Some(text) = line.strip_prefix('\t') {
                lines.push(BlameLine {
                    sha: cur.clone(),
                    text: text.trim_end_matches('\r').to_string(),
                });
                continue;
            }
            let first = line.split(' ').next().unwrap_or("");
            if first.len() >= 40 && first.chars().all(|c| c.is_ascii_hexdigit()) {
                cur = first.to_string();
                commits.entry(cur.clone()).or_insert_with(|| BlameCommit {
                    author: String::new(),
                    email: String::new(),
                    time: 0,
                    summary: String::new(),
                });
                continue;
            }
            if let Some(c) = commits.get_mut(&cur) {
                if let Some(v) = line.strip_prefix("author ") {
                    c.author = v.to_string();
                } else if let Some(v) = line.strip_prefix("author-mail ") {
                    c.email = v.trim_matches(['<', '>']).to_string();
                } else if let Some(v) = line.strip_prefix("author-time ") {
                    c.time = v.parse().unwrap_or(0);
                } else if let Some(v) = line.strip_prefix("summary ") {
                    c.summary = v.to_string();
                }
            }
        }
        Ok(BlameResult { commits, lines })
    })
    .await
}

/// A `--name-status -z` status token (`M`, `A`, `R100`, ...); never a commit sha.
fn is_status_token(t: &str) -> bool {
    let mut cs = t.chars();
    matches!(
        cs.next(),
        Some('A' | 'C' | 'D' | 'M' | 'R' | 'T' | 'U' | 'X' | 'B')
    ) && t.len() <= 4
        && cs.all(|c| c.is_ascii_digit())
}

/// Parse `git log -z --format=<6 NUL-separated fields> --name-status` output: 6 header
/// fields, then optionally a status token (preceded by `\n`) and one or two paths (R / C).
/// Only NUL separates, so any other byte in fields and paths is just data.
fn parse_file_history(out: &str, path: &str) -> Vec<HistoryEntry> {
    let toks: Vec<&str> = out.split('\0').collect();
    let mut res = Vec::new();
    let mut i = 0;
    while i < toks.len() {
        // A record starts with a sha: never empty (skips the trailing terminator).
        if toks[i].trim_matches(['\n', '\r']).is_empty() {
            i += 1;
            continue;
        }
        if i + 6 > toks.len() {
            break;
        }
        let f = &toks[i..i + 6];
        i += 6;
        let (mut file_path, mut old_path, mut status) = (path.to_string(), None, "M".to_string());
        if let Some(st) = toks.get(i).map(|t| t.trim_start_matches(['\n', '\r'])) {
            if is_status_token(st) {
                let code = st.chars().next().unwrap_or('M');
                status = code.to_string();
                i += 1;
                if code == 'R' || code == 'C' {
                    old_path = toks.get(i).map(|s| s.to_string());
                    file_path = toks.get(i + 1).map(|s| s.to_string()).unwrap_or_default();
                    i += 2;
                } else {
                    file_path = toks.get(i).map(|s| s.to_string()).unwrap_or_default();
                    i += 1;
                }
            }
        }
        res.push(HistoryEntry {
            sha: f[0].trim_matches(['\n', '\r']).to_string(),
            parents: f[1].split_whitespace().map(String::from).collect(),
            author: f[2].to_string(),
            email: f[3].to_string(),
            time: f[4].parse().unwrap_or(0),
            subject: f[5].to_string(),
            path: file_path,
            old_path,
            status,
        });
    }
    res
}

#[tauri::command]
pub async fn file_history(
    repo: String,
    path: String,
    limit: u32,
    rev: Option<String>,
) -> CmdResult<Vec<HistoryEntry>> {
    blocking(move || {
        let repo = v::dir(&repo)?;
        let path = v::rel_path(&path)?;
        let rev = rev.as_deref().map(v::sha).transpose()?;
        let max = format!("--max-count={}", limit.clamp(1, 10_000));
        let mut args = vec![
            "log",
            "--follow",
            "-M",
            "-z",
            &max,
            "--format=%H%x00%P%x00%an%x00%ae%x00%at%x00%s",
            "--name-status",
        ];
        if let Some(ref r) = rev {
            args.push(r);
        }
        args.push("--");
        args.push(&path);
        let out = git::run_literal(&repo, &args)?;
        Ok(parse_file_history(&out, &path))
    })
    .await
}

#[tauri::command]
pub async fn head_message(repo: String) -> CmdResult<String> {
    blocking(move || {
        let repo = v::dir(&repo)?;
        git::run(&repo, &["log", "-1", "--format=%B"]).map(|s| s.trim_end().to_string())
    })
    .await
}

// ---- Working tree commands ----

// Paths go through `--pathspec-from-file` on stdin (no command-line length limit) and
// are always literal; an empty list means "everything" (`.`).

#[tauri::command]
pub async fn stage(repo: String, paths: Vec<String>) -> CmdResult<()> {
    blocking(move || {
        let _tx = git::try_enter_git_op()?;
        let repo = v::dir(&repo)?;
        let paths = v::rel_paths(&paths)?;
        if paths.is_empty() {
            git::run_literal(&repo, &["add", "-A", "--", "."])?;
        } else {
            git::run_pathspecs(&repo, &["add", "-A"], &paths)?;
        }
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn unstage(repo: String, paths: Vec<String>) -> CmdResult<()> {
    blocking(move || {
        let _tx = git::try_enter_git_op()?;
        let repo = v::dir(&repo)?;
        let paths = v::rel_paths(&paths)?;
        // `git reset <paths>` resets entries to HEAD and, in an unborn repository, removes
        // them from the index (`rm --cached` would refuse "AM" files).
        let base: &[&str] = &["reset", "-q"];
        if paths.is_empty() {
            let mut args = base.to_vec();
            args.extend(["--", "."]);
            git::run_literal(&repo, &args)?;
        } else {
            git::run_pathspecs(&repo, base, &paths)?;
        }
        Ok(())
    })
    .await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscardRename {
    path: String,
    old_path: String,
}

/// Discard unstaged changes for tracked files and delete untracked ones. Never acts on
/// the whole repository: "." / "" are rejected, and empty lists are no-ops.
#[tauri::command]
pub async fn discard(
    repo: String,
    tracked: Vec<String>,
    untracked: Vec<String>,
    renames: Option<Vec<DiscardRename>>,
) -> CmdResult<()> {
    blocking(move || {
        let _tx = git::try_enter_git_op()?;
        let repo = v::dir(&repo)?;
        let tracked = v::rel_file_paths(&tracked)?;
        let untracked = v::rel_file_paths(&untracked)?;
        // Untracked directories are listed only when they are separate repositories: never
        // delete one (its commits may exist nowhere else). Check all before touching any.
        for p in &untracked {
            let is_dir = std::fs::symlink_metadata(repo.join(p)).is_ok_and(|m| m.is_dir());
            if is_dir || p.ends_with('/') || p.ends_with('\\') {
                return Err(format!(
                    "{p} 是嵌套的 git 仓库（或目录），为避免删除其中的提交，GitDiff 不会丢弃它，请手动处理"
                ));
            }
        }
        let renames = renames.unwrap_or_default();
        if !renames.is_empty() {
            let status = status_sync(&repo)?;
            let mut paths = Vec::with_capacity(renames.len() * 2);
            for rename in renames {
                let path = v::rel_file_path(&rename.path)?;
                let old = v::rel_file_path(&rename.old_path)?;
                if !status.unstaged.iter().any(|f| {
                    f.status == "R" && f.path == path && f.old_path.as_deref() == Some(old.as_str())
                }) {
                    return Err("工作区的重命名已变化，请刷新后重试".into());
                }
                paths.extend([old, path]);
            }
            let tree = index_tree(&repo)?;
            let source = format!("--source={tree}");
            // The index tree includes the old path and excludes the intent-to-add destination.
            git::run_pathspecs(&repo, &["restore", &source, "--staged", "--worktree"], &paths)?;
        }
        if !tracked.is_empty() {
            git::run_pathspecs(&repo, &["checkout"], &tracked)?;
        }
        // `git clean` has no --pathspec-from-file: keep each command line short.
        for chunk in git::chunk_paths(&untracked) {
            let mut args = vec!["clean", "-f", "-q", "--"];
            args.extend(chunk.iter().map(String::as_str));
            git::run_literal(&repo, &args)?;
        }
        Ok(())
    })
    .await
}

/// Per-repository-family lock: worktree tabs share `refs/stash` during `discard_all`.
fn discard_family_lock(repo: &Path) -> std::sync::Arc<std::sync::Mutex<()>> {
    use std::sync::{Arc, Mutex, OnceLock};
    static LOCKS: OnceLock<Mutex<HashMap<PathBuf, Arc<Mutex<()>>>>> = OnceLock::new();
    let key = git::try_run(repo, &["rev-parse", "--git-common-dir"])
        .map(|s| resolve_common_dir(repo, &s))
        .unwrap_or_else(|| repo.to_path_buf());
    let mut map = LOCKS
        .get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    map.entry(key)
        .or_insert_with(|| Arc::new(Mutex::new(())))
        .clone()
}

/// Find a recent stash entry whose commit subject contains `nonce`, returning its
/// `(index, full_sha)` so we never snapshot or drop a stash created by another writer.
fn find_stash_by_nonce(repo: &Path, nonce: &str) -> Option<(usize, String)> {
    let out = git::try_run(repo, &["stash", "list", "-n", "10", "--format=%H%x00%s"])?;
    for (idx, line) in out.lines().enumerate() {
        let Some((sha, subj)) = line.split_once('\0') else {
            continue;
        };
        if subj.contains(nonce) {
            return Some((idx, sha.trim().to_string()));
        }
    }
    None
}

/// Discard ALL local changes (staged, unstaged, untracked) in an undoable way: the
/// changes are first saved as a stash commit whose sha is returned, then dropped.
#[tauri::command]
pub async fn discard_all(repo: String) -> CmdResult<Option<String>> {
    blocking(move || {
        let _tx = git::try_enter_git_op()?;
        use std::sync::atomic::{AtomicU64, Ordering};
        static NONCE_SEQ: AtomicU64 = AtomicU64::new(1);

        let repo = v::dir(&repo)?;
        if !head_exists(&repo) {
            return Err("首次提交前无法丢弃全部改动（git stash 需要至少一个提交）".into());
        }
        let family_lock = discard_family_lock(&repo);
        let _guard = family_lock.lock().unwrap_or_else(|e| e.into_inner());

        let ts = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let seq = NONCE_SEQ.fetch_add(1, Ordering::Relaxed);
        let nonce = format!("gitdiff-discard-{ts}-{seq}");
        let msg = format!("GitDiff: discarded changes ({nonce})");

        let before = git::try_run(&repo, &["rev-parse", "-q", "--verify", "refs/stash"]);
        git::run(
            &repo,
            &["stash", "push", "--include-untracked", "-q", "-m", &msg],
        )?;
        let after = git::try_run(&repo, &["rev-parse", "-q", "--verify", "refs/stash"]);
        if after.is_none() || after == before {
            return Ok(None);
        }
        let Some((idx, sha)) = find_stash_by_nonce(&repo, &nonce) else {
            return Err("stash 列表已变化，未能确认临时 stash，已保留以防误删".into());
        };
        // Keep the snapshot reachable (gc, failed undo) under a ref the UI never lists.
        keep_discard_snapshot(&repo, &sha)?;
        // Only drop stash@{0} if it is still our entry, never an external writer's.
        if idx != 0 {
            return Err("stash 列表已变化，已保留临时 stash 以防误删".into());
        }
        let top = git::try_run(&repo, &["rev-parse", "-q", "--verify", "stash@{0}"]);
        if top.as_deref().map(str::trim) != Some(sha.as_str()) {
            return Err("stash 列表已变化，已保留临时 stash 以防误删".into());
        }
        git::run(&repo, &["stash", "drop", "-q", "stash@{0}"])?;
        Ok(Some(sha))
    })
    .await
}

/// Refs that keep "discard all" snapshots reachable; the newest `KEEP_DISCARDED` stay.
const DISCARDED_PREFIX: &str = "refs/gitdiff/discarded/";
const KEEP_DISCARDED: usize = 20;

fn keep_discard_snapshot(repo: &Path, sha: &str) -> Result<(), String> {
    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let name = format!("{DISCARDED_PREFIX}{ts:012}-{}", &sha[..sha.len().min(12)]);
    git::run(
        repo,
        &["update-ref", "-m", "GitDiff: discarded changes", &name, sha],
    )?;
    let refs = git::try_run(
        repo,
        &[
            "for-each-ref",
            "--sort=-refname",
            "--format=%(refname)",
            DISCARDED_PREFIX,
        ],
    )
    .unwrap_or_default();
    for old in refs
        .lines()
        .map(str::trim)
        .filter(|l| l.starts_with(DISCARDED_PREFIX))
        .skip(KEEP_DISCARDED)
    {
        let _ = git::try_run(repo, &["update-ref", "-d", old]);
    }
    Ok(())
}

/// Apply a patch (hunk / line selection) to the index or working tree.
#[tauri::command]
pub async fn apply_patch(
    repo: String,
    patch: String,
    cached: bool,
    reverse: bool,
) -> CmdResult<()> {
    blocking(move || {
        let _tx = git::try_enter_git_op()?;
        let repo = v::dir(&repo)?;
        if patch.contains('\0') {
            return Err("非法补丁".into());
        }
        let mut args = vec!["apply", "--whitespace=nowarn", "--recount"];
        if cached {
            args.push("--cached");
        }
        if reverse {
            args.push("--reverse");
        }
        args.push("-");
        git::run_stdin(&repo, &args, patch.as_bytes()).map(|_| ())
    })
    .await
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct CommitResult {
    /// HEAD before the commit (None on the first commit).
    pub before: Option<String>,
    pub after: String,
    /// Branch the commit landed on (None when detached).
    pub branch: Option<String>,
}

#[tauri::command]
pub async fn commit(repo: String, message: String, amend: bool) -> CmdResult<CommitResult> {
    blocking(move || {
        let _tx = git::try_enter_git_op()?;
        let repo = v::dir(&repo)?;
        let message = v::message(&message)?;
        if message.trim().is_empty() {
            return Err("提交信息不能为空".into());
        }
        let mut args = vec!["commit", "-F", "-"];
        if amend {
            args.push("--amend");
        }
        let (before, branch) = head_position(&repo);
        git::run_stdin(&repo, &args, message.as_bytes())?;
        let after = git::run(&repo, &["rev-parse", "HEAD"]).map(|s| s.trim().to_string())?;
        Ok(CommitResult {
            before,
            after,
            branch,
        })
    })
    .await
}

/// Append a pattern to .gitignore in place (never rewritten, so a failure can't
/// truncate existing rules).
#[tauri::command]
pub async fn ignore_path(repo: String, pattern: String) -> CmdResult<()> {
    blocking(move || {
        let _tx = git::try_enter_git_op()?;
        use std::io::{Read, Seek, SeekFrom, Write};
        let repo = v::dir(&repo)?;
        if pattern.trim().is_empty() || pattern.contains(['\n', '\r', '\0']) || pattern.len() > 4096
        {
            return Err("非法的忽略规则".into());
        }
        let file = repo.join(".gitignore");
        // Never write through a symlinked .gitignore: even inside the repository it could
        // point at .git/config or a hook.
        if let Ok(meta) = std::fs::symlink_metadata(&file) {
            if meta.file_type().is_symlink() {
                return Err(".gitignore 是符号链接，GitDiff 不会写入它，请手动编辑".into());
            } else if !meta.is_file() {
                return Err(".gitignore 不是普通文件".into());
            }
        }
        let mut f = std::fs::OpenOptions::new()
            .read(true)
            .append(true)
            .create(true)
            .open(&file)
            .map_err(|e| e.to_string())?;
        let len = f.metadata().map_err(|e| e.to_string())?.len();
        let mut line = Vec::with_capacity(pattern.len() + 2);
        if len > 0 {
            let mut last = [0u8; 1];
            f.seek(SeekFrom::End(-1)).map_err(|e| e.to_string())?;
            f.read_exact(&mut last).map_err(|e| e.to_string())?;
            if last[0] != b'\n' {
                line.push(b'\n');
            }
        }
        line.extend_from_slice(pattern.as_bytes());
        line.push(b'\n');
        // O_APPEND: the write lands at the end regardless of the read position.
        f.write_all(&line).map_err(|e| e.to_string())
    })
    .await
}

// ---- Ref-changing actions ----

/// What bulk cleanup saw of a worktree it removes (`WorktreeRemove.expect`).
#[derive(Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeExpect {
    /// HEAD as seen (None: unborn).
    pub head: Option<String>,
    /// Checked-out branch as seen (None: detached).
    pub branch: Option<String>,
    /// Seen as missing (prunable): only its record is cleared, refused once the directory is back.
    #[serde(default)]
    pub missing: bool,
    /// Listed because its HEAD is in this ref (full name, the base): still must be, or the commit
    /// may be left with nothing pointing at it once the worktree's own HEAD log goes.
    #[serde(default)]
    pub within: Option<String>,
}

/// Refuse to remove a worktree that changed since bulk cleanup looked at it: another HEAD or
/// branch, locked since, its directory back (or gone), or an operation in progress there (a
/// clean bisect or a rebase stopped for editing loses its state with the directory), changes,
/// untracked files or submodules.
fn check_worktree_expect(repo: &Path, w: &WorktreeInfo, e: &WorktreeExpect) -> CmdResult<()> {
    let same_head = match (&w.head, &e.head) {
        (Some(a), Some(b)) => a.eq_ignore_ascii_case(b),
        (None, None) => true,
        _ => false,
    };
    let gone = std::fs::symlink_metadata(&w.path).is_err();
    if !same_head || w.branch != e.branch || w.locked || e.missing != (gone && w.prunable) {
        return Err(format!("worktree {} 在检查后发生了变化，未删除", w.path));
    }
    if let Some(within) = &e.within {
        let ok = (within.starts_with("refs/heads/") || within.starts_with("refs/remotes/"))
            && v::rev(within).is_ok()
            && w.head.as_deref().is_some_and(|h| {
                v::sha(h).is_ok()
                    && git::exec(repo, &["merge-base", "--is-ancestor", h, within], None)
                        .is_ok_and(|o| o.code == 0)
            });
        if !ok {
            return Err(format!(
                "worktree {} 的提交已不在 {within} 中，未删除",
                w.path
            ));
        }
    }
    if !e.missing {
        // the same check as the scan, again: `git worktree remove` alone honours
        // `status.showUntrackedFiles=no` and would delete untracked files added since
        match crate::cleanup::check_worktree(Path::new(&w.path)) {
            ("clean", _, _) => {}
            (_, _, Some(op)) => {
                return Err(format!("worktree {} 有进行中的 {op}，未删除", w.path));
            }
            ("dirty", _, _) => {
                return Err(format!("worktree {} 有未提交的改动，未删除", w.path));
            }
            ("submodule", _, _) => {
                return Err(format!("worktree {} 含子模块，未删除", w.path));
            }
            ("hidden", _, _) => {
                return Err(format!(
                    "worktree {} 有 git status 看不到的文件（assume-unchanged / skip-worktree），未删除",
                    w.path
                ));
            }
            _ => return Err(format!("无法读取 worktree {} 的状态，未删除", w.path)),
        }
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum Action {
    Checkout {
        target: String,
        /// Only if HEAD is still there (undo / redo).
        #[serde(default)]
        guard: Option<HeadGuard>,
    },
    CheckoutRemote {
        remote_ref: String,
        local_name: String,
    },
    CreateBranch {
        name: String,
        start: String,
        checkout: bool,
    },
    DeleteBranch {
        name: String,
        force: bool,
        /// Only delete if the branch still points at this sha.
        #[serde(default)]
        expect: Option<String>,
    },
    DeleteRemoteBranch {
        remote: String,
        name: String,
    },
    RenameBranch {
        old: String,
        new: String,
    },
    SetUpstream {
        branch: String,
        upstream: String,
    },
    Merge {
        target: String,
        mode: String,
        #[serde(default)]
        guard: Option<HeadGuard>,
    },
    Rebase {
        onto: String,
        #[serde(default)]
        guard: Option<HeadGuard>,
    },
    CherryPick {
        sha: String,
    },
    Revert {
        sha: String,
        mainline: Option<u32>,
    },
    Reset {
        target: String,
        mode: String,
        /// Only reset if HEAD is still where the caller saw it (undo / redo / stale UI).
        #[serde(default)]
        guard: Option<HeadGuard>,
        #[serde(default)]
        save_index: bool,
        expect_index: Option<String>,
        restore_index: Option<String>,
    },
    CreateTag {
        name: String,
        target: String,
        message: Option<String>,
    },
    DeleteTag {
        name: String,
    },
    PushTag {
        remote: String,
        name: String,
    },
    DeleteRemoteTag {
        remote: String,
        name: String,
    },
    StashPush {
        message: Option<String>,
        include_untracked: bool,
    },
    StashPop {
        index: u32,
        sha: String,
    },
    StashApply {
        index: u32,
        sha: String,
    },
    StashDrop {
        index: u32,
        sha: String,
    },
    StashApplySha {
        sha: String,
    },
    StashStore {
        sha: String,
        message: String,
    },
    /// `push_url`: a separate push URL (pushurl); None / empty = push to `url`.
    AddRemote {
        name: String,
        url: String,
        #[serde(default)]
        push_url: Option<String>,
    },
    /// Rename and / or change the URLs of a remote. `url` / `push_url`: None = leave
    /// as is; an empty `push_url` removes the separate push URL.
    EditRemote {
        name: String,
        new_name: String,
        #[serde(default)]
        url: Option<String>,
        #[serde(default)]
        push_url: Option<String>,
    },
    RemoveRemote {
        name: String,
    },
    FetchForCleanup {
        /// Every cleanable remote; else only the user's own.
        #[serde(default)]
        all: bool,
        /// Full ref of the base asked for (its remote is fetched too); None: automatic.
        #[serde(default)]
        base: Option<String>,
    },
    Fetch {
        remote: Option<String>,
        prune: bool,
        /// Automatic fetch nobody asked for: skip repos whose own config runs programs.
        #[serde(default)]
        background: bool,
    },
    Pull {
        mode: String,
    },
    Push {
        remote: String,
        local_branch: String,
        remote_branch: String,
        set_upstream: bool,
        force: bool,
        /// With `force`: the remote branch sha the user reviewed (None = must not exist).
        #[serde(default)]
        lease: Option<String>,
    },
    Abort {
        op: String,
    },
    Continue {
        op: String,
    },
    Skip {
        op: String,
    },
    ResolveWith {
        path: String,
        side: String,
    },
    /// `git worktree add`: on the new branch `new_branch` created at `start`, detached
    /// at `start` (`detach`), or on the existing local branch `start`.
    WorktreeAdd {
        path: String,
        #[serde(default)]
        new_branch: Option<String>,
        start: String,
        #[serde(default)]
        detach: bool,
        /// `path` is a registered worktree whose directory is gone: take its place
        /// (`add -f`), leaving every other registration alone.
        #[serde(default)]
        replace_missing: bool,
    },
    WorktreeRemove {
        path: String,
        #[serde(default)]
        force: bool,
        /// The worktree as the caller saw it (bulk cleanup): removed only while it still is.
        #[serde(default)]
        expect: Option<WorktreeExpect>,
    },
    WorktreeLock {
        path: String,
        #[serde(default)]
        reason: Option<String>,
    },
    WorktreeUnlock {
        path: String,
    },
    WorktreePrune {},
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HeadGuard {
    head: String,
    branch: Option<String>,
}

fn check_head(repo: &Path, g: &HeadGuard) -> Result<(), String> {
    let expected = v::sha(&g.head)?;
    let (head, branch) = head_position(repo);
    let head_ok = head
        .as_deref()
        .is_some_and(|h| h.eq_ignore_ascii_case(&expected));
    if head_ok && branch == g.branch {
        return Ok(());
    }
    let describe = |b: Option<&str>, h: Option<&str>| {
        let h = h.map(|h| &h[..h.len().min(7)]).unwrap_or("(无提交)");
        match b {
            Some(b) => format!("{b} @ {h}"),
            None => format!("detached @ {h}"),
        }
    };
    Err(format!(
        "仓库状态已变化：当前是 {}，预期是 {}（可能在终端或其他工具里切换过分支或提交过）。为避免改错分支，已取消操作，请刷新后重试。",
        describe(branch.as_deref(), head.as_deref()),
        describe(g.branch.as_deref(), Some(&expected)),
    ))
}

/// Prefix of the error a skipped background fetch returns (the UI shows it once, softly).
const FETCH_SKIPPED: &str = "AUTO_FETCH_SKIPPED:";

fn index_tree(repo: &Path) -> CmdResult<String> {
    v::sha(git::run(repo, &["write-tree"])?.trim())
}

#[derive(Serialize)]
struct IndexReset {
    before: String,
    after: String,
}

fn reset_with_index(
    repo: &Path,
    target: &str,
    expected: Option<&str>,
    restore: Option<&str>,
) -> CmdResult<String> {
    let before = index_tree(repo)?;
    if let Some(expected) = expected {
        if before != v::sha(expected)? {
            return Err("暂存区已变化，请先保留新的暂存改动".into());
        }
    }
    let target_tree = format!("{target}^{{tree}}");
    let after = match restore {
        Some(tree) => v::sha(tree)?,
        None => v::sha(git::run(repo, &["rev-parse", "--verify", &target_tree])?.trim())?,
    };
    if restore.is_some() {
        // Restore the staged tree without touching the working tree. If moving HEAD fails,
        // restore the index we started with.
        git::run(repo, &["read-tree", "--reset", &after])?;
        if let Err(error) = git::run(repo, &["reset", "-q", "--soft", target, "--"]) {
            return match git::run(repo, &["read-tree", "--reset", &before]) {
                Ok(_) => Err(error),
                Err(rollback) => Err(format!("{error}\n恢复暂存区失败：{rollback}")),
            };
        }
    } else {
        git::run(repo, &["reset", "-q", "--mixed", target, "--"])?;
    }
    serde_json::to_string(&IndexReset { before, after }).map_err(|e| e.to_string())
}

/// Why a config key makes git start a program, if it does (some only in a `value` form).
fn config_runs_program(key: &str, value: &str) -> Option<&'static str> {
    let k = key.to_ascii_lowercase();
    // `section.<subsection>.name` → (section, name); subsections may contain dots.
    let (section, rest) = k.split_once('.')?;
    let name = rest.rsplit('.').next().unwrap_or(rest);
    let sub = rest.len() > name.len();
    Some(match (section, sub, name) {
        ("filter", true, "clean" | "smudge" | "process") => "检出 / 暂存 / 查看状态时运行",
        ("diff", true, "textconv" | "command") => "查看 diff 时运行",
        ("diff", false, "external") => "查看 diff 时运行",
        ("merge", true, "driver") => "合并 / 变基 / 应用 stash 时运行",
        ("core", false, "sshcommand" | "gitproxy") => "Fetch / Pull / Push 时运行",
        ("core", false, "askpass") => "需要凭据时运行",
        ("core", false, "hookspath") => "提交 / 检出 / 合并等操作时运行该目录中的 hook",
        ("core", false, "alternaterefscommand") => "Fetch / Push 时运行",
        ("credential", _, "helper") => "Fetch / Pull / Push 时运行",
        ("remote", true, "uploadpack" | "receivepack" | "vcs") => "Fetch / Pull / Push 时运行",
        ("gpg", _, "program") => "签名或校验签名时运行",
        ("gpg", true, "defaultkeycommand") => "SSH 签名时运行",
        ("uploadpack", false, "packobjectshook") => "Fetch 时运行",
        ("submodule", true, "update") if value.trim_start().starts_with('!') => "更新子模块时运行",
        _ => return None,
    })
}

/// Keys from `config_runs_program` that matter for `git fetch`.
fn runs_on_fetch(key: &str) -> bool {
    let k = key.to_ascii_lowercase();
    matches!(
        k.as_str(),
        "core.sshcommand"
            | "core.gitproxy"
            | "core.askpass"
            | "core.hookspath"
            | "core.alternaterefscommand"
            | "credential.helper"
            | "uploadpack.packobjectshook"
    ) || (k.starts_with("credential.") && k.ends_with(".helper"))
        || (k.starts_with("remote.")
            && (k.ends_with(".uploadpack") || k.ends_with(".receivepack") || k.ends_with(".vcs")))
}

/// Hooks `git fetch` may run (ref updates, auto gc).
const FETCH_HOOKS: [&str; 2] = ["reference-transaction", "pre-auto-gc"];

/// One reason the repository could run a program (`key`: config key or hook name).
struct TrustReason {
    key: String,
    hook: bool,
    text: String,
}

fn truncate(s: &str, max: usize) -> String {
    if s.chars().count() <= max {
        s.to_string()
    } else {
        format!("{}…", s.chars().take(max).collect::<String>())
    }
}

/// Settings in the repository's *own* config (scope local / worktree, includes count)
/// and hooks in its hooks directory that would make git start a program. Only runs
/// `git config` / `git rev-parse`. Fails closed if the config cannot be read.
fn trust_reasons(repo: &Path) -> Result<Vec<TrustReason>, String> {
    let mut res = Vec::new();
    let out = git::run(repo, &["config", "--list", "--show-scope", "-z"])?;
    // `-z --show-scope`: `scope\0key\nvalue\0` per entry (no `\n` when there's no value).
    let mut it = out.split('\0');
    while let (Some(scope), Some(entry)) = (it.next(), it.next()) {
        if !matches!(scope, "local" | "worktree") {
            continue;
        }
        let (key, value) = entry.split_once('\n').unwrap_or((entry, ""));
        if let Some(why) = config_runs_program(key, value) {
            // Credential helpers can embed secrets in their command line: name only.
            let text = if key.to_ascii_lowercase().starts_with("credential.") {
                format!("配置 {key}（{why}）")
            } else {
                format!("配置 {key} = {}（{why}）", truncate(value, 200))
            };
            res.push(TrustReason {
                key: key.to_string(),
                hook: false,
                text,
            });
        }
    }
    res.extend(hook_reasons(repo));
    Ok(res)
}

/// Executable hooks in the effective hooks directory (honours core.hooksPath) when that
/// directory belongs to this repository (inside its working tree or git dir); a hooks
/// directory the user configured globally elsewhere is their own.
fn hook_reasons(repo: &Path) -> Vec<TrustReason> {
    let Some(dir) = git::try_run(repo, &["rev-parse", "--git-path", "hooks"]) else {
        return Vec::new();
    };
    let dir = PathBuf::from(dir.trim_end_matches(['\n', '\r']));
    let dir = if dir.is_absolute() {
        dir
    } else {
        repo.join(dir)
    };
    let Ok(dir) = std::fs::canonicalize(&dir).map(v::simplify) else {
        return Vec::new();
    };
    let gd = std::fs::canonicalize(git_dir(repo))
        .map(v::simplify)
        .unwrap_or_else(|_| git_dir(repo));
    let common = git::try_run(repo, &["rev-parse", "--git-common-dir"])
        .map(|s| PathBuf::from(s.trim_end_matches(['\n', '\r'])))
        .map(|p| if p.is_absolute() { p } else { repo.join(p) })
        .and_then(|p| std::fs::canonicalize(p).ok())
        .map(v::simplify);
    let owned = dir.starts_with(repo)
        || dir.starts_with(&gd)
        || common.as_deref().is_some_and(|c| dir.starts_with(c));
    if !owned {
        return Vec::new();
    }
    let Ok(entries) = std::fs::read_dir(&dir) else {
        return Vec::new();
    };
    let mut names: Vec<String> = entries
        .filter_map(Result::ok)
        .filter(|e| {
            let name = e.file_name();
            let name = name.to_string_lossy();
            if name.ends_with(".sample") || name.starts_with('.') {
                return false;
            }
            // Follows symlinks: a symlinked hook still runs.
            let Ok(meta) = std::fs::metadata(e.path()) else {
                return false;
            };
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                meta.is_file() && meta.permissions().mode() & 0o111 != 0
            }
            #[cfg(not(unix))]
            {
                meta.is_file()
            }
        })
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .collect();
    names.sort();
    names
        .into_iter()
        .map(|n| TrustReason {
            text: format!("hook：{}", dir.join(&n).display()),
            key: n,
            hook: true,
        })
        .collect()
}

/// The first reason a background `git fetch` would run a program from the repo's config.
fn fetch_runs_program(repo: &Path) -> Result<Option<String>, String> {
    Ok(trust_reasons(repo)?
        .into_iter()
        .find(|r| {
            if r.hook {
                FETCH_HOOKS.contains(&r.key.as_str())
            } else {
                runs_on_fetch(&r.key)
            }
        })
        .map(|r| {
            if r.hook {
                format!("hooks/{}", r.key)
            } else {
                r.key
            }
        }))
}

/// Reasons this repository's own config / hooks would make GitDiff's git commands run
/// programs (empty = nothing to trust). Safe before the repo is trusted.
#[tauri::command]
pub async fn trust_check(repo: String) -> CmdResult<Vec<String>> {
    blocking(move || {
        let repo = v::dir(&repo)?;
        Ok(trust_reasons(&repo)?.into_iter().map(|r| r.text).collect())
    })
    .await
}

/// `stash@{index}`, but only if it still is the stash the user picked (`sha`): the list
/// shifts whenever a stash is pushed or dropped elsewhere.
fn stash_ref(repo: &Path, index: u32, sha: &str) -> Result<String, String> {
    let sha = v::sha(sha)?;
    let spec = format!("stash@{{{index}}}");
    let current = git::try_run(
        repo,
        &["rev-parse", "-q", "--verify", &format!("{spec}^{{commit}}")],
    )
    .map(|s| s.trim().to_string());
    match current {
        Some(c) if c.eq_ignore_ascii_case(&sha) => Ok(spec),
        _ => Err("stash 列表已变化，请刷新后重试".into()),
    }
}

fn worktree_snapshot(repo: &Path) -> Option<Vec<u8>> {
    git::exec(
        repo,
        &["status", "--porcelain=v2", "-z", "--untracked-files=all"],
        None,
    )
    .ok()
    .filter(|o| o.code == 0)
    .map(|o| o.stdout)
}

/// `git stash pop|apply --index <stash>`; if that fails *without touching anything*
/// (e.g. "conflicts in index"), retry without `--index`. If it changed the working
/// tree, report its error instead of piling a second apply on top.
fn stash_apply(repo: &Path, verb: &str, stash: &str) -> Result<String, String> {
    let before = worktree_snapshot(repo);
    match git::run_verbose(repo, &["stash", verb, "--index", stash]) {
        Ok(out) => Ok(out),
        Err(first) => {
            let after = worktree_snapshot(repo);
            if before.is_some() && before == after {
                git::run_verbose(repo, &["stash", verb, stash])
            } else {
                Err(first)
            }
        }
    }
}

/// The git subcommand for an in-progress operation (`Operation` in git.ts).
fn op_name(op: &str) -> Result<&'static str, String> {
    match op {
        "merge" => Ok("merge"),
        "rebase" => Ok("rebase"),
        "cherry-pick" => Ok("cherry-pick"),
        "revert" => Ok("revert"),
        "am" => Ok("am"),
        "bisect" => Ok("bisect"),
        _ => Err(format!("unknown operation {op}")),
    }
}

const BISECT_ONLY_ABORT: &str =
    "bisect 只能在这里结束（bisect reset）；标记 good / bad 请在终端中进行";

/// Full sha of a local branch, if it exists.
fn branch_sha(repo: &Path, name: &str) -> Option<String> {
    git::try_run(
        repo,
        &[
            "rev-parse",
            "-q",
            "--verify",
            &format!("refs/heads/{name}^{{commit}}"),
        ],
    )
    .map(|s| s.trim().to_string())
    .filter(|s| !s.is_empty())
}

/// Conflict stages (1 = base, 2 = ours, 3 = theirs) of an unmerged path.
fn conflict_stages(repo: &Path, path: &str) -> Result<Vec<u8>, String> {
    let out = git::run_literal(repo, &["ls-files", "-u", "-z", "--", path])?;
    Ok(out
        .split('\0')
        .filter_map(|e| {
            // `<mode> <sha> <stage>\t<path>`
            let (meta, p) = e.split_once('\t')?;
            (p == path).then_some(())?;
            meta.split(' ').nth(2)?.parse().ok()
        })
        .collect())
}

/// The linked worktree at the user-supplied `path` among `list`. Only a path git itself
/// lists (never the main worktree) reaches a `git worktree` argv.
fn linked_worktree<'a>(list: &'a [WorktreeInfo], path: &str) -> CmdResult<&'a WorktreeInfo> {
    let wanted = v::abs_path(path)?;
    let w = list
        .iter()
        .find(|w| Path::new(&w.path) == wanted)
        .ok_or_else(|| format!("不是该仓库的 worktree：{path}"))?;
    if w.is_main {
        return Err("不能对主 worktree 执行该操作".into());
    }
    Ok(w)
}

#[tauri::command]
pub async fn action(repo: String, action: Action) -> CmdResult<String> {
    blocking(move || {
        let _tx = git::try_enter_git_op()?;
        let repo = v::dir(&repo)?;
        let r = &repo;
        match action {
            Action::Checkout { target, guard } => {
                let t = v::rev(&target)?;
                if let Some(g) = &guard {
                    check_head(r, g)?;
                }
                git::run_verbose(r, &["checkout", &t, "--"])
            }
            Action::CheckoutRemote { remote_ref, local_name } => {
                let rr = v::rev(&remote_ref)?;
                let ln = v::ref_name(r, &local_name)?;
                git::run_verbose(r, &["checkout", "-b", &ln, "--track", &rr, "--"])
            }
            Action::CreateBranch { name, start, checkout } => {
                let n = v::ref_name(r, &name)?;
                let s = v::rev(&start)?;
                if checkout {
                    git::run_verbose(r, &["checkout", "-b", &n, &s, "--"])?;
                } else {
                    git::run_verbose(r, &["branch", &n, &s])?;
                }
                // The new tip, for a safe undo (delete only if still there).
                branch_sha(r, &n).ok_or_else(|| format!("无法读取新分支 {n}"))
            }
            Action::DeleteBranch { name, force, expect } => {
                let n = v::rev(&name)?;
                let expect = expect.as_deref().map(v::sha).transpose()?;
                let sha = branch_sha(r, &n).ok_or_else(|| format!("分支 {n} 不存在"))?;
                if let Some(e) = expect {
                    if !sha.eq_ignore_ascii_case(&e) {
                        return Err(format!("分支 {n} 已移动，已取消"));
                    }
                }
                git::run_verbose(r, &["branch", if force { "-D" } else { "-d" }, &n])?;
                // What it pointed at, for a safe undo (re-create at this sha).
                Ok(sha)
            }
            Action::DeleteRemoteBranch { remote, name } => {
                let rm = v::remote(&remote)?;
                let n = v::refspec_part(&name)?;
                // Full ref: a same-named tag must not be deleted instead.
                redact_result(git::run_verbose(
                    r,
                    &["push", &rm, "--delete", &format!("refs/heads/{n}")],
                ))
            }
            Action::RenameBranch { old, new } => {
                let o = v::rev(&old)?;
                let n = v::ref_name(r, &new)?;
                git::run_verbose(r, &["branch", "-m", &o, &n])
            }
            Action::SetUpstream { branch, upstream } => {
                let b = v::rev(&branch)?;
                let u = v::rev(&upstream)?;
                git::run_verbose(r, &["branch", &format!("--set-upstream-to={u}"), &b])
            }
            Action::Merge { target, mode, guard } => {
                let t = v::rev(&target)?;
                if let Some(g) = &guard {
                    check_head(r, g)?;
                }
                let flag = match mode.as_str() {
                    "no-ff" => Some("--no-ff"),
                    "ff-only" => Some("--ff-only"),
                    "squash" => Some("--squash"),
                    _ => None,
                };
                let mut args = vec!["merge", "--no-edit"];
                if let Some(f) = flag {
                    args.push(f);
                }
                args.push(&t);
                git::run_verbose(r, &args)
            }
            Action::Rebase { onto, guard } => {
                let o = v::rev(&onto)?;
                if let Some(g) = &guard {
                    check_head(r, g)?;
                }
                git::run_verbose(r, &["rebase", &o])
            }
            Action::CherryPick { sha } => {
                let s = v::sha(&sha)?;
                git::run_verbose(r, &["cherry-pick", &s])
            }
            Action::Revert { sha, mainline } => {
                let s = v::sha(&sha)?;
                let m = mainline.map(|m| m.to_string());
                let mut args = vec!["revert", "--no-edit"];
                if let Some(m) = m.as_deref() {
                    args.push("-m");
                    args.push(m);
                }
                args.push(&s);
                git::run_verbose(r, &args)
            }
            Action::Reset { target, mode, guard, save_index, expect_index, restore_index } => {
                let t = v::rev(&target)?;
                if let Some(g) = &guard {
                    check_head(r, g)?;
                }
                if mode == "mixed" && (save_index || expect_index.is_some() || restore_index.is_some()) {
                    return reset_with_index(r, &t, expect_index.as_deref(), restore_index.as_deref());
                }
                let flag = match mode.as_str() {
                    "soft" => "--soft",
                    "hard" => "--hard",
                    // like --hard, but refuses instead of overwriting local changes (undo / redo of a hard reset)
                    "keep" => "--keep",
                    _ => "--mixed",
                };
                if flag == "--keep" {
                    // --keep compares stat data: refresh it so a file edited back to its committed
                    // content isn't mistaken for a local change.
                    let _ = git::try_run(r, &["update-index", "-q", "--refresh"]);
                }
                git::run_verbose(r, &["reset", "-q", flag, &t, "--"])
            }
            Action::CreateTag { name, target, message } => {
                let n = v::ref_name(r, &name)?;
                let t = v::rev(&target)?;
                match message.filter(|m| !m.trim().is_empty()) {
                    Some(m) => {
                        let m = v::message(&m)?;
                        git::run_stdin(r, &["tag", "-a", &n, "-F", "-", &t], m.as_bytes())
                    }
                    None => git::run_verbose(r, &["tag", &n, &t]),
                }
            }
            Action::DeleteTag { name } => {
                let n = v::rev(&name)?;
                git::run_verbose(r, &["tag", "-d", &n])
            }
            Action::PushTag { remote, name } => {
                let rm = v::remote(&remote)?;
                let n = v::refspec_part(&name)?;
                redact_result(git::run_verbose(r, &["push", &rm, &format!("refs/tags/{n}")]))
            }
            Action::DeleteRemoteTag { remote, name } => {
                let rm = v::remote(&remote)?;
                let n = v::refspec_part(&name)?;
                redact_result(git::run_verbose(
                    r,
                    &["push", &rm, "--delete", &format!("refs/tags/{n}")],
                ))
            }
            Action::StashPush { message, include_untracked } => {
                let mut args = vec!["stash", "push"];
                if include_untracked {
                    args.push("--include-untracked");
                }
                let m = message.filter(|m| !m.trim().is_empty()).map(|m| v::message(&m)).transpose()?;
                if let Some(m) = m.as_deref() {
                    args.push("-m");
                    args.push(m);
                }
                git::run_verbose(r, &args)
            }
            Action::StashPop { index, sha } => {
                let spec = stash_ref(r, index, &sha)?;
                stash_apply(r, "pop", &spec)
            }
            Action::StashApply { index, sha } => {
                let spec = stash_ref(r, index, &sha)?;
                stash_apply(r, "apply", &spec)
            }
            Action::StashDrop { index, sha } => {
                let spec = stash_ref(r, index, &sha)?;
                git::run_verbose(r, &["stash", "drop", &spec])
            }
            Action::StashApplySha { sha } => {
                let s = v::sha(&sha)?;
                stash_apply(r, "apply", &s)
            }
            // Put a dropped stash commit back on the stash list (undo of a drop).
            Action::StashStore { sha, message } => {
                let s = v::sha(&sha)?;
                let m = v::message(&message)?;
                git::run_verbose(r, &["stash", "store", "-m", &m, &s])
            }
            Action::AddRemote { name, url, push_url } => {
                let n = v::remote(name.trim())?;
                let u = v::clone_url(&url)?;
                // Same as the pull URL = no separate push URL (git pushes to `url` anyway).
                let p = push_url
                    .as_deref()
                    .map(str::trim)
                    .filter(|p| !p.is_empty() && *p != u)
                    .map(v::clone_url)
                    .transpose()?;
                if let Some(other) = remote_name_clash(r, &n, None)? {
                    return Err(format!("remote {other} 已存在"));
                }
                git::run_verbose(r, &["remote", "add", &n, &u])
                    .map_err(|e| redact_credentials(&e))?;
                if let Some(p) = p {
                    // Never leave a half-added remote that pushes somewhere the user didn't ask for.
                    if let Err(e) = git::run_verbose(r, &["remote", "set-url", "--push", &n, &p]) {
                        let _ = git::run_verbose(r, &["remote", "remove", &n]);
                        return Err(redact_credentials(&e));
                    }
                }
                Ok(String::new())
            }
            Action::EditRemote { name, new_name, url, push_url } => {
                edit_remote(r, &name, &new_name, url.as_deref(), push_url.as_deref())
                    .map_err(|e| redact_credentials(&e))
            }
            Action::RemoveRemote { name } => {
                let n = v::remote(&name)?;
                // `git remote remove` deletes tracking refs and upstreams before failing on
                // a section in an included / global config: refuse before touching anything.
                let cfg = remote_config(r, &n)?;
                if !cfg.local {
                    return Err(format!(
                        "remote {n} 定义在仓库配置文件之外（include / 全局配置），无法在这里移除，请直接编辑 git 配置。未做任何改动。"
                    ));
                }
                git::run_verbose(r, &["remote", "remove", &n])
            }
            Action::FetchForCleanup { all, base } => {
                crate::cleanup::fetch_for_cleanup(r, all, base.as_deref())
            }
            Action::Fetch { remote, prune, background } => {
                if background {
                    match fetch_runs_program(r) {
                        Ok(Some(key)) => {
                            return Err(format!(
                                "{FETCH_SKIPPED}该仓库自身配置了 {key}，会在 Fetch 时运行外部程序，已跳过自动 Fetch。手动 Fetch 不受影响。"
                            ));
                        }
                        Err(e) => {
                            return Err(format!(
                                "{FETCH_SKIPPED}无法检查仓库安全配置（{}），已跳过自动 Fetch。手动 Fetch 不受影响。",
                                redact_credentials(&e)
                            ));
                        }
                        Ok(None) => {}
                    }
                }
                let mut args = vec!["fetch"];
                if background {
                    // A submodule's own config is not covered by the check above.
                    args.push("--no-recurse-submodules");
                }
                let rm = remote.as_deref().map(v::remote).transpose()?;
                match rm.as_deref() {
                    Some(rm) => args.push(rm),
                    None => args.push("--all"),
                }
                if prune {
                    args.push("--prune");
                }
                // No `--tags`: it makes fetch fail when a remote tag moved; tags that
                // point into fetched history are still followed automatically.
                redact_result(git::run_verbose(r, &args))
            }
            Action::Pull { mode } => {
                let mut args = vec!["pull", "--no-edit"];
                match mode.as_str() {
                    "ff-only" => args.push("--ff-only"),
                    "rebase" => args.push("--rebase"),
                    "merge" => args.push("--no-rebase"),
                    _ => {}
                }
                redact_result(git::run_verbose(r, &args))
            }
            Action::Push { remote, local_branch, remote_branch, set_upstream, force, lease } => {
                let rm = v::remote(&remote)?;
                let lb = v::refspec_part(&local_branch)?;
                let rb = v::refspec_part(&remote_branch)?;
                let refspec = format!("refs/heads/{lb}:refs/heads/{rb}");
                // Explicit expected value: a background fetch updating the remote-tracking ref
                // must not turn the lease into "overwrite whatever is there now".
                let lease_arg = if force {
                    let expect = lease.as_deref().map(v::sha).transpose()?.unwrap_or_default();
                    Some(format!("--force-with-lease=refs/heads/{rb}:{expect}"))
                } else {
                    None
                };
                let mut args = vec!["push"];
                if set_upstream {
                    args.push("--set-upstream");
                }
                if let Some(l) = lease_arg.as_deref() {
                    args.push(l);
                }
                args.push(&rm);
                args.push(&refspec);
                redact_result(git::run_verbose(r, &args))
            }
            Action::Abort { op } => match op_name(&op)? {
                "bisect" => git::run_verbose(r, &["bisect", "reset"]),
                // A conflicted `merge --squash` has no MERGE_HEAD, so `merge --abort`
                // refuses; `reset --merge` is what it would do.
                "merge" if !git_dir(r).join("MERGE_HEAD").exists() => {
                    git::run_verbose(r, &["reset", "--merge"])
                }
                o => git::run_verbose(r, &[o, "--abort"]),
            },
            Action::Continue { op } => match op_name(&op)? {
                "bisect" => Err(BISECT_ONLY_ABORT.into()),
                "merge" => git::run_verbose(r, &["commit", "--no-edit"]),
                o => git::run_verbose(r, &[o, "--continue"]),
            },
            Action::Skip { op } => match op_name(&op)? {
                "bisect" => Err(BISECT_ONLY_ABORT.into()),
                o => git::run_verbose(r, &[o, "--skip"]),
            },
            Action::ResolveWith { path, side } => {
                let p = v::rel_path(&path)?;
                let theirs = match side.as_str() {
                    "ours" => false,
                    "theirs" => true,
                    _ => return Err(format!("无效的冲突解决方向：{side}")),
                };
                let stages = conflict_stages(r, &p)?;
                if stages.is_empty() {
                    return Err(format!("{p} 没有冲突"));
                }
                if !stages.contains(&if theirs { 3 } else { 2 }) {
                    // The chosen side deleted the file (DU / UD / AU / UA / DD).
                    git::run_verbose_literal(r, &["rm", "-q", "--", &p])
                } else {
                    let flag = if theirs { "--theirs" } else { "--ours" };
                    git::run_literal(r, &["checkout", flag, "--", &p])?;
                    git::run_verbose_literal(r, &["add", "--", &p])
                }
            }
            Action::WorktreeAdd { path, new_branch, start, detach, replace_missing } => {
                let target = v::new_dir(&path)?;
                let s = v::rev(&start)?;
                let nb = new_branch.as_deref().map(|b| v::ref_name(r, b)).transpose()?;
                let mut args = vec!["worktree", "add"];
                if replace_missing {
                    // `-f` also lets a branch be checked out twice: only for a path git
                    // itself reports as registered and gone.
                    let list = list_worktrees(r)?;
                    if !linked_worktree(&list, &path)?.prunable {
                        return Err(format!("该 worktree 的目录仍然存在：{path}"));
                    }
                    args.push("-f");
                }
                match (nb.as_deref(), detach) {
                    (Some(_), true) => {
                        return Err("不能同时指定新分支和 detached HEAD".into());
                    }
                    (Some(b), false) => args.extend(["-b", b]),
                    (None, true) => args.push("--detach"),
                    // Anything but a local branch would silently be checked out detached.
                    (None, false) => {
                        if branch_sha(r, &s).is_none() {
                            return Err(format!("本地分支 {s} 不存在"));
                        }
                    }
                }
                let t = target.to_string_lossy();
                args.extend(["--", &t, &s]);
                git::run_verbose(r, &args)?;
                Ok(canonical(&target).to_string_lossy().into_owned())
            }
            Action::WorktreeRemove {
                path,
                force,
                expect,
            } => {
                let list = list_worktrees(r)?;
                // A missing directory can't be canonicalized the way the path given was: match
                // the entry exactly as listed first.
                let exact = expect
                    .as_ref()
                    .filter(|e| e.missing)
                    .and_then(|_| list.iter().find(|w| w.path == path && !w.is_main));
                let w = match exact {
                    Some(w) => w,
                    None => linked_worktree(&list, &path)?,
                };
                if let Some(e) = &expect {
                    if force {
                        return Err("批量清理不能强制删除 worktree".into());
                    }
                    check_worktree_expect(r, w, e)?;
                }
                // Removing the worktree we were opened in: git must not run inside the
                // directory it deletes, so it runs in the main worktree instead.
                let cwd = if r.starts_with(&w.path) {
                    Path::new(&list[0].path)
                } else {
                    r.as_path()
                };
                let mut args = vec!["worktree", "remove"];
                if force {
                    args.push("--force");
                }
                args.extend(["--", &w.path]);
                git::run_verbose(cwd, &args)
            }
            Action::WorktreeLock { path, reason } => {
                let list = list_worktrees(r)?;
                let w = linked_worktree(&list, &path)?;
                let reason = reason
                    .map(|m| m.trim().to_string())
                    .filter(|m| !m.is_empty())
                    .map(|m| v::message(&m))
                    .transpose()?;
                if reason.as_deref().is_some_and(|m| m.len() > 4096) {
                    return Err("锁定原因过长".into());
                }
                let mut args = vec!["worktree", "lock"];
                if let Some(m) = reason.as_deref() {
                    args.extend(["--reason", m]);
                }
                args.extend(["--", &w.path]);
                git::run_verbose(r, &args)
            }
            Action::WorktreeUnlock { path } => {
                let list = list_worktrees(r)?;
                let w = linked_worktree(&list, &path)?;
                git::run_verbose(r, &["worktree", "unlock", "--", &w.path])
            }
            // What was pruned, one line each; empty when there was nothing to prune.
            Action::WorktreePrune {} => {
                let out = git::exec(r, &["worktree", "prune", "-v"], None)?;
                if out.code != 0 {
                    return Err(out.message());
                }
                Ok(format!("{}\n{}", out.stderr.trim(), out.stdout_str().trim())
                    .trim()
                    .to_string())
            }
        }
    })
    .await
}

// ---- OS integration ----

fn file_in_repo(repo: &str, path: &str) -> Result<PathBuf, String> {
    let repo = v::dir(repo)?;
    let rel = v::rel_path(path)?;
    let full = repo.join(rel);
    if !full.exists() {
        return Err(format!("文件不存在：{}", full.display()));
    }
    Ok(full)
}

/// `file_in_repo`, resolved through symlinks, and only if the real target is inside the
/// repository (a checked-in symlink must not make "open" launch something elsewhere).
pub(crate) fn real_file_in_repo(repo: &str, path: &str) -> Result<PathBuf, String> {
    let root = v::dir(repo)?;
    let full = file_in_repo(repo, path)?;
    let real = std::fs::canonicalize(&full)
        .map(v::simplify)
        .map_err(|e| e.to_string())?;
    if !real.starts_with(&root) {
        return Err(format!("{path} 是指向仓库外的符号链接，已拒绝打开"));
    }
    Ok(real)
}

/// Extensions the OS would run / install / follow rather than display (macOS and
/// Windows lists both apply everywhere: repos move between machines).
const LAUNCHABLE_EXTS: &[&str] = &[
    // macOS
    "app",
    "command",
    "terminal",
    "tool",
    "workflow",
    "action",
    "scpt",
    "scptd",
    "pkg",
    "mpkg",
    "dmg",
    "webloc",
    "inetloc",
    "fileloc",
    // Windows
    "exe",
    "com",
    "bat",
    "cmd",
    "ps1",
    "psm1",
    "vbs",
    "vbe",
    "js",
    "jse",
    "wsf",
    "wsh",
    "hta",
    "lnk",
    "url",
    "scr",
    "pif",
    "cpl",
    "msi",
    "msp",
    "reg",
    "appref-ms",
    "application",
    "jar",
    "settingcontent-ms",
    "library-ms",
];

/// Why opening `path` with the default app could run code, if it could.
fn launch_risk(path: &Path) -> Option<String> {
    let name = path.file_name()?.to_string_lossy().to_ascii_lowercase();
    if let Some(ext) = LAUNCHABLE_EXTS
        .iter()
        .find(|e| name.len() > e.len() + 1 && name.ends_with(&format!(".{e}")))
    {
        return Some(format!(".{ext} 文件可能被系统直接运行"));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Ok(meta) = std::fs::metadata(path) {
            if meta.is_file() && meta.permissions().mode() & 0o111 != 0 {
                return Some("该文件带有可执行权限，可能被系统直接运行".into());
            }
        }
    }
    None
}

#[tauri::command]
pub fn open_file(app: AppHandle, repo: String, path: String) -> CmdResult<()> {
    let full = real_file_in_repo(&repo, &path)?;
    if let Some(why) = launch_risk(&full) {
        let place = if cfg!(windows) {
            "资源管理器"
        } else {
            "Finder"
        };
        return Err(format!(
            "{why}，为安全起见 GitDiff 不会直接打开它。请使用「在 {place} 中显示」后自行处理。"
        ));
    }
    app.opener()
        .open_path(full.to_string_lossy(), None::<&str>)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn reveal_file(app: AppHandle, repo: String, path: String) -> CmdResult<()> {
    let full = if path.is_empty() {
        v::dir(&repo)?
    } else {
        file_in_repo(&repo, &path)?
    };
    app.opener()
        .reveal_item_in_dir(full)
        .map_err(|e| e.to_string())
}

/// Path passed on the command line (`gd .` / `GitDiff /path/to/repo`), if any.
pub fn cli_path(argv: &[String], cwd: &str) -> Option<String> {
    let arg = argv.iter().skip(1).find(|a| !a.starts_with('-'))?;
    let p = PathBuf::from(arg);
    let p = if p.is_absolute() {
        p
    } else {
        Path::new(cwd).join(p)
    };
    std::fs::canonicalize(&p)
        .ok()
        .map(v::simplify)
        .filter(|p| p.is_dir())
        .map(|p| p.to_string_lossy().into_owned())
}

#[tauri::command]
pub fn initial_path() -> Option<String> {
    let argv: Vec<String> = std::env::args().collect();
    let cwd = std::env::current_dir()
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_default();
    cli_path(&argv, &cwd)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn open_refuses_symlinks_leaving_the_repo() {
        let base = std::env::temp_dir().join(format!("gitdiff-open-{}", std::process::id()));
        let repo = base.join("repo");
        std::fs::create_dir_all(repo.join("sub")).unwrap();
        std::fs::write(base.join("outside.txt"), "x").unwrap();
        std::fs::write(repo.join("sub/inside.txt"), "x").unwrap();
        std::os::unix::fs::symlink(base.join("outside.txt"), repo.join("out")).unwrap();
        std::os::unix::fs::symlink("sub/inside.txt", repo.join("in")).unwrap();
        let r = repo.to_string_lossy().into_owned();
        assert!(real_file_in_repo(&r, "out").is_err());
        assert!(real_file_in_repo(&r, "in")
            .unwrap()
            .ends_with("sub/inside.txt"));
        assert!(real_file_in_repo(&r, "sub/inside.txt").is_ok());
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn refuses_to_open_launchable_files() {
        let base = std::env::temp_dir().join(format!("gitdiff-launch-{}", std::process::id()));
        std::fs::create_dir_all(&base).unwrap();
        for name in [
            "Evil.APP",
            "x.command",
            "a.exe",
            "b.BAT",
            "c.ps1",
            "d.lnk",
            "e.url",
            "f.js",
            "g.jar",
            "h.webloc",
            "i.appref-ms",
            "j.SettingContent-ms",
            "k.dmg",
        ] {
            let p = base.join(name);
            std::fs::write(&p, "x").unwrap();
            assert!(launch_risk(&p).is_some(), "{name}");
        }
        for name in [
            "readme.md",
            "photo.png",
            "main.rs",
            "exe",
            "notes.txt",
            "data.json",
        ] {
            let p = base.join(name);
            std::fs::write(&p, "x").unwrap();
            assert!(launch_risk(&p).is_none(), "{name}");
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let p = base.join("script.txt");
            std::fs::write(&p, "#!/bin/sh\n").unwrap();
            std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).unwrap();
            assert!(launch_risk(&p).is_some());
            // directories (exec bit = searchable) are fine
            assert!(launch_risk(&base).is_none());
        }
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn classifies_program_settings() {
        assert!(config_runs_program("filter.lfs.process", "x").is_some());
        assert!(config_runs_program("filter.lfs.required", "true").is_none());
        assert!(config_runs_program("diff.external", "x").is_some());
        assert!(config_runs_program("diff.renames", "true").is_none());
        assert!(config_runs_program("credential.helper", "x").is_some());
        assert!(config_runs_program("credential.https://a.b/c.helper", "x").is_some());
        assert!(config_runs_program("credential.username", "x").is_none());
        assert!(config_runs_program("gpg.program", "x").is_some());
        assert!(config_runs_program("gpg.ssh.defaultKeyCommand", "x").is_some());
        assert!(config_runs_program("gpg.format", "ssh").is_none());
        assert!(config_runs_program("core.fsmonitor", "x").is_none());
        assert!(config_runs_program("remote.a.b.uploadpack", "x").is_some());
        assert!(config_runs_program("remote.origin.url", "x").is_none());
        // URL rewriting runs no program
        assert!(config_runs_program("url.git@gh-work:.insteadof", "https://github.com/").is_none());
        assert!(config_runs_program("url.git@gh-work:o/.insteadof", "git@github.com:o/").is_none());
        assert!(!runs_on_fetch("url.git@gh-work:.insteadof"));
        assert!(runs_on_fetch("core.hooksPath"));
        assert!(runs_on_fetch("remote.origin.uploadpack"));
        assert!(!runs_on_fetch("diff.x.textconv"));
        assert_eq!(
            redact_credentials("https://host?email=a@b"),
            "https://host?email=a@b"
        );
        assert_eq!(
            redact_credentials("https://user:tok@host/org/repo.git?x=a@b"),
            "https://***@host/org/repo.git?x=a@b"
        );
    }

    #[test]
    fn parses_file_history_tokens() {
        let out = "s3\0p2\0A\0a@x\x001\0ren\x1eame\0\nR100\0old\0new\0s2\0p1\0A\0a@x\x001\0no diff\0s1\0\0A\0a@x\x001\0add\0\nA\0old\0";
        let h = parse_file_history(out, "new");
        assert_eq!(h.len(), 3);
        assert_eq!(h[0].status, "R");
        assert_eq!(h[0].old_path.as_deref(), Some("old"));
        assert_eq!(h[0].subject, "ren\x1eame");
        assert_eq!(h[1].sha, "s2");
        assert_eq!(h[1].path, "new");
        assert_eq!(h[2].status, "A");
        assert_eq!(h[2].path, "old");
        assert!(h[2].parents.is_empty());
    }

    #[test]
    fn parses_track() {
        assert_eq!(parse_track("ahead 3, behind 2"), (3, 2, false));
        assert_eq!(parse_track("behind 7"), (0, 7, false));
        assert_eq!(parse_track("gone"), (0, 0, true));
        assert_eq!(parse_track(""), (0, 0, false));
    }

    #[test]
    fn parses_worktree_porcelain() {
        let z = "worktree /r/main\0HEAD aaa\0branch refs/heads/main\0\0\
                 worktree /r/wt one\0HEAD bbb\0branch refs/heads/feat/x\0\
                 prunable gitdir file points to non-existent location\0\0\
                 worktree /r/wt2\0HEAD ccc\0detached\0locked why\ntwo\0\0\
                 worktree /r/wt3\0HEAD ddd\0detached\0locked\0\0\
                 worktree /r/bare.git\0bare\0\0";
        let plain = "worktree /r/main\nHEAD aaa\nbranch refs/heads/main\n\n\
                     worktree /r/wt one\nHEAD bbb\nbranch refs/heads/feat/x\n\
                     prunable gitdir file points to non-existent location\n\n\
                     worktree /r/wt2\nHEAD ccc\ndetached\nlocked \"why\\ntwo\"\n\n\
                     worktree /r/wt3\r\nHEAD ddd\r\ndetached\r\nlocked\r\n\r\n\
                     worktree /r/bare.git\nbare\n\n";
        for (out, nul) in [(z, true), (plain, false)] {
            let w = parse_worktrees(out, nul);
            assert_eq!(w.len(), 5, "nul={nul}");
            assert_eq!(w[0].path, "/r/main");
            assert_eq!(w[0].head.as_deref(), Some("aaa"));
            assert_eq!(w[0].branch.as_deref(), Some("main"));
            assert!(!w[0].detached && !w[0].bare && !w[0].locked && !w[0].prunable);
            assert_eq!(w[1].path, "/r/wt one");
            assert_eq!(w[1].branch.as_deref(), Some("feat/x"));
            assert!(w[1].prunable && !w[1].locked);
            assert_eq!(
                w[1].prunable_reason.as_deref(),
                Some("gitdir file points to non-existent location")
            );
            assert!(w[2].detached && w[2].locked && w[2].branch.is_none());
            assert_eq!(w[2].lock_reason.as_deref(), Some("why\ntwo"));
            assert!(w[3].locked && w[3].lock_reason.is_none());
            assert_eq!(w[3].path, "/r/wt3");
            assert!(w[4].bare && w[4].head.is_none() && w[4].branch.is_none());
        }
        assert!(parse_worktrees("", true).is_empty());
        assert!(parse_worktrees("", false).is_empty());
        // No trailing separator.
        assert_eq!(parse_worktrees("worktree /a\nHEAD x", false).len(), 1);
        assert_eq!(
            unquote_c_style(r#""a\tb \"q\" \\ \344\270\255""#),
            "a\tb \"q\" \\ 中"
        );
        assert_eq!(unquote_c_style("plain reason"), "plain reason");
        assert_eq!(unquote_c_style("\"open"), "\"open");
        let json = serde_json::to_value(&parse_worktrees(z, true)[2]).unwrap();
        assert_eq!(
            json,
            serde_json::json!({
                "path": "/r/wt2", "head": "ccc", "branch": null, "detached": true,
                "bare": false, "locked": true, "lockReason": "why\ntwo", "prunable": false,
                "prunableReason": null, "isMain": false, "isCurrent": false
            })
        );
    }

    #[test]
    fn parses_name_status() {
        let out = "M\0a.txt\0R087\0old.go\0new.go\0D\0gone.rs\0";
        let r = parse_name_status_z(out);
        assert_eq!(r.len(), 3);
        assert_eq!(r[1].path, "new.go");
        assert_eq!(r[1].old_path.as_deref(), Some("old.go"));
        assert_eq!(r[2].status, "D");
    }

    #[test]
    fn parses_log_records() {
        let out = "abc\0p1 p2\0Ann\0a@x\x00100\0Bob\0b@x\x00200\0Merge stuff\0\ndef\0\0A\x1enn\0a@x\x00100\0Ann\0a@x\x00100\0ro\x1eot\0";
        let c: Vec<Commit> = parse_log(out).collect();
        assert_eq!(c.len(), 2);
        assert_eq!(c[0].parents.list(), vec!["p1", "p2"]);
        assert_eq!(c[1].sha, "def");
        assert!(c[1].parents.list().is_empty());
        assert_eq!(c[1].subject, "ro\x1eot");
        assert_eq!(c[1].author, "A\x1enn");
        assert_eq!(parse_log("").count(), 0);
        assert_eq!(parse_log("\0").count(), 0);
        // Same JSON as the former owned `Commit` struct.
        let json: serde_json::Value =
            serde_json::from_str(&serde_json::to_string(&LogJson(out)).unwrap()).unwrap();
        assert_eq!(
            json[0],
            serde_json::json!({
                "sha": "abc", "parents": ["p1", "p2"], "author": "Ann", "email": "a@x",
                "time": 100, "committer": "Bob", "committerEmail": "b@x", "commitTime": 200,
                "subject": "Merge stuff"
            })
        );
        assert_eq!(json[1]["parents"], serde_json::json!([]));
        assert_eq!(serde_json::to_string(&LogJson("")).unwrap(), "[]");
    }

    /// `repo_state` before the process consolidation (8-10 git processes), kept to
    /// check that the consolidated version reports exactly the same.
    fn legacy_repo_state(repo: &Path) -> RepoState {
        let branch = git::try_run(repo, &["symbolic-ref", "-q", "--short", "HEAD"])
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let sha = git::try_run(repo, &["rev-parse", "-q", "--verify", "HEAD"])
            .map(|s| s.trim().to_string());
        let detached = branch.is_none() && sha.is_some();
        let out = git::run(
            repo,
            &[
                "for-each-ref",
                REF_FORMAT,
                "refs/heads",
                "refs/remotes",
                "refs/tags",
            ],
        )
        .unwrap();
        let refs = out.lines().filter_map(parse_ref_line).collect();
        let stash_out = git::try_run(repo, &["stash", "list", "--format=%H%x00%P%x00%ct%x00%s"])
            .unwrap_or_default();
        let stashes = stash_out
            .lines()
            .enumerate()
            .filter_map(|(i, l)| {
                let f: Vec<&str> = l.splitn(4, '\0').collect();
                (f.len() == 4).then(|| StashInfo {
                    index: i as u32,
                    sha: f[0].to_string(),
                    parents: f[1].split_whitespace().map(String::from).collect(),
                    time: f[2].parse().unwrap_or(0),
                    message: f[3].to_string(),
                })
            })
            .collect();
        let remotes = git::try_run(repo, &["remote"])
            .unwrap_or_default()
            .lines()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect();
        let operation = operation_in_progress(repo, &git_dir(repo));
        let submodules = if repo.join(".gitmodules").exists() {
            git::try_run(
                repo,
                &[
                    "config",
                    "-z",
                    "--file",
                    ".gitmodules",
                    "--get-regexp",
                    r"^submodule\..*\.path$",
                ],
            )
            .unwrap_or_default()
            .split('\0')
            .filter_map(|e| e.split_once('\n').map(|(_, p)| p.to_string()))
            .filter(|p| !p.is_empty())
            .collect()
        } else {
            Vec::new()
        };
        let user_name = git::try_run(repo, &["config", "user.name"]).map(|s| s.trim().to_string());
        let user_email =
            git::try_run(repo, &["config", "user.email"]).map(|s| s.trim().to_string());
        RepoState {
            head: HeadInfo {
                branch,
                sha,
                detached,
            },
            refs,
            stashes,
            remotes,
            operation,
            submodules,
            user_name,
            user_email,
            worktrees: Vec::new(),
        }
    }

    /// git processes `f` starts on this thread.
    fn spawns<T>(f: impl FnOnce() -> T) -> (T, usize) {
        let before = git::SPAWNED.with(|n| n.get());
        let r = f();
        (r, git::SPAWNED.with(|n| n.get()) - before)
    }

    /// (legacy, new) state JSON and process counts; asserts they're equal.
    fn compare_states(repo: &Path, what: &str) -> (usize, usize) {
        let (old, old_n) = spawns(|| serde_json::to_value(legacy_repo_state(repo)).unwrap());
        let (new, new_n) = spawns(|| serde_json::to_value(repo_state_sync(repo).unwrap()).unwrap());
        assert_eq!(old, new, "{what}");
        eprintln!("repo_state {what}: {old_n} -> {new_n} git processes");
        (old_n, new_n)
    }

    #[test]
    fn repo_state_matches_the_unconsolidated_version() {
        use std::process::Command;
        let dir = std::env::temp_dir().join(format!("gitdiff-state-eq-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let dir = v::simplify(std::fs::canonicalize(&dir).unwrap());
        let sh = |args: &[&str]| {
            let o = Command::new("git")
                .current_dir(&dir)
                .env("GIT_AUTHOR_NAME", "T")
                .env("GIT_AUTHOR_EMAIL", "t@e")
                .env("GIT_COMMITTER_NAME", "T")
                .env("GIT_COMMITTER_EMAIL", "t@e")
                .args(args)
                .output()
                .unwrap();
            assert!(
                o.status.success(),
                "{args:?}: {}",
                String::from_utf8_lossy(&o.stderr)
            );
        };
        sh(&["init", "-q", "-b", "main"]);
        sh(&["config", "commit.gpgsign", "false"]);
        compare_states(&dir, "unborn");
        sh(&["config", "user.name", " Name With Spaces "]);
        sh(&["config", "user.email", "me@example.com"]);
        std::fs::write(dir.join("a.txt"), "1\n").unwrap();
        sh(&["add", "a.txt"]);
        sh(&["commit", "-qm", "one"]);
        sh(&["commit", "-q", "--allow-empty", "-m", "two"]);
        sh(&["tag", "light"]);
        sh(&["tag", "-a", "-m", "annotated", "v1.0", "HEAD~1"]);
        // Remotes (sorted, dotted names, defined without url) and tracking branches.
        sh(&["remote", "add", "zeta", "https://example.invalid/z.git"]);
        sh(&["remote", "add", "origin", "https://example.invalid/o.git"]);
        sh(&[
            "config",
            "remote.dot.ted.url",
            "https://example.invalid/d.git",
        ]);
        sh(&[
            "config",
            "remote.fetchonly.fetch",
            "+refs/heads/*:refs/remotes/fetchonly/*",
        ]);
        sh(&["config", "remote.pushDefault", "origin"]);
        sh(&["update-ref", "refs/remotes/origin/main", "HEAD~1"]);
        sh(&["update-ref", "refs/remotes/origin/HEAD", "HEAD~1"]);
        sh(&["update-ref", "refs/remotes/dot.ted/feature", "HEAD"]);
        sh(&["branch", "--set-upstream-to=origin/main", "main"]);
        sh(&["branch", "gone-branch"]);
        sh(&["config", "branch.gone-branch.remote", "origin"]);
        sh(&["config", "branch.gone-branch.merge", "refs/heads/nope"]);
        sh(&["branch", "plain", "HEAD~1"]);
        compare_states(&dir, "branches");
        // Stashes (one with a multi-word message).
        std::fs::write(dir.join("a.txt"), "2\n").unwrap();
        sh(&["stash", "push", "-q", "-m", "first stash"]);
        std::fs::write(dir.join("a.txt"), "3\n").unwrap();
        sh(&["stash", "push", "-q"]);
        let (old_n, new_n) = compare_states(&dir, "stashes");
        assert!(new_n < old_n, "{old_n} -> {new_n}");
        assert!(new_n <= 5, "{new_n}");
        // Submodule config, a value-less user.name, detached HEAD, merge in progress.
        std::fs::write(
            dir.join(".gitmodules"),
            "[submodule \"s\"]\n\tpath = sub dir\n\turl = ./x\n",
        )
        .unwrap();
        compare_states(&dir, "gitmodules");
        sh(&["config", "--add", "user.name", "Second"]);
        compare_states(&dir, "multi-valued user.name");
        sh(&["checkout", "-q", "--detach", "HEAD~1"]);
        compare_states(&dir, "detached");
        sh(&["checkout", "-q", "main"]);
        sh(&["checkout", "-q", "-b", "side", "HEAD~1"]);
        std::fs::write(dir.join("a.txt"), "side\n").unwrap();
        sh(&["commit", "-qam", "side"]);
        sh(&["checkout", "-q", "main"]);
        std::fs::write(dir.join("a.txt"), "main\n").unwrap();
        sh(&["commit", "-qam", "main"]);
        let _ = Command::new("git")
            .current_dir(&dir)
            .args(["merge", "-q", "side"])
            .output();
        compare_states(&dir, "merge conflict");
        // Branch named like a tag: `symbolic-ref --short` disambiguates.
        sh(&["merge", "--abort"]);
        sh(&["tag", "side"]);
        sh(&["checkout", "-q", "side"]);
        compare_states(&dir, "ambiguous branch name");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Timings on a big repository (not run by default):
    /// `GITDIFF_PERF_REPO=/path cargo test --release perf_ -- --ignored --nocapture`.
    #[test]
    #[ignore]
    fn perf_repo_state_and_log() {
        use std::time::Instant;
        let Ok(path) = std::env::var("GITDIFF_PERF_REPO") else {
            return;
        };
        let repo = v::dir(&path).unwrap();
        let runs = 20;
        let time = |f: &dyn Fn()| {
            f();
            let t = Instant::now();
            for _ in 0..runs {
                f();
            }
            t.elapsed().as_secs_f64() * 1000.0 / runs as f64
        };
        let (_, old_n) = spawns(|| legacy_repo_state(&repo));
        let (_, new_n) = spawns(|| repo_state_sync(&repo).unwrap());
        let old_ms = time(&|| {
            legacy_repo_state(&repo);
        });
        let new_ms = time(&|| {
            repo_state_sync(&repo).unwrap();
        });
        let refs = repo_state_sync(&repo).unwrap().refs.len();
        eprintln!(
            "repo_state ({refs} refs): legacy {old_n} processes {old_ms:.1} ms, new {new_n} processes {new_ms:.1} ms"
        );
        assert_eq!(
            serde_json::to_value(legacy_repo_state(&repo)).unwrap(),
            serde_json::to_value(repo_state_sync(&repo).unwrap()).unwrap()
        );
        for limit in [5000u32, 20000] {
            let r = path.clone();
            let t = Instant::now();
            let json = tauri::async_runtime::block_on(log_json(r, vec![], limit)).unwrap();
            let ms = t.elapsed().as_secs_f64() * 1000.0;
            // What the former owned `Vec<Commit>` held on top of git's output and the JSON.
            let fmt = format!("--format={LOG_FORMAT}");
            let lim = format!("--max-count={limit}");
            let out = git::exec(
                &repo,
                &[
                    "log",
                    "-z",
                    "--date-order",
                    &lim,
                    &fmt,
                    "--branches",
                    "--remotes",
                    "--tags",
                    "HEAD",
                    "--",
                ],
                None,
            )
            .unwrap()
            .stdout;
            let out = String::from_utf8(out).unwrap();
            let commits: Vec<Commit> = parse_log(&out).collect();
            let strings: usize = commits
                .iter()
                .map(|c| {
                    c.sha.len()
                        + c.author.len()
                        + c.email.len()
                        + c.committer.len()
                        + c.committer_email.len()
                        + c.subject.len()
                        + c.parents.list().iter().map(|p| p.len() + 24).sum::<usize>()
                })
                .sum();
            let allocs: usize = commits.iter().map(|c| 7 + c.parents.list().len()).sum();
            let owned = strings + commits.len() * (6 * 24 + 24 + 16);
            eprintln!(
                "log {limit}: {} commits, git output {:.2} MB, JSON {:.2} MB, {ms:.0} ms; avoided: copy of the output ({:.2} MB) + owned Vec<Commit> ~{:.2} MB in {allocs} allocations",
                commits.len(),
                out.len() as f64 / 1e6,
                json.len() as f64 / 1e6,
                out.len() as f64 / 1e6,
                owned as f64 / 1e6,
            );
        }
    }
}
