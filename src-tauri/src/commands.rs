//! Tauri commands exposed to the frontend. All git work runs on a blocking thread
//! pool so the UI thread never waits on a git process.

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use tauri::AppHandle;
use tauri_plugin_opener::OpenerExt;

use crate::git;
use crate::validate as v;

type CmdResult<T> = Result<T, String>;

async fn blocking<T, F>(f: F) -> CmdResult<T>
where
    T: Send + 'static,
    F: FnOnce() -> CmdResult<T> + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| e.to_string())?
}

/// Used with `-z`: every field is NUL-terminated (fields can't contain NUL), so a
/// record is always exactly `LOG_FIELDS` tokens, whatever bytes names / subjects hold.
const LOG_FORMAT: &str = "%H%x00%P%x00%an%x00%ae%x00%at%x00%cn%x00%ce%x00%ct%x00%s";
const LOG_FIELDS: usize = 9;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoInfo {
    root: String,
    name: String,
    git_dir: String,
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
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Commit {
    sha: String,
    parents: Vec<String>,
    author: String,
    email: String,
    time: i64,
    committer: String,
    committer_email: String,
    commit_time: i64,
    subject: String,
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

// ---------------------------------------------------------------------------
// Parsing helpers
// ---------------------------------------------------------------------------

/// Parse `git log -z --format=LOG_FORMAT` output: NUL-separated fields, `LOG_FIELDS`
/// per commit (the last field of a record is followed by git's `-z` record NUL).
fn parse_log(out: &str) -> Vec<Commit> {
    let out = out.strip_suffix('\0').unwrap_or(out);
    if out.is_empty() {
        return Vec::new();
    }
    let toks: Vec<&str> = out.split('\0').collect();
    let (records, _) = toks.as_chunks::<LOG_FIELDS>();
    records
        .iter()
        .map(|f| Commit {
            sha: f[0].trim_start_matches(['\n', '\r']).to_string(),
            parents: f[1].split_whitespace().map(String::from).collect(),
            author: f[2].to_string(),
            email: f[3].to_string(),
            time: f[4].parse().unwrap_or(0),
            committer: f[5].to_string(),
            committer_email: f[6].to_string(),
            commit_time: f[7].parse().unwrap_or(0),
            subject: f[8].to_string(),
        })
        .collect()
}

/// Parse `--name-status -z` output.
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

fn empty_tree(repo: &Path) -> Result<String, String> {
    git::run_stdin(repo, &["hash-object", "-t", "tree", "--stdin"], b"")
        .map(|s| s.trim().to_string())
}

/// True if the index has unmerged entries.
fn has_unmerged(repo: &Path) -> bool {
    git::try_run(repo, &["ls-files", "-u", "-z"]).is_some_and(|s| !s.is_empty())
}

/// The operation in progress, as reported to the UI (`Operation` in git.ts).
fn operation_in_progress(repo: &Path) -> Option<&'static str> {
    let gd = git_dir(repo);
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
    // A multi-commit cherry-pick / revert stopped between commits (e.g. after a
    // conflict was committed): the sequencer still has work queued.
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

// ---------------------------------------------------------------------------
// Repository / read commands
// ---------------------------------------------------------------------------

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
        let name = root
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| root.to_string_lossy().into_owned());
        Ok(RepoInfo {
            root: root.to_string_lossy().into_owned(),
            name,
            git_dir: gd.to_string_lossy().into_owned(),
        })
    })
    .await
}

#[tauri::command]
pub async fn init_repo(path: String) -> CmdResult<()> {
    blocking(move || {
        let dir = v::dir(&path)?;
        git::run(&dir, &["init"]).map(|_| ())
    })
    .await
}

#[tauri::command]
pub async fn clone_repo(url: String, parent: String, name: String) -> CmdResult<String> {
    blocking(move || {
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
        git::run_verbose(&parent, &["clone", "--", &url, &name])?;
        Ok(target.to_string_lossy().into_owned())
    })
    .await
}

#[tauri::command]
pub async fn repo_state(repo: String) -> CmdResult<RepoState> {
    blocking(move || {
        let repo = v::dir(&repo)?;
        let branch = git::try_run(&repo, &["symbolic-ref", "-q", "--short", "HEAD"])
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let sha = git::try_run(&repo, &["rev-parse", "-q", "--verify", "HEAD"])
            .map(|s| s.trim().to_string());
        let detached = branch.is_none() && sha.is_some();

        let fmt = "%(refname)%00%(objectname)%00%(*objectname)%00%(upstream:short)%00%(upstream:track,nobracket)%00%(HEAD)";
        let out = git::run(
            &repo,
            &["for-each-ref", &format!("--format={fmt}"), "refs/heads", "refs/remotes", "refs/tags"],
        )?;
        let mut refs = Vec::new();
        for line in out.lines() {
            let f: Vec<&str> = line.split('\0').collect();
            if f.len() < 6 {
                continue;
            }
            let full = f[0];
            let target = if f[2].is_empty() { f[1] } else { f[2] };
            let (kind, name, remote) = if let Some(n) = full.strip_prefix("refs/heads/") {
                ("local", n.to_string(), None)
            } else if let Some(n) = full.strip_prefix("refs/remotes/") {
                if n.ends_with("/HEAD") {
                    continue;
                }
                let remote = n.split('/').next().map(String::from);
                ("remote", n.to_string(), remote)
            } else if let Some(n) = full.strip_prefix("refs/tags/") {
                ("tag", n.to_string(), None)
            } else {
                continue;
            };
            let (ahead, behind, gone) = parse_track(f[4]);
            refs.push(RefInfo {
                kind,
                name,
                full: full.to_string(),
                sha: target.to_string(),
                remote,
                upstream: Some(f[3].to_string()).filter(|s| !s.is_empty()),
                ahead,
                behind,
                gone,
                is_head: f[5] == "*",
            });
        }

        let stash_out = git::try_run(
            &repo,
            &["stash", "list", "--format=%H%x00%P%x00%ct%x00%s"],
        )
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

        let remotes = git::try_run(&repo, &["remote"])
            .unwrap_or_default()
            .lines()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect();

        let operation = operation_in_progress(&repo);

        let submodules = if repo.join(".gitmodules").exists() {
            // `-z`: each entry is `key\nvalue\0`, so paths with spaces stay intact.
            git::try_run(
                &repo,
                &["config", "-z", "--file", ".gitmodules", "--get-regexp", r"^submodule\..*\.path$"],
            )
            .unwrap_or_default()
            .split('\0')
            .filter_map(|e| e.split_once('\n').map(|(_, p)| p.to_string()))
            .filter(|p| !p.is_empty())
            .collect()
        } else {
            Vec::new()
        };

        let user_name = git::try_run(&repo, &["config", "user.name"]).map(|s| s.trim().to_string());
        let user_email = git::try_run(&repo, &["config", "user.email"]).map(|s| s.trim().to_string());

        Ok(RepoState {
            head: HeadInfo { branch, sha, detached },
            refs,
            stashes,
            remotes,
            operation,
            submodules,
            user_name,
            user_email,
        })
    })
    .await
}

/// Commit graph data. `tips` empty => all branches, remotes, tags and HEAD.
#[tauri::command]
pub async fn log(repo: String, tips: Vec<String>, limit: u32) -> CmdResult<Vec<Commit>> {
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
            if head_exists(&repo) {
                args.push("HEAD");
            }
        } else {
            args.extend(tips.iter().map(String::as_str));
        }
        args.push("--");
        match git::exec(&repo, &args, None) {
            Ok(o) if o.code == 0 => Ok(parse_log(&o.stdout_str())),
            // Empty repository / no refs at all.
            Ok(o) if !head_exists(&repo) && tips.is_empty() => {
                let _ = o;
                Ok(Vec::new())
            }
            Ok(o) => Err(o.message()),
            Err(e) => Err(e),
        }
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
        let out = git::run(
            &repo,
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
    })
    .await
}

/// Largest diff output we hand to the UI.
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
        let too_large = || DiffResult {
            text: String::new(),
            binary: false,
            too_large: true,
            lossy: false,
        };
        let mut args: Vec<String> = Vec::new();
        // Patches for partial staging/discarding are built from these diffs, so they must
        // show the real blob contents (never a textconv rendering or an external diff),
        // and the user's `diff.submodule=log|diff` must not change the format. textconv
        // is also a program the repository's config could make us run on every click.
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
            // `diff-files`, not `diff`: porcelain `git diff` refreshes the index and
            // rewrites .git/index even with optional locks off. Stat-only changes show
            // nothing either way (the content is compared).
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
        let out = git::exec_literal(&repo, &argv, None)?;
        if !ok_codes.contains(&out.code) {
            return Err(out.message());
        }
        if out.stdout.len() > MAX_DIFF {
            return Ok(too_large());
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
                let full = repo.join(&path);
                let canon = std::fs::canonicalize(&full).map_err(|e| e.to_string())?;
                if !v::simplify(canon).starts_with(&repo) {
                    return Err("文件不在仓库内".into());
                }
                let meta = std::fs::metadata(&full).map_err(|e| e.to_string())?;
                if meta.len() as usize > MAX {
                    return Err("文件过大".into());
                }
                std::fs::read(&full).map_err(|e| e.to_string())?
            }
            Some(r) => {
                let spec = if r == ":" {
                    format!(":{path}")
                } else {
                    format!("{}:{path}", v::rev(r)?)
                };
                // Check the blob size first so a huge file is never read into memory.
                let size = git::exec(&repo, &["cat-file", "-s", &spec], None)?;
                if size.code != 0 {
                    return Err(size.message());
                }
                let n: u64 = size.stdout_str().trim().parse().unwrap_or(0);
                if n > MAX as u64 {
                    return Err("文件过大".into());
                }
                let o = git::exec(&repo, &["show", &spec], None)?;
                if o.code != 0 {
                    return Err(o.message());
                }
                o.stdout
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
        let mut o = git::exec_literal(&repo, &args, None)?;
        // A global `blame.ignoreRevsFile` (common: `.git-blame-ignore-revs`) makes blame
        // fail in every repository that lacks the file, and `-c blame.ignoreRevsFile=`
        // can't clear it. Retry once without the global config (git >= 2.32); our own
        // `-c` settings still apply.
        if o.code != 0 && o.stderr.contains("could not open object name list") {
            o = git::exec_env(
                &repo,
                &args,
                None,
                git::Pathspec::Literal,
                &[("GIT_CONFIG_GLOBAL", NULL_DEVICE)],
            )?;
        }
        if o.code != 0 {
            return Err(o.message());
        }
        let out = o.stdout_str();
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

/// Parse `git log -z --format=<6 NUL-separated fields> --name-status` output. Tokens are
/// NUL-separated: 6 header fields, then (optionally) a status token (git puts a `\n`
/// before it) and one or two paths (R / C). Fields and paths can't contain NUL, so any
/// other byte (tabs, newlines, quotes, 0x1E) is just data.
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
pub async fn file_history(repo: String, path: String, limit: u32) -> CmdResult<Vec<HistoryEntry>> {
    blocking(move || {
        let repo = v::dir(&repo)?;
        let path = v::rel_path(&path)?;
        let max = format!("--max-count={}", limit.clamp(1, 10_000));
        let out = git::run_literal(
            &repo,
            &[
                "log",
                "--follow",
                "-M",
                "-z",
                &max,
                "--format=%H%x00%P%x00%an%x00%ae%x00%at%x00%s",
                "--name-status",
                "--",
                &path,
            ],
        )?;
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

// ---------------------------------------------------------------------------
// Working tree commands
// ---------------------------------------------------------------------------

// Paths go through `--pathspec-from-file` on stdin (no command-line length limit) and
// are always literal; an empty list means "everything" (`.`).

#[tauri::command]
pub async fn stage(repo: String, paths: Vec<String>) -> CmdResult<()> {
    blocking(move || {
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
        let repo = v::dir(&repo)?;
        let paths = v::rel_paths(&paths)?;
        // `git reset <paths>` without a commit: resets the entries to HEAD, and in an
        // unborn repository removes them from the index (`rm --cached` refused files
        // with both staged and unstaged changes, "AM").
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

/// Discard unstaged changes for tracked files and delete untracked ones. Never acts on
/// the whole repository: "." / "" are rejected, and empty lists are no-ops.
#[tauri::command]
pub async fn discard(repo: String, tracked: Vec<String>, untracked: Vec<String>) -> CmdResult<()> {
    blocking(move || {
        let repo = v::dir(&repo)?;
        let tracked = v::rel_file_paths(&tracked)?;
        let untracked = v::rel_file_paths(&untracked)?;
        // Untracked directories are only listed when they are separate repositories:
        // never delete one (its commits may exist nowhere else). Check all before
        // touching anything.
        for p in &untracked {
            let is_dir = std::fs::symlink_metadata(repo.join(p)).is_ok_and(|m| m.is_dir());
            if is_dir || p.ends_with('/') || p.ends_with('\\') {
                return Err(format!(
                    "{p} 是嵌套的 git 仓库（或目录），为避免删除其中的提交，GitDiff 不会丢弃它，请手动处理"
                ));
            }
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

/// Discard ALL local changes (staged, unstaged, untracked) in an undoable way: the
/// changes are first saved as a stash commit whose sha is returned, then dropped.
#[tauri::command]
pub async fn discard_all(repo: String) -> CmdResult<Option<String>> {
    blocking(move || {
        let repo = v::dir(&repo)?;
        if !head_exists(&repo) {
            return Err("首次提交前无法丢弃全部改动（git stash 需要至少一个提交）".into());
        }
        let before = git::try_run(&repo, &["rev-parse", "-q", "--verify", "refs/stash"]);
        git::run(
            &repo,
            &[
                "stash",
                "push",
                "--include-untracked",
                "-q",
                "-m",
                "GitDiff: discarded changes",
            ],
        )?;
        let after = git::try_run(&repo, &["rev-parse", "-q", "--verify", "refs/stash"]);
        if after.is_none() || after == before {
            return Ok(None);
        }
        let sha = after.unwrap_or_default().trim().to_string();
        // Keep the snapshot reachable (gc must not prune it, and a failed undo must not
        // lose it) under a ref the UI never lists.
        keep_discard_snapshot(&repo, &sha)?;
        // Only drop the entry we just created.
        let top = git::try_run(&repo, &["rev-parse", "-q", "--verify", "stash@{0}"]);
        if top.as_deref().map(str::trim) != Some(sha.as_str()) {
            return Err("stash 列表已变化，未删除临时 stash".into());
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
        let repo = v::dir(&repo)?;
        let message = v::message(&message)?;
        if message.trim().is_empty() {
            return Err("提交信息不能为空".into());
        }
        // A repo bound to a GitHub account must commit with that account's email.
        crate::accounts::commit_guard(&repo)?;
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

/// Append a pattern to the repository's .gitignore. Appends in place (never rewrites
/// the file), so a failure can't truncate existing rules.
#[tauri::command]
pub async fn ignore_path(repo: String, pattern: String) -> CmdResult<()> {
    blocking(move || {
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

// ---------------------------------------------------------------------------
// Ref-changing actions
// ---------------------------------------------------------------------------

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

/// Why a config key makes git start a program, if it does. `value` is needed for keys
/// that only run something in a particular form.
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
            | "core.alternaterefscommand"
            | "credential.helper"
            | "uploadpack.packobjectshook"
    ) || (k.starts_with("credential.") && k.ends_with(".helper"))
        || (k.starts_with("remote.")
            && (k.ends_with(".uploadpack") || k.ends_with(".receivepack") || k.ends_with(".vcs")))
}

/// Hooks `git fetch` may run (ref updates, auto gc).
const FETCH_HOOKS: [&str; 2] = ["reference-transaction", "pre-auto-gc"];

/// One reason the repository could run a program: the config key / hook name (for
/// matching) and a human-readable description.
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
/// `git config` / `git rev-parse`.
fn trust_reasons(repo: &Path) -> Vec<TrustReason> {
    let mut res = Vec::new();
    let out = git::try_run(repo, &["config", "--list", "--show-scope", "-z"]).unwrap_or_default();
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
    res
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
fn fetch_runs_program(repo: &Path) -> Option<String> {
    trust_reasons(repo)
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
        })
}

/// Reasons this repository's own config / hooks would make GitDiff's automatic or
/// user-initiated git commands run programs (empty = nothing to trust). Only runs
/// `git config` and `git rev-parse`, so it is safe before the repo is trusted.
#[tauri::command]
pub async fn trust_check(repo: String) -> CmdResult<Vec<String>> {
    blocking(move || {
        let repo = v::dir(&repo)?;
        Ok(trust_reasons(&repo).into_iter().map(|r| r.text).collect())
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
/// (typically "conflicts in index", or the index can't be restored), retry without
/// `--index`. If the first attempt changed the working tree (e.g. merge conflicts),
/// report its error instead of piling a second apply on top.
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

#[tauri::command]
pub async fn action(repo: String, action: Action) -> CmdResult<String> {
    blocking(move || {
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
                git::run_verbose(r, &["push", &rm, "--delete", &format!("refs/heads/{n}")])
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
            Action::Reset { target, mode, guard } => {
                let t = v::rev(&target)?;
                let flag = match mode.as_str() {
                    "soft" => "--soft",
                    "hard" => "--hard",
                    // like --hard, but refuses instead of overwriting local changes (undo / redo of a hard reset)
                    "keep" => "--keep",
                    _ => "--mixed",
                };
                if let Some(g) = &guard {
                    check_head(r, g)?;
                }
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
                git::run_verbose(r, &["push", &rm, &format!("refs/tags/{n}")])
            }
            Action::DeleteRemoteTag { remote, name } => {
                let rm = v::remote(&remote)?;
                let n = v::refspec_part(&name)?;
                git::run_verbose(r, &["push", &rm, "--delete", &format!("refs/tags/{n}")])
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
            Action::Fetch { remote, prune, background } => {
                if background {
                    if let Some(key) = fetch_runs_program(r) {
                        return Err(format!(
                            "{FETCH_SKIPPED}该仓库自身配置了 {key}，会在 Fetch 时运行外部程序，已跳过自动 Fetch。手动 Fetch 不受影响。"
                        ));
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
                git::run_verbose(r, &args)
            }
            Action::Pull { mode } => {
                let mut args = vec!["pull", "--no-edit"];
                match mode.as_str() {
                    "ff-only" => args.push("--ff-only"),
                    "rebase" => args.push("--rebase"),
                    "merge" => args.push("--no-rebase"),
                    _ => {}
                }
                git::run_verbose(r, &args)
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
                git::run_verbose(r, &args)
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
                let theirs = side == "theirs";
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
        }
    })
    .await
}

// ---------------------------------------------------------------------------
// OS integration
// ---------------------------------------------------------------------------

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
        assert!(config_runs_program("gpg.format", "ssh").is_none());
        assert!(config_runs_program("core.fsmonitor", "x").is_none());
        assert!(config_runs_program("remote.a.b.uploadpack", "x").is_some());
        assert!(config_runs_program("remote.origin.url", "x").is_none());
        // what an account binding writes (see accounts.rs)
        assert!(config_runs_program("url.git@gh-work:.insteadof", "https://github.com/").is_none());
        assert!(config_runs_program("url.git@gh-work:o/.insteadof", "git@github.com:o/").is_none());
        assert!(config_runs_program("gitdiff.account", "x").is_none());
        assert!(config_runs_program("gitdiff.sshalias", "gh-work").is_none());
        assert!(config_runs_program("gitdiff.email", "a@b.c").is_none());
        assert!(!runs_on_fetch("url.git@gh-work:.insteadof"));
        assert!(runs_on_fetch("remote.origin.uploadpack"));
        assert!(!runs_on_fetch("diff.x.textconv"));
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
        let out = "abc\0p1 p2\0Ann\0a@x\x00100\0Bob\0b@x\x00200\0Merge stuff\0def\0\0A\x1enn\0a@x\x00100\0Ann\0a@x\x00100\0ro\x1eot\0";
        let c = parse_log(out);
        assert_eq!(c.len(), 2);
        assert_eq!(c[0].parents, vec!["p1", "p2"]);
        assert_eq!(c[1].parents.len(), 0);
        assert_eq!(c[1].subject, "ro\x1eot");
        assert_eq!(c[1].author, "A\x1enn");
        assert!(parse_log("").is_empty());
    }
}
