//! Thin wrapper around the system `git` executable.
//!
//! Every invocation passes arguments as an argv array (never through a shell), so user
//! input can't be interpreted as shell syntax. Callers are responsible for validating
//! revisions / paths (see `validate`) and for putting paths after `--`. Commands that
//! take user-supplied paths use the `*_literal` / `run_pathspecs` variants so file names
//! containing glob characters or `:(magic)` can never match other files.

use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, OnceLock};

use serde::Serialize;

use crate::env;

pub struct Output {
    pub stdout: Vec<u8>,
    pub stderr: String,
    pub code: i32,
}

impl Output {
    pub fn stdout_str(&self) -> String {
        String::from_utf8_lossy(&self.stdout).into_owned()
    }
    /// Combined message for error reporting (git writes conflicts to stdout).
    pub fn message(&self) -> String {
        let mut msg = self.stderr.trim().to_string();
        let out = String::from_utf8_lossy(&self.stdout);
        let out = out.trim();
        if !out.is_empty() {
            if !msg.is_empty() {
                msg.push('\n');
            }
            msg.push_str(out);
        }
        if msg.is_empty() {
            msg = format!("git exited with code {}", self.code);
        }
        msg
    }
}

/// Error returned by a network command that `cancel_network` killed.
pub const CANCELLED: &str = "已取消";

/// Absolute path of the git executable, resolved once from the sanitized PATH (never
/// relative to the repository we run in). None if git could not be found.
pub fn git_path() -> Option<&'static Path> {
    static GIT: OnceLock<Option<PathBuf>> = OnceLock::new();
    GIT.get_or_init(resolve_git).as_deref()
}

fn resolve_git() -> Option<PathBuf> {
    if let Some(p) = env::find_executable("git") {
        return Some(p);
    }
    // Like VS Code's findGit: the standard Git for Windows locations, for when the
    // installer was told not to touch PATH.
    #[cfg(windows)]
    {
        let candidates = [
            ("ProgramFiles", r"Git\cmd\git.exe"),
            ("ProgramFiles(x86)", r"Git\cmd\git.exe"),
            ("ProgramW6432", r"Git\cmd\git.exe"),
            ("LOCALAPPDATA", r"Programs\Git\cmd\git.exe"),
        ];
        for (var, rel) in candidates {
            if let Some(base) = std::env::var_os(var).filter(|b| Path::new(b).is_absolute()) {
                let p = Path::new(&base).join(rel);
                if env::is_executable(&p) {
                    return Some(p);
                }
            }
        }
    }
    None
}

/// Don't flash a console window for every child process on Windows.
pub fn hide_window(cmd: &mut Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(not(windows))]
    let _ = cmd;
}

/// Environment variables inherited from whoever launched us that would redirect git to
/// another repository / index / object store, inject config, or change how pathspecs
/// and diffs are interpreted. A `GIT_DIR` left in the launching shell once made a
/// discard delete a tracked file in a different repository.
const STRIPPED_GIT_ENV: &[&str] = &[
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_CONFIG",
    "GIT_CONFIG_PARAMETERS",
    "GIT_CONFIG_COUNT",
    "GIT_OBJECT_DIRECTORY",
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_IMPLICIT_WORK_TREE",
    "GIT_GRAFT_FILE",
    "GIT_INDEX_FILE",
    "GIT_NO_REPLACE_OBJECTS",
    "GIT_REPLACE_REF_BASE",
    "GIT_PREFIX",
    "GIT_SHALLOW_FILE",
    "GIT_COMMON_DIR",
    "GIT_GLOB_PATHSPECS",
    "GIT_NOGLOB_PATHSPECS",
    "GIT_ICASE_PATHSPECS",
    "GIT_LITERAL_PATHSPECS",
    "GIT_EXTERNAL_DIFF",
    "GIT_EXEC_PATH",
    "GIT_ATTR_SOURCE",
    "GIT_DIFF_OPTS",
];

/// Repository-location variables that must not leak into the integrated terminal either.
pub const REPO_LOCATION_ENV: &[&str] = &[
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_OBJECT_DIRECTORY",
    "GIT_COMMON_DIR",
    "GIT_PREFIX",
];

fn is_config_env_pair(k: &str) -> bool {
    k.starts_with("GIT_CONFIG_KEY_") || k.starts_with("GIT_CONFIG_VALUE_")
}

/// The git executable with our environment, no working directory.
fn git_command() -> Command {
    let mut cmd = Command::new(git_path().unwrap_or(Path::new("git")));
    for k in STRIPPED_GIT_ENV {
        cmd.env_remove(k);
    }
    for (k, _) in std::env::vars_os() {
        if k.to_str().is_some_and(is_config_env_pair) {
            cmd.env_remove(&k);
        }
    }
    // Proxies, ssh agent, locale, ... from the user's login shell (macOS GUI launch).
    for (k, v) in env::imported_vars() {
        cmd.env(k, v);
    }
    // English messages: the UI recognises some of git's output (push rejected, stale
    // lease, dubious ownership). LC_ALL would override LC_MESSAGES, so move its value
    // to LC_CTYPE (keeps the user's charset for hooks) and drop it.
    if let Some(all) = env::effective_var("LC_ALL") {
        if env::effective_var("LC_CTYPE").is_none() {
            cmd.env("LC_CTYPE", all);
        }
    }
    cmd.env_remove("LC_ALL").env("LC_MESSAGES", "C");
    cmd.args([
        "-c",
        "core.quotepath=false",
        "-c",
        "color.ui=false",
        "-c",
        "log.showSignature=false",
        "-c",
        "diff.noprefix=false",
        // Commit messages are decoded as UTF-8 by the frontend.
        "-c",
        "i18n.logOutputEncoding=UTF-8",
        // An untrusted repo's config must not be able to make us run a program on
        // every status refresh.
        "-c",
        "core.fsmonitor=false",
    ])
    .env("PATH", env::shell_path())
    // Never block waiting for a password/editor on a tty we don't have.
    .env("GIT_TERMINAL_PROMPT", "0")
    .env("GIT_EDITOR", ":")
    .env("GIT_SEQUENCE_EDITOR", ":")
    .env("GIT_PAGER", "cat")
    // Only well-known transports: blocks `ext::` and other remote helpers that a
    // malicious URL / submodule / config could use to run commands.
    .env("GIT_ALLOW_PROTOCOL", "https:http:ssh:git:file")
    // Don't take optional locks (status refresh) so we don't fight the user's git.
    .env("GIT_OPTIONAL_LOCKS", "0");
    hide_window(&mut cmd);
    cmd
}

fn base_command(cwd: &Path) -> Command {
    let mut cmd = git_command();
    cmd.current_dir(cwd);
    cmd
}

/// Subcommands that may talk to a remote.
fn is_network(args: &[&str]) -> bool {
    matches!(
        git_subcommand(args).map(|(sub, _)| sub),
        Some("fetch" | "pull" | "push" | "clone" | "ls-remote" | "submodule")
    )
}

/// Extract the git subcommand and its trailing arguments, skipping leading global flags
/// such as `-c key=val`, `-C <dir>`, or `--no-pager`.
fn git_subcommand<'a>(args: &'a [&'a str]) -> Option<(&'a str, &'a [&'a str])> {
    let mut i = 0;
    while i < args.len() {
        let a = args[i];
        if a == "--" {
            return None;
        }
        if matches!(
            a,
            "-c" | "-C" | "--git-dir" | "--work-tree" | "--namespace" | "--config-env"
        ) {
            i += 2;
            continue;
        }
        if a.starts_with('-') {
            i += 1;
            continue;
        }
        return Some((a, &args[i + 1..]));
    }
    None
}

/// Commands that mutate repository state or perform network transfers; the updater refuses
/// to replace the binary / restart the app while any of these are running.
fn is_mutating_or_network(args: &[&str]) -> bool {
    let Some((sub, rest)) = git_subcommand(args) else {
        return false;
    };
    match sub {
        "fetch" | "pull" | "push" | "clone" | "ls-remote" | "submodule" | "add" | "rm" | "mv"
        | "reset" | "restore" | "checkout" | "switch" | "commit" | "merge" | "rebase"
        | "cherry-pick" | "revert" | "apply" | "init" | "clean" | "gc" | "am" | "bisect"
        | "update-index" | "read-tree" | "update-ref" | "pack-refs" | "notes" => true,
        "stash" => !matches!(rest.first().copied(), Some("list" | "show")),
        "worktree" => !matches!(rest.first().copied(), Some("list")),
        "remote" => matches!(
            rest.first().copied(),
            Some("add" | "remove" | "rm" | "rename" | "set-url" | "prune" | "update")
        ),
        "branch" => {
            !rest.is_empty()
                && !rest.iter().all(|a| {
                    matches!(
                        *a,
                        "-l" | "--list" | "--show-current" | "-a" | "-r" | "-v" | "-vv"
                    ) || a.starts_with("--format")
                })
        }
        "tag" => {
            !rest.is_empty()
                && !rest
                    .iter()
                    .all(|a| matches!(*a, "-l" | "--list" | "-v" | "--verify"))
        }
        "config" => !rest.iter().any(|a| {
            matches!(
                *a,
                "--get" | "--get-all" | "--get-regexp" | "--list" | "-l" | "--show-origin"
            )
        }),
        _ => false,
    }
}

/// Error for a mutating or network git command rejected during update installation.
pub const UPDATE_INSTALLING: &str = "正在安装应用更新，请等待重启完成";

struct GateInner {
    active_ops: usize,
    installing_update: bool,
}

/// Mutual exclusion between mutating/network Git commands and update installation. Both
/// sides check and update under one mutex, so there is no TOCTOU gap: Git ops are refused
/// once `installing_update` is set, and installation is refused while `active_ops > 0`.
pub(crate) struct AdmissionGate {
    inner: Mutex<GateInner>,
}

impl AdmissionGate {
    const fn new() -> Self {
        Self {
            inner: Mutex::new(GateInner {
                active_ops: 0,
                installing_update: false,
            }),
        }
    }

    pub(crate) fn active_ops_count(&self) -> usize {
        self.inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .active_ops
    }

    pub(crate) fn try_enter_git_op(&self) -> Result<ActiveOpGuard<'_>, String> {
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if g.installing_update {
            return Err(UPDATE_INSTALLING.to_string());
        }
        g.active_ops += 1;
        Ok(ActiveOpGuard { gate: self })
    }

    pub(crate) fn try_enter_update_install(&self) -> Result<UpdateInstallGate<'_>, usize> {
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if g.active_ops > 0 {
            return Err(g.active_ops);
        }
        if g.installing_update {
            return Err(0);
        }
        g.installing_update = true;
        Ok(UpdateInstallGate {
            gate: self,
            committed: false,
        })
    }
}

pub(crate) struct ActiveOpGuard<'a> {
    gate: &'a AdmissionGate,
}

impl Drop for ActiveOpGuard<'_> {
    fn drop(&mut self) {
        let mut g = self.gate.inner.lock().unwrap_or_else(|e| e.into_inner());
        g.active_ops -= 1;
    }
}

/// While held, mutating/network Git ops are rejected. Dropping it without `commit()`
/// (install failed) reopens them; after `commit()` they stay closed through process exit.
pub(crate) struct UpdateInstallGate<'a> {
    gate: &'a AdmissionGate,
    committed: bool,
}

impl UpdateInstallGate<'_> {
    pub(crate) fn commit(&mut self) {
        self.committed = true;
    }
}

impl Drop for UpdateInstallGate<'_> {
    fn drop(&mut self) {
        if !self.committed {
            let mut g = self.gate.inner.lock().unwrap_or_else(|e| e.into_inner());
            g.installing_update = false;
        }
    }
}

static GIT_GATE: AdmissionGate = AdmissionGate::new();

/// Number of currently running mutating or network git commands.
pub(crate) fn active_ops_count() -> usize {
    GIT_GATE.active_ops_count()
}

/// Guard held across multi-step commands (e.g. `rename_remote`, `discard_all`) so update
/// installation can't slip in between steps or rollbacks. Nests with `exec_inner`'s guards.
pub(crate) fn try_enter_git_op() -> Result<ActiveOpGuard<'static>, String> {
    GIT_GATE.try_enter_git_op()
}

/// `Err(active_ops)` while mutating/network Git ops run.
pub(crate) fn try_enter_update_install() -> Result<UpdateInstallGate<'static>, usize> {
    GIT_GATE.try_enter_update_install()
}

/// Abort HTTP transfers that stall (< 1 KB/s for 30 s) instead of hanging forever.
const NETWORK_CONFIG: &[&str] = &[
    "-c",
    "http.lowSpeedLimit=1000",
    "-c",
    "http.lowSpeedTime=30",
];

/// Fail instead of waiting forever on a host-key / passphrase prompt nobody can
/// answer, on a host that doesn't answer, or on a connection that silently died.
const DEFAULT_SSH_COMMAND: &str =
    "ssh -o BatchMode=yes -o ConnectTimeout=15 -o ServerAliveInterval=15 -o ServerAliveCountMax=3";

/// Use `DEFAULT_SSH_COMMAND` unless the user configured ssh themselves (env, including
/// the login shell's, or `core.sshCommand`).
fn configure_ssh(cmd: &mut Command, cwd: &Path) {
    if env::effective_var("GIT_SSH_COMMAND").is_some() || env::effective_var("GIT_SSH").is_some() {
        return;
    }
    let mut probe = base_command(cwd);
    probe
        .args(["config", "--get", "core.sshCommand"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    let configured = probe
        .output()
        .map(|o| o.status.success() && !o.stdout.trim_ascii().is_empty())
        .unwrap_or(false);
    if !configured {
        cmd.env("GIT_SSH_COMMAND", DEFAULT_SSH_COMMAND);
    }
}

// Running network commands, so the UI can cancel them.

struct Running {
    token: u64,
    pid: u32,
    cancelled: Arc<AtomicBool>,
}

type Registry = Mutex<HashMap<PathBuf, Vec<Running>>>;

fn registry() -> &'static Registry {
    static R: OnceLock<Registry> = OnceLock::new();
    R.get_or_init(Default::default)
}

/// The directory a network command runs in; a clone also under its target directory
/// (`<parent>/<last arg>`), so it can be cancelled with either.
fn network_keys(cwd: &Path, args: &[&str]) -> Vec<PathBuf> {
    let mut keys = vec![cwd.to_path_buf()];
    if args.first() == Some(&"clone") && args.len() >= 2 {
        if let Some(last) = args.last().filter(|a| !a.starts_with('-')) {
            keys.push(cwd.join(last));
        }
    }
    keys
}

/// Removes the registration when the command finishes (however it finishes).
struct Registration {
    token: u64,
    keys: Vec<PathBuf>,
    cancelled: Arc<AtomicBool>,
}

impl Registration {
    fn new(keys: Vec<PathBuf>, pid: u32) -> Self {
        static NEXT: AtomicU64 = AtomicU64::new(1);
        let token = NEXT.fetch_add(1, Ordering::Relaxed);
        let cancelled = Arc::new(AtomicBool::new(false));
        if let Ok(mut map) = registry().lock() {
            for k in &keys {
                map.entry(k.clone()).or_default().push(Running {
                    token,
                    pid,
                    cancelled: cancelled.clone(),
                });
            }
        }
        Registration {
            token,
            keys,
            cancelled,
        }
    }
}

impl Drop for Registration {
    fn drop(&mut self) {
        if let Ok(mut map) = registry().lock() {
            for k in &self.keys {
                if let Some(v) = map.get_mut(k) {
                    v.retain(|r| r.token != self.token);
                    if v.is_empty() {
                        map.remove(k);
                    }
                }
            }
        }
    }
}

/// Kill a network git and everything it started (ssh, git-remote-https, hooks).
/// Unix: the command runs in its own process group, which we signal as a whole.
#[cfg(unix)]
pub(crate) fn kill_tree(pid: u32, force: bool) {
    let sig = if force { "-KILL" } else { "-TERM" };
    let group = format!("-{pid}");
    for kill in ["/bin/kill", "/usr/bin/kill"] {
        if Path::new(kill).exists() {
            let _ = Command::new(kill)
                .args([sig, "--", &group])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status();
            return;
        }
    }
}

/// Windows: `taskkill /T` kills the whole process tree.
#[cfg(windows)]
pub(crate) fn kill_tree(pid: u32, _force: bool) {
    let mut cmd = Command::new(system32().join("taskkill.exe"));
    cmd.args(["/T", "/F", "/PID", &pid.to_string()])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    hide_window(&mut cmd);
    let _ = cmd.status();
}

#[cfg(windows)]
pub(crate) fn system32() -> PathBuf {
    let root = std::env::var_os("SystemRoot")
        .filter(|r| Path::new(r).is_absolute())
        .unwrap_or_else(|| r"C:\Windows".into());
    Path::new(&root).join("System32")
}

/// Registry key for a path the frontend passes to `cancel_network`.
fn cancel_key(repo: &str) -> Result<PathBuf, String> {
    if let Ok(p) = crate::validate::dir(repo) {
        return Ok(p);
    }
    // A clone target that doesn't exist (yet): canonical parent + name.
    let p = Path::new(repo);
    if repo.contains('\0') || !p.is_absolute() {
        return Err(format!("需要绝对路径：{repo}"));
    }
    match (
        p.parent()
            .and_then(|d| crate::validate::dir(&d.to_string_lossy()).ok()),
        p.file_name(),
    ) {
        (Some(parent), Some(name)) => Ok(parent.join(name)),
        _ => Ok(p.to_path_buf()),
    }
}

/// Kill the running network git commands of `repo` (for a clone: its parent or target
/// directory). Each fails with `CANCELLED`. Returns how many were running.
#[tauri::command(async)]
pub fn cancel_network(repo: String) -> Result<u32, String> {
    let key = cancel_key(&repo)?;
    let targets: Vec<(u64, u32)> = {
        let map = registry().lock().map_err(|e| e.to_string())?;
        map.get(&key)
            .map(|v| {
                v.iter()
                    .map(|r| {
                        r.cancelled.store(true, Ordering::SeqCst);
                        (r.token, r.pid)
                    })
                    .collect()
            })
            .unwrap_or_default()
    };
    for (_, pid) in &targets {
        kill_tree(*pid, false);
    }
    // Escalate if something ignores SIGTERM (taskkill /F is already forceful).
    #[cfg(unix)]
    if !targets.is_empty() {
        let targets = targets.clone();
        std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_secs(3));
            let alive: Vec<u32> = match registry().lock() {
                Ok(map) => targets
                    .iter()
                    .filter(|(t, _)| map.values().flatten().any(|r| r.token == *t))
                    .map(|(_, p)| *p)
                    .collect(),
                Err(_) => return,
            };
            for pid in alive {
                kill_tree(pid, true);
            }
        });
    }
    Ok(targets.len() as u32)
}

/// How pathspec arguments of a command are interpreted.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Pathspec {
    /// git's default (glob / `:(magic)` syntax). Used for commands without user paths
    /// and for those that run hooks, so hooks don't inherit literal mode.
    Default,
    /// Every pathspec is a literal path (`GIT_LITERAL_PATHSPECS=1`): a file called
    /// `app/[id]/page.tsx` or `:!x` only ever matches itself.
    Literal,
}

pub fn exec_with(
    cwd: &Path,
    args: &[&str],
    stdin: Option<&[u8]>,
    spec: Pathspec,
) -> Result<Output, String> {
    exec_env(cwd, args, stdin, spec, &[])
}

/// Like `exec_with`, plus extra environment variables set after all of our defaults
/// (so they override them).
pub fn exec_env(
    cwd: &Path,
    args: &[&str],
    stdin: Option<&[u8]>,
    spec: Pathspec,
    extra_env: &[(&str, &str)],
) -> Result<Output, String> {
    exec_inner(cwd, args, stdin, spec, extra_env, None).map(|(out, _)| out)
}

pub struct Capped {
    pub out: Output,
    /// stdout had more than the limit: only the first `max` bytes were kept and git was
    /// stopped without reading the rest (its exit code is then meaningless).
    pub truncated: bool,
}

/// Like `exec_env`, but reads at most `max` bytes of stdout; if git writes more it is
/// killed, so a huge diff / blob / blame costs at most `max` bytes of memory.
pub fn exec_capped(
    cwd: &Path,
    args: &[&str],
    spec: Pathspec,
    extra_env: &[(&str, &str)],
    max: usize,
) -> Result<Capped, String> {
    exec_inner(cwd, args, None, spec, extra_env, Some(max))
        .map(|(out, truncated)| Capped { out, truncated })
}

pub enum Piped {
    /// Every stage ran to the end; `code` is the first non-zero exit code (or 0).
    Done(Output),
    /// The deadline passed first: every stage was killed.
    TimedOut,
    /// The last stage wrote more than the limit: every stage was killed.
    Truncated,
}

/// Read-only commands chained like a shell pipe (`git a | git b`), stage to stage without
/// buffering here; returns the last stage's stdout (at most `max_stdout` bytes). All
/// stages are killed when `deadline` passes. Bypasses the operation gate, so only for
/// commands that neither write nor use the network.
pub fn pipeline(
    cwd: &Path,
    stages: &[&[&str]],
    stdin: &[u8],
    deadline: std::time::Instant,
    max_stdout: usize,
) -> Result<Piped, String> {
    use std::sync::mpsc;
    if stages.is_empty() || stages.iter().any(|a| is_mutating_or_network(a)) {
        return Err("pipeline: unsupported command".into());
    }
    let _permit = Permit::acquire();
    let mut children: Vec<std::process::Child> = Vec::with_capacity(stages.len());
    let mut err_readers = Vec::with_capacity(stages.len());
    let kill_all = |children: &mut Vec<std::process::Child>| {
        for c in children.iter_mut() {
            let _ = c.kill();
        }
        for c in children.iter_mut() {
            let _ = c.wait();
        }
    };
    let mut prev_out: Option<std::process::ChildStdout> = None;
    for (i, args) in stages.iter().enumerate() {
        let mut cmd = base_command(cwd);
        cmd.args(*args)
            .stdin(match prev_out.take() {
                Some(out) => Stdio::from(out),
                None => Stdio::piped(),
            })
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let mut child = match cmd.spawn() {
            Ok(c) => c,
            Err(e) => {
                kill_all(&mut children);
                return Err(format!(
                    "无法启动 git（请确认已安装 git 并在 PATH 中）：{e}"
                ));
            }
        };
        #[cfg(test)]
        SPAWNED.with(|n| n.set(n.get() + 1));
        if let Some(err) = child.stderr.take() {
            err_readers.push(std::thread::spawn(move || drain_capped(err, MAX_STDERR)));
        }
        if i + 1 < stages.len() {
            prev_out = child.stdout.take();
        }
        children.push(child);
    }
    let writer = children[0].stdin.take().map(|mut pipe| {
        let data = stdin.to_vec();
        std::thread::spawn(move || {
            let _ = pipe.write_all(&data);
        })
    });
    let Some(mut out_pipe) = children.last_mut().and_then(|c| c.stdout.take()) else {
        kill_all(&mut children);
        return Err("failed to open stdout".into());
    };
    // Watchdog: kills the stages once the deadline passes, which also unblocks the read
    // below. `Child::kill` never signals a child that was already reaped, so a recycled pid
    // is never hit. Dropping `done_tx` stops it.
    let children = Arc::new(Mutex::new(children));
    let timed_out = Arc::new(AtomicBool::new(false));
    let (done_tx, done_rx) = mpsc::channel::<()>();
    let watchdog = {
        let (timed_out, children) = (timed_out.clone(), children.clone());
        std::thread::spawn(move || {
            let wait = deadline.saturating_duration_since(std::time::Instant::now());
            if let Err(mpsc::RecvTimeoutError::Timeout) = done_rx.recv_timeout(wait) {
                timed_out.store(true, Ordering::SeqCst);
                let mut list = children.lock().unwrap_or_else(|e| e.into_inner());
                for c in list.iter_mut() {
                    let _ = c.kill();
                }
            }
        })
    };
    let mut stdout = Vec::new();
    let read = (&mut out_pipe)
        .take(max_stdout as u64 + 1)
        .read_to_end(&mut stdout);
    drop(out_pipe);
    let truncated = stdout.len() > max_stdout;
    // Reap without holding the lock while blocked, so the watchdog can still kill a stage
    // that hangs after closing its stdout.
    let mut codes: Vec<Option<i32>> = Vec::new();
    loop {
        let mut list = children.lock().unwrap_or_else(|e| e.into_inner());
        if truncated {
            for c in list.iter_mut() {
                let _ = c.kill();
            }
        }
        codes.clear();
        for c in list.iter_mut() {
            match c.try_wait() {
                Ok(Some(status)) => codes.push(Some(status.code().unwrap_or(-1))),
                Ok(None) => codes.push(None),
                Err(_) => codes.push(Some(-1)),
            }
        }
        drop(list);
        if codes.iter().all(Option::is_some) {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(5));
    }
    drop(done_tx);
    let _ = watchdog.join();
    if let Some(w) = writer {
        let _ = w.join();
    }
    let mut stderr = String::new();
    for r in err_readers {
        let (bytes, _) = r.join().unwrap_or_default();
        stderr.push_str(&String::from_utf8_lossy(&bytes));
    }
    if timed_out.load(Ordering::SeqCst) {
        return Ok(Piped::TimedOut);
    }
    if truncated {
        return Ok(Piped::Truncated);
    }
    read.map_err(|e| e.to_string())?;
    let code = codes.into_iter().flatten().find(|&c| c != 0).unwrap_or(0);
    Ok(Piped::Done(Output {
        stdout,
        stderr,
        code,
    }))
}

/// Most local git processes running at once: every open tab refreshes on file changes and
/// focus, and a burst across many tabs would otherwise fork dozens of competing gits.
/// Network commands (which can take minutes) don't count and never wait.
const MAX_CONCURRENT_GIT: usize = 8;

struct Permits {
    used: Mutex<usize>,
    freed: Condvar,
}

fn permits() -> &'static Permits {
    static P: OnceLock<Permits> = OnceLock::new();
    P.get_or_init(|| Permits {
        used: Mutex::new(0),
        freed: Condvar::new(),
    })
}

struct Permit;

impl Permit {
    fn acquire() -> Permit {
        let p = permits();
        let mut used = p.used.lock().unwrap_or_else(|e| e.into_inner());
        while *used >= MAX_CONCURRENT_GIT {
            used = p.freed.wait(used).unwrap_or_else(|e| e.into_inner());
        }
        *used += 1;
        Permit
    }
}

impl Drop for Permit {
    fn drop(&mut self) {
        let p = permits();
        let mut used = p.used.lock().unwrap_or_else(|e| e.into_inner());
        *used -= 1;
        p.freed.notify_one();
    }
}

#[cfg(test)]
thread_local! {
    /// git processes started by this thread (tests count the processes a command costs).
    pub static SPAWNED: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

/// stderr kept per command; more is read (so git never blocks on a full pipe) and
/// dropped.
const MAX_STDERR: usize = 4 * 1024 * 1024;

/// Read `r` to the end, keeping at most `max` bytes. Returns (kept, more was dropped).
fn drain_capped(mut r: impl Read, max: usize) -> (Vec<u8>, bool) {
    let mut kept = Vec::new();
    let mut buf = [0u8; 16 * 1024];
    let mut dropped = false;
    loop {
        match r.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                let room = max - kept.len();
                kept.extend_from_slice(&buf[..n.min(room)]);
                dropped |= n > room;
            }
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
            Err(_) => break,
        }
    }
    (kept, dropped)
}

fn exec_inner(
    cwd: &Path,
    args: &[&str],
    stdin: Option<&[u8]>,
    spec: Pathspec,
    extra_env: &[(&str, &str)],
    max_stdout: Option<usize>,
) -> Result<(Output, bool), String> {
    exec_inner_with_gate(cwd, args, stdin, spec, extra_env, max_stdout, &GIT_GATE)
}

fn exec_inner_with_gate(
    cwd: &Path,
    args: &[&str],
    stdin: Option<&[u8]>,
    spec: Pathspec,
    extra_env: &[(&str, &str)],
    max_stdout: Option<usize>,
    gate: &AdmissionGate,
) -> Result<(Output, bool), String> {
    exec_inner_full(cwd, args, stdin, spec, extra_env, max_stdout, gate, None)
}

/// Called with each stderr line as git writes it: a progress line ends in `\r` and is
/// rewritten in place, so `\r` ends a line here as well as `\n`.
pub type StderrLines = Box<dyn FnMut(&str) + Send>;

/// Like `drain_capped`, also handing each line to `on_line`.
fn drain_capped_lines(r: impl Read, max: usize, mut on_line: StderrLines) -> (Vec<u8>, bool) {
    struct Tee<R, F> {
        inner: R,
        pending: Vec<u8>,
        on_line: F,
    }
    impl<R: Read, F: FnMut(&str)> Read for Tee<R, F> {
        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
            let n = self.inner.read(buf)?;
            for &b in &buf[..n] {
                if b == b'\r' || b == b'\n' {
                    if !self.pending.is_empty() {
                        (self.on_line)(&String::from_utf8_lossy(&self.pending));
                        self.pending.clear();
                    }
                } else if self.pending.len() < 4096 {
                    self.pending.push(b);
                }
            }
            Ok(n)
        }
    }
    drain_capped(
        Tee {
            inner: r,
            pending: Vec::new(),
            on_line: |l: &str| on_line(l),
        },
        max,
    )
}

#[allow(clippy::too_many_arguments)]
fn exec_inner_full(
    cwd: &Path,
    args: &[&str],
    stdin: Option<&[u8]>,
    spec: Pathspec,
    extra_env: &[(&str, &str)],
    max_stdout: Option<usize>,
    gate: &AdmissionGate,
    on_stderr: Option<StderrLines>,
) -> Result<(Output, bool), String> {
    let _active_op = if is_mutating_or_network(args) {
        Some(gate.try_enter_git_op()?)
    } else {
        None
    };
    let mut cmd = base_command(cwd);
    if spec == Pathspec::Literal {
        cmd.env("GIT_LITERAL_PATHSPECS", "1");
    }
    let network = is_network(args);
    if network {
        configure_ssh(&mut cmd, cwd);
        cmd.args(NETWORK_CONFIG);
        // Own process group, so cancelling also reaches ssh / remote helpers / hooks.
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            cmd.process_group(0);
        }
    }
    for (k, v) in extra_env {
        cmd.env(k, v);
    }
    cmd.args(args)
        .stdin(if stdin.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let _permit = (!network).then(Permit::acquire);
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("无法启动 git（请确认已安装 git 并在 PATH 中）：{e}"))?;
    #[cfg(test)]
    SPAWNED.with(|n| n.set(n.get() + 1));
    let registration = network.then(|| Registration::new(network_keys(cwd, args), child.id()));
    let writer = if let Some(data) = stdin {
        let mut pipe = child.stdin.take().ok_or("failed to open stdin")?;
        let data = data.to_vec();
        Some(std::thread::spawn(move || {
            let _ = pipe.write_all(&data);
        }))
    } else {
        None
    };
    // stderr on its own thread, so neither pipe can fill up and block git while we
    // wait on the other.
    let err_pipe = child.stderr.take().ok_or("failed to open stderr")?;
    let err_reader = std::thread::spawn(move || match on_stderr {
        Some(f) => drain_capped_lines(err_pipe, MAX_STDERR, f),
        None => drain_capped(err_pipe, MAX_STDERR),
    });
    let mut out_pipe = child.stdout.take().ok_or("failed to open stdout")?;
    let mut stdout = Vec::new();
    let read = match max_stdout {
        None => out_pipe.read_to_end(&mut stdout),
        // One byte more than allowed tells "exactly max" from "too much".
        Some(max) => (&mut out_pipe)
            .take(max as u64 + 1)
            .read_to_end(&mut stdout),
    };
    let truncated = max_stdout.is_some_and(|max| stdout.len() > max);
    if truncated {
        stdout.truncate(max_stdout.unwrap_or(0));
        stdout.shrink_to_fit();
        // Closing the pipe alone ends git with SIGPIPE / EPIPE on its next write; kill
        // it too in case it is busy computing before that write.
        drop(out_pipe);
        let _ = child.kill();
    } else {
        drop(out_pipe);
    }
    let status = child.wait().map_err(|e| e.to_string());
    let (mut stderr, err_dropped) = err_reader.join().unwrap_or_default();
    if let Some(w) = writer {
        let _ = w.join();
    }
    let status = status?;
    read.map_err(|e| e.to_string())?;
    if err_dropped {
        stderr.extend_from_slice("\n[stderr truncated]".as_bytes());
    }
    // A command that still completed successfully reports its real result.
    if !status.success() && registration.is_some_and(|r| r.cancelled.load(Ordering::SeqCst)) {
        return Err(CANCELLED.to_string());
    }
    Ok((
        Output {
            stdout,
            stderr: String::from_utf8_lossy(&stderr).into_owned(),
            code: status.code().unwrap_or(-1),
        },
        truncated,
    ))
}

/// `system_info` (see `SystemInfo` in src/api/git.ts).
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemInfo {
    pub os: &'static str,
    pub git_version: Option<String>,
    pub git_path: Option<String>,
    pub windows_build: Option<u32>,
}

/// "git version 2.45.1 (Apple Git-146)" / "git version 2.45.1.windows.1" -> "2.45.1".
fn parse_git_version(out: &str) -> Option<String> {
    let rest = out.trim().strip_prefix("git version ")?;
    let token = rest.split_whitespace().next()?;
    let nums: Vec<&str> = token
        .split('.')
        .take_while(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()))
        .take(3)
        .collect();
    (!nums.is_empty()).then(|| nums.join("."))
}

/// `reg query ... /v CurrentBuildNumber` -> "    CurrentBuildNumber    REG_SZ    22631".
#[cfg_attr(not(any(windows, test)), allow(dead_code))]
fn parse_reg_build(out: &str) -> Option<u32> {
    out.lines()
        .find(|l| l.contains("CurrentBuildNumber"))?
        .split_whitespace()
        .last()?
        .parse()
        .ok()
}

/// `ver` -> "Microsoft Windows [Version 10.0.22631.4317]" -> 22631.
#[cfg_attr(not(any(windows, test)), allow(dead_code))]
fn parse_ver_build(out: &str) -> Option<u32> {
    let s = out.find('[')? + 1;
    let e = s + out[s..].find(']')?;
    let version = out[s..e].split_whitespace().last()?;
    version.split('.').nth(2)?.parse().ok()
}

#[cfg(windows)]
fn windows_build() -> Option<u32> {
    let run = |exe: &str, args: &[&str]| -> Option<String> {
        let mut cmd = Command::new(system32().join(exe));
        cmd.args(args).stdin(Stdio::null()).stderr(Stdio::null());
        hide_window(&mut cmd);
        let o = cmd.output().ok()?;
        Some(String::from_utf8_lossy(&o.stdout).into_owned())
    };
    run(
        "reg.exe",
        &[
            "query",
            r"HKLM\SOFTWARE\Microsoft\Windows NT\CurrentVersion",
            "/v",
            "CurrentBuildNumber",
        ],
    )
    .and_then(|o| parse_reg_build(&o))
    .or_else(|| run("cmd.exe", &["/d", "/c", "ver"]).and_then(|o| parse_ver_build(&o)))
}

#[cfg(not(windows))]
fn windows_build() -> Option<u32> {
    None
}

fn resolve_system_info() -> SystemInfo {
    let os = if cfg!(target_os = "macos") {
        "macos"
    } else if cfg!(windows) {
        "windows"
    } else {
        "linux"
    };
    let git_version = git_path().and_then(|_| {
        let mut cmd = git_command();
        cmd.current_dir(std::env::temp_dir())
            .arg("--version")
            .stdin(Stdio::null())
            .stderr(Stdio::null());
        let o = cmd.output().ok().filter(|o| o.status.success())?;
        parse_git_version(&String::from_utf8_lossy(&o.stdout))
    });
    SystemInfo {
        os,
        git_version,
        git_path: git_path().map(|p| p.to_string_lossy().into_owned()),
        windows_build: windows_build(),
    }
}

/// OS, git version / path and Windows build (cached after the first call).
#[tauri::command(async)]
pub fn system_info() -> SystemInfo {
    static INFO: OnceLock<SystemInfo> = OnceLock::new();
    INFO.get_or_init(resolve_system_info).clone()
}

pub fn exec(cwd: &Path, args: &[&str], stdin: Option<&[u8]>) -> Result<Output, String> {
    exec_with(cwd, args, stdin, Pathspec::Default)
}

/// Like `exec`, but all pathspecs are literal paths.
pub fn exec_literal(cwd: &Path, args: &[&str], stdin: Option<&[u8]>) -> Result<Output, String> {
    exec_with(cwd, args, stdin, Pathspec::Literal)
}

fn ok_or_message(out: Output) -> Result<String, String> {
    if out.code == 0 {
        Ok(out.stdout_str())
    } else {
        Err(out.message())
    }
}

/// Run a command that supports `--pathspec-from-file` with `paths` (literal) fed via
/// stdin, so arbitrarily many paths never hit the Windows ~32k command-line limit.
/// `paths` must be non-empty and already validated.
pub fn run_pathspecs(cwd: &Path, args: &[&str], paths: &[String]) -> Result<String, String> {
    debug_assert!(!paths.is_empty());
    let mut argv: Vec<&str> = args.to_vec();
    argv.extend(["--pathspec-from-file=-", "--pathspec-file-nul"]);
    let mut input = Vec::with_capacity(paths.iter().map(|p| p.len() + 1).sum());
    for p in paths {
        input.extend_from_slice(p.as_bytes());
        input.push(0);
    }
    ok_or_message(exec_literal(cwd, &argv, Some(&input))?)
}

/// Split `paths` into chunks whose combined length stays well below the Windows
/// command-line limit (for commands without `--pathspec-from-file`, e.g. `clean`).
pub fn chunk_paths(paths: &[String]) -> Vec<&[String]> {
    const MAX_BYTES: usize = 16 * 1024;
    let mut chunks = Vec::new();
    let mut start = 0;
    let mut size = 0;
    for (i, p) in paths.iter().enumerate() {
        let len = p.len() + 3; // separator + possible quotes
        if i > start && size + len > MAX_BYTES {
            chunks.push(&paths[start..i]);
            start = i;
            size = 0;
        }
        size += len;
    }
    if start < paths.len() {
        chunks.push(&paths[start..]);
    }
    chunks
}

/// Run git, return stdout on exit code 0, otherwise the error message.
pub fn run(cwd: &Path, args: &[&str]) -> Result<String, String> {
    ok_or_message(exec(cwd, args, None)?)
}

/// `run` with literal pathspecs.
pub fn run_literal(cwd: &Path, args: &[&str]) -> Result<String, String> {
    ok_or_message(exec_literal(cwd, args, None)?)
}

pub fn run_stdin(cwd: &Path, args: &[&str], stdin: &[u8]) -> Result<String, String> {
    ok_or_message(exec(cwd, args, Some(stdin))?)
}

/// Run git and return combined stdout+stderr on success (useful for user-facing output
/// of fetch/push/merge where git reports progress on stderr).
pub fn run_verbose(cwd: &Path, args: &[&str]) -> Result<String, String> {
    let out = exec(cwd, args, None)?;
    if out.code == 0 {
        Ok(out.message())
    } else {
        Err(out.message())
    }
}

/// `run_verbose` that also hands each stderr line to `on_line` while git runs (pass
/// `--progress` for transfer progress). Progress lines rewritten in place with `\r` are
/// collapsed to their last state in the returned text, as a terminal would show them.
pub fn run_verbose_progress(
    cwd: &Path,
    args: &[&str],
    on_line: StderrLines,
) -> Result<String, String> {
    let (out, _) = exec_inner_full(
        cwd,
        args,
        None,
        Pathspec::Default,
        &[],
        None,
        &GIT_GATE,
        Some(on_line),
    )?;
    let out = Output {
        stderr: collapse_cr(&out.stderr),
        ..out
    };
    if out.code == 0 {
        Ok(out.message())
    } else {
        Err(out.message())
    }
}

/// Keep what a terminal would show of text with `\r` rewrites: the last part of each line.
fn collapse_cr(s: &str) -> String {
    s.split('\n')
        .map(|l| l.trim_end_matches('\r').rsplit('\r').next().unwrap_or(""))
        .collect::<Vec<_>>()
        .join("\n")
}

/// `run_verbose` with literal pathspecs.
pub fn run_verbose_literal(cwd: &Path, args: &[&str]) -> Result<String, String> {
    let out = exec_literal(cwd, args, None)?;
    if out.code == 0 {
        Ok(out.message())
    } else {
        Err(out.message())
    }
}

/// Exit code 0 => Some(stdout), anything else => None. For probing queries.
pub fn try_run(cwd: &Path, args: &[&str]) -> Option<String> {
    exec(cwd, args, None)
        .ok()
        .filter(|o| o.code == 0)
        .map(|o| o.stdout_str())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_git_version() {
        let v = |s| parse_git_version(s);
        assert_eq!(
            v("git version 2.45.1 (Apple Git-146)\n").as_deref(),
            Some("2.45.1")
        );
        assert_eq!(v("git version 2.45.1.windows.1").as_deref(), Some("2.45.1"));
        assert_eq!(v("git version 2.46.0.rc0").as_deref(), Some("2.46.0"));
        assert_eq!(v("git version 2.39.3").as_deref(), Some("2.39.3"));
        assert_eq!(v("hello"), None);
        assert_eq!(v("git version abc"), None);
    }

    #[test]
    fn parses_windows_build() {
        let reg = "\r\nHKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\r\n    CurrentBuildNumber    REG_SZ    22631\r\n\r\n";
        assert_eq!(parse_reg_build(reg), Some(22631));
        assert_eq!(parse_reg_build("ERROR"), None);
        assert_eq!(
            parse_ver_build("\r\nMicrosoft Windows [Version 10.0.22631.4317]\r\n"),
            Some(22631)
        );
        assert_eq!(
            parse_ver_build("Microsoft Windows [版本 10.0.19045.3803]"),
            Some(19045)
        );
        assert_eq!(parse_ver_build("nope"), None);
    }

    #[test]
    fn collapses_progress_rewrites() {
        assert_eq!(
            collapse_cr("Cloning into 'x'...\nReceiving objects:  10% (1/10)\rReceiving objects: 100% (10/10), done.\nfatal: boom\n"),
            "Cloning into 'x'...\nReceiving objects: 100% (10/10), done.\nfatal: boom\n"
        );
        assert_eq!(collapse_cr("a\r\nb"), "a\nb");
    }

    #[test]
    fn stderr_lines_split_on_cr_and_lf() {
        let seen = Arc::new(Mutex::new(Vec::<String>::new()));
        let sink = seen.clone();
        let input: &[u8] = b"one\rtwo\r\nthree\npartial";
        let (kept, dropped) = drain_capped_lines(
            input,
            1024,
            Box::new(move |l| sink.lock().unwrap().push(l.to_string())),
        );
        assert_eq!(kept, input);
        assert!(!dropped);
        assert_eq!(*seen.lock().unwrap(), ["one", "two", "three"]);
    }

    #[test]
    fn clone_is_registered_under_parent_and_target() {
        let p = Path::new("/tmp/parent");
        assert_eq!(network_keys(p, &["fetch", "--all"]), vec![p.to_path_buf()]);
        assert_eq!(
            network_keys(p, &["clone", "--", "https://x/y.git", "y"]),
            vec![p.to_path_buf(), p.join("y")]
        );
    }

    /// Inherited repo-redirecting variables are removed, git is an absolute path, PATH
    /// is sanitized and messages are pinned to English.
    #[test]
    fn command_environment_is_sanitized() {
        let cmd = base_command(Path::new("/"));
        assert!(
            Path::new(cmd.get_program()).is_absolute(),
            "{:?}",
            cmd.get_program()
        );
        let envs: HashMap<String, Option<String>> = cmd
            .get_envs()
            .map(|(k, v)| {
                (
                    k.to_string_lossy().into_owned(),
                    v.map(|v| v.to_string_lossy().into_owned()),
                )
            })
            .collect();
        for k in STRIPPED_GIT_ENV {
            assert_eq!(envs.get(*k), Some(&None), "{k} must be removed");
        }
        assert_eq!(envs.get("LC_MESSAGES"), Some(&Some("C".to_string())));
        assert_eq!(envs.get("LC_ALL"), Some(&None));
        let path = envs.get("PATH").cloned().flatten().unwrap();
        assert!(!path
            .split(if cfg!(windows) { ';' } else { ':' })
            .any(|e| e == "." || e.is_empty()));
        let args: Vec<_> = cmd
            .get_args()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        assert!(args.contains(&"i18n.logOutputEncoding=UTF-8".to_string()));
        assert!(args.contains(&"core.fsmonitor=false".to_string()));
        assert!(is_config_env_pair("GIT_CONFIG_KEY_0"));
        assert!(is_config_env_pair("GIT_CONFIG_VALUE_12"));
        assert!(!is_config_env_pair("GIT_CONFIG_GLOBAL"));
    }

    #[test]
    fn system_info_reports_git() {
        let info = system_info();
        assert!(info.git_version.is_some());
        assert!(Path::new(info.git_path.as_deref().unwrap()).is_absolute());
        let json = serde_json::to_value(&info).unwrap();
        assert!(json.get("gitVersion").is_some() && json.get("windowsBuild").is_some());
        #[cfg(target_os = "macos")]
        assert_eq!(info.os, "macos");
    }

    fn temp_repo(name: &str) -> PathBuf {
        let base = std::env::temp_dir().join(format!("gitdiff-git-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).unwrap();
        let repo = crate::validate::dir(&base.to_string_lossy()).unwrap();
        run(&repo, &["init", "-q"]).unwrap();
        repo
    }

    /// stdout is read up to the limit only: git is stopped there (no waiting for, or
    /// buffering of, the rest), the exact limit still counts as complete.
    #[test]
    fn capped_reader_stops_at_the_limit() {
        use std::time::{Duration, Instant};
        let repo = temp_repo("capped");
        // A 64 MB blob: `cat-file` would write all of it.
        let big = vec![b'x'; 64 * 1024 * 1024];
        let sha = run_stdin(&repo, &["hash-object", "-w", "--stdin"], &big).unwrap();
        let sha = sha.trim();
        let t = Instant::now();
        let c = exec_capped(
            &repo,
            &["cat-file", "blob", sha],
            Pathspec::Default,
            &[],
            1000,
        )
        .unwrap();
        assert!(c.truncated);
        assert_eq!(c.out.stdout.len(), 1000);
        assert!(t.elapsed() < Duration::from_secs(10));
        let small = run_stdin(&repo, &["hash-object", "-w", "--stdin"], b"12345").unwrap();
        let small = small.trim();
        let c = exec_capped(
            &repo,
            &["cat-file", "blob", small],
            Pathspec::Default,
            &[],
            5,
        )
        .unwrap();
        assert!(!c.truncated);
        assert_eq!(c.out.stdout, b"12345");
        assert_eq!(c.out.code, 0);
        let c = exec_capped(
            &repo,
            &["cat-file", "blob", small],
            Pathspec::Default,
            &[],
            4,
        )
        .unwrap();
        assert!(c.truncated);
        // Errors still come through.
        let c = exec_capped(
            &repo,
            &["cat-file", "blob", "nope"],
            Pathspec::Default,
            &[],
            4,
        )
        .unwrap();
        assert!(!c.truncated && c.out.code != 0 && !c.out.stderr.is_empty());
        let _ = std::fs::remove_dir_all(&repo);
    }

    /// Lots of stderr and stdout at once never deadlocks (both pipes are drained
    /// concurrently), with and without a stdout limit; stderr is kept up to a cap.
    #[cfg(unix)]
    #[test]
    fn large_stderr_and_stdout_do_not_deadlock() {
        let repo = temp_repo("noisy");
        // 8 MB on each stream, interleaved, from a shell alias git runs.
        let alias = "alias.noisy=!i=0; while [ $i -lt 128 ]; do head -c 65536 /dev/zero | tr '\\\\0' e >&2; head -c 65536 /dev/zero | tr '\\\\0' o; i=$((i+1)); done";
        let args = ["-c", alias, "noisy"];
        let out = exec(&repo, &args, None).unwrap();
        assert_eq!(out.code, 0, "{}", &out.stderr[..out.stderr.len().min(300)]);
        assert_eq!(out.stdout.len(), 8 * 1024 * 1024);
        assert!(out.stderr.len() <= MAX_STDERR + 100);
        assert!(out.stderr.ends_with("[stderr truncated]"));
        let c = exec_capped(&repo, &args, Pathspec::Default, &[], 100_000).unwrap();
        assert!(c.truncated);
        assert_eq!(c.out.stdout.len(), 100_000);
        let _ = std::fs::remove_dir_all(&repo);
    }

    /// Never more than `MAX_CONCURRENT_GIT` local git processes at once.
    #[test]
    fn git_processes_are_limited() {
        use std::sync::atomic::AtomicUsize;
        let repo = temp_repo("permits");
        let peak = Arc::new(AtomicUsize::new(0));
        let handles: Vec<_> = (0..32)
            .map(|_| {
                let (repo, peak) = (repo.clone(), peak.clone());
                std::thread::spawn(move || {
                    for _ in 0..3 {
                        run(&repo, &["rev-parse", "--git-dir"]).unwrap();
                        let used = *permits().used.lock().unwrap();
                        peak.fetch_max(used, Ordering::SeqCst);
                    }
                })
            })
            .collect();
        for h in handles {
            h.join().unwrap();
        }
        assert!(peak.load(Ordering::SeqCst) <= MAX_CONCURRENT_GIT);
        let _ = std::fs::remove_dir_all(&repo);
    }

    /// A fetch against a server that accepts the connection but never answers is
    /// cancelled promptly and reports `CANCELLED`.
    #[test]
    fn cancel_kills_hanging_fetch() {
        use std::net::TcpListener;
        use std::time::{Duration, Instant};

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let _server = std::thread::spawn(move || {
            let mut held = Vec::new();
            for s in listener.incoming().flatten() {
                held.push(s); // never respond
            }
        });
        let base = std::env::temp_dir().join(format!("gitdiff-cancel-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).unwrap();
        let repo = crate::validate::dir(&base.to_string_lossy()).unwrap();
        run(&repo, &["init", "-q"]).unwrap();
        let url = format!("http://127.0.0.1:{port}/repo.git");
        run(&repo, &["remote", "add", "origin", &url]).unwrap();

        let r = repo.clone();
        let started = Instant::now();
        let handle = std::thread::spawn(move || {
            exec_env(
                &r,
                &["fetch", "origin"],
                None,
                Pathspec::Default,
                &[("no_proxy", "*"), ("NO_PROXY", "*")],
            )
        });
        // Wait until the fetch is registered.
        let deadline = Instant::now() + Duration::from_secs(10);
        while registry().lock().unwrap().get(&repo).is_none() {
            assert!(Instant::now() < deadline, "fetch never registered");
            std::thread::sleep(Duration::from_millis(20));
        }
        std::thread::sleep(Duration::from_millis(300));
        let other = std::env::temp_dir();
        assert_eq!(
            cancel_network(other.to_string_lossy().into_owned()).unwrap(),
            0
        );
        assert_eq!(
            cancel_network(repo.to_string_lossy().into_owned()).unwrap(),
            1
        );
        let res = handle.join().unwrap();
        assert_eq!(res.err().as_deref(), Some(CANCELLED));
        assert!(started.elapsed() < Duration::from_secs(10));
        assert!(registry().lock().unwrap().get(&repo).is_none());
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn mutating_or_network_classification() {
        // Read-only commands must not block updates.
        for args in [
            &["status", "--porcelain=v2"][..],
            &["log", "-n", "10"][..],
            &["diff", "--cached"][..],
            &["rev-parse", "--git-dir"][..],
            &["for-each-ref"][..],
            &["blame", "README.md"][..],
            &["stash", "list"][..],
            &["worktree", "list", "--porcelain"][..],
            &["remote"][..],
            &["remote", "get-url", "origin"][..],
            &["config", "--get", "user.name"][..],
            &["branch", "--show-current"][..],
            &["tag", "--list"][..],
            &["--version"][..],
        ] {
            assert!(
                !is_mutating_or_network(args),
                "expected read-only: {args:?}"
            );
        }

        // Network & mutating commands must be tracked.
        for args in [
            &["fetch", "origin"][..],
            &["pull", "--ff-only"][..],
            &["push", "origin", "main"][..],
            &["clone", "https://example.com/a.git", "a"][..],
            &["ls-remote", "origin"][..],
            &["commit", "-m", "msg"][..],
            &["-c", "user.name=Test", "commit", "-m", "msg"][..],
            &["merge", "feature"][..],
            &["rebase", "main"][..],
            &["checkout", "main"][..],
            &["stash", "push"][..],
            &["worktree", "add", "/tmp/wt"][..],
            &["worktree", "remove", "/tmp/wt"][..],
            &["remote", "add", "origin", "https://example.com/a.git"][..],
            &["branch", "-D", "old"][..],
            &["tag", "v1.0.0"][..],
            &["config", "user.email", "a@b.c"][..],
        ] {
            assert!(is_mutating_or_network(args), "expected mutating: {args:?}");
        }
    }

    #[test]
    fn admission_gate_blocks_both_directions_and_recovers_on_rollback() {
        let gate = AdmissionGate::new();
        assert_eq!(gate.active_ops_count(), 0);

        // Direction 1: active Git op blocks update installation until it drops.
        {
            let _g1 = gate.try_enter_git_op().unwrap();
            assert_eq!(gate.active_ops_count(), 1);
            assert_eq!(gate.try_enter_update_install().err(), Some(1));
            {
                let _g2 = gate.try_enter_git_op().unwrap();
                assert_eq!(gate.active_ops_count(), 2);
                assert_eq!(gate.try_enter_update_install().err(), Some(2));
            }
            assert_eq!(gate.active_ops_count(), 1);
        }
        assert_eq!(gate.active_ops_count(), 0);

        // Direction 2: active update installation rejects new mutating/network Git ops.
        {
            let _install = gate.try_enter_update_install().unwrap();
            assert_eq!(
                gate.try_enter_git_op().err().as_deref(),
                Some(UPDATE_INSTALLING)
            );
            assert_eq!(gate.try_enter_update_install().err(), Some(0));
            // Drop without commit() simulates failed install -> reopens Git ops.
        }
        assert!(gate.try_enter_git_op().is_ok());

        // Committed install gate keeps Git ops closed through process exit / relaunch.
        {
            let mut install = gate.try_enter_update_install().unwrap();
            install.commit();
        }
        assert_eq!(
            gate.try_enter_git_op().err().as_deref(),
            Some(UPDATE_INSTALLING)
        );
    }

    #[test]
    fn exec_rejects_write_and_network_git_ops_while_update_is_installing() {
        let repo = temp_repo("install-gate");
        let gate = AdmissionGate::new();

        {
            let _install = gate.try_enter_update_install().unwrap();
            let write_err = exec_inner_with_gate(
                &repo,
                &["commit", "--allow-empty", "-m", "blocked"],
                None,
                Pathspec::Default,
                &[],
                None,
                &gate,
            )
            .err();
            assert_eq!(write_err.as_deref(), Some(UPDATE_INSTALLING));

            let net_err = exec_inner_with_gate(
                &repo,
                &["fetch", "origin"],
                None,
                Pathspec::Default,
                &[],
                None,
                &gate,
            )
            .err();
            assert_eq!(net_err.as_deref(), Some(UPDATE_INSTALLING));

            let ls_remote_err = exec_inner_with_gate(
                &repo,
                &["ls-remote", "origin"],
                None,
                Pathspec::Default,
                &[],
                None,
                &gate,
            )
            .err();
            assert_eq!(ls_remote_err.as_deref(), Some(UPDATE_INSTALLING));

            // Read-only commands are still allowed.
            let (out, _) = exec_inner_with_gate(
                &repo,
                &["rev-parse", "--git-dir"],
                None,
                Pathspec::Default,
                &[],
                None,
                &gate,
            )
            .unwrap();
            assert_eq!(out.code, 0);
        }

        // After uncommitted install rollback, write commands succeed again.
        let (out, _) = exec_inner_with_gate(
            &repo,
            &["config", "user.name", "AfterRollback"],
            None,
            Pathspec::Default,
            &[],
            None,
            &gate,
        )
        .unwrap();
        assert_eq!(out.code, 0);
        let _ = std::fs::remove_dir_all(&repo);
    }

    #[test]
    fn admission_gate_concurrent_interleaving_never_overlaps() {
        use std::sync::atomic::AtomicUsize;
        use std::sync::Barrier;

        let gate = Arc::new(AdmissionGate::new());
        let in_git = Arc::new(AtomicUsize::new(0));
        let in_install = Arc::new(AtomicBool::new(false));
        let barrier = Arc::new(Barrier::new(5));

        let mut handles = Vec::new();
        for _ in 0..4 {
            let (gate, in_git, in_install, barrier) = (
                gate.clone(),
                in_git.clone(),
                in_install.clone(),
                barrier.clone(),
            );
            handles.push(std::thread::spawn(move || {
                barrier.wait();
                for _ in 0..200 {
                    if let Ok(_g) = gate.try_enter_git_op() {
                        assert!(
                            !in_install.load(Ordering::SeqCst),
                            "git op entered while update install was active"
                        );
                        in_git.fetch_add(1, Ordering::SeqCst);
                        std::thread::yield_now();
                        assert!(
                            !in_install.load(Ordering::SeqCst),
                            "update install overlapped with active git op"
                        );
                        in_git.fetch_sub(1, Ordering::SeqCst);
                    }
                    std::thread::yield_now();
                }
            }));
        }

        let (g_inst, in_git_inst, in_install_inst, barrier_inst) = (
            gate.clone(),
            in_git.clone(),
            in_install.clone(),
            barrier.clone(),
        );
        let installer = std::thread::spawn(move || {
            barrier_inst.wait();
            let mut acquired = 0usize;
            for _ in 0..200 {
                if let Ok(_guard) = g_inst.try_enter_update_install() {
                    acquired += 1;
                    assert_eq!(
                        in_git_inst.load(Ordering::SeqCst),
                        0,
                        "update install entered while git op was active"
                    );
                    in_install_inst.store(true, Ordering::SeqCst);
                    std::thread::yield_now();
                    assert_eq!(
                        in_git_inst.load(Ordering::SeqCst),
                        0,
                        "git op entered while update install held gate"
                    );
                    in_install_inst.store(false, Ordering::SeqCst);
                }
                std::thread::yield_now();
            }
            acquired
        });

        for h in handles {
            h.join().unwrap();
        }
        let _ = installer.join().unwrap();
        assert_eq!(gate.active_ops_count(), 0);
        assert!(gate.try_enter_update_install().is_ok());
    }

    /// The outer guard of a multi-step command (`rename_remote`) keeps installation out
    /// between its subcommands, and its rollback isn't rejected.
    #[test]
    fn multi_step_transaction_blocks_install_between_steps_and_rollback() {
        use std::sync::Barrier;

        let repo = temp_repo("multi-step-tx");
        let (out, _) = exec_inner_with_gate(
            &repo,
            &["remote", "add", "origin", "https://example.com/a.git"],
            None,
            Pathspec::Default,
            &[],
            None,
            &AdmissionGate::new(),
        )
        .unwrap();
        assert_eq!(out.code, 0);

        let gate = Arc::new(AdmissionGate::new());
        let after_step1 = Arc::new(Barrier::new(2));
        let after_install_probe = Arc::new(Barrier::new(2));
        let after_tx_done = Arc::new(Barrier::new(2));

        let g_inst = gate.clone();
        let b1 = after_step1.clone();
        let b2 = after_install_probe.clone();
        let b3 = after_tx_done.clone();
        let installer = std::thread::spawn(move || {
            b1.wait();
            // Between step 1 and step 2 / rollback.
            assert_eq!(g_inst.try_enter_update_install().err(), Some(1));
            b2.wait();
            b3.wait();
            assert!(g_inst.try_enter_update_install().is_ok());
        });

        {
            let _tx = gate.try_enter_git_op().unwrap();
            let (s1, _) = exec_inner_with_gate(
                &repo,
                &["remote", "rename", "origin", "origin-gitdiff-renaming"],
                None,
                Pathspec::Default,
                &[],
                None,
                &gate,
            )
            .unwrap();
            assert_eq!(s1.code, 0);

            after_step1.wait();
            after_install_probe.wait();

            let (rollback, _) = exec_inner_with_gate(
                &repo,
                &["remote", "rename", "origin-gitdiff-renaming", "origin"],
                None,
                Pathspec::Default,
                &[],
                None,
                &gate,
            )
            .unwrap();
            assert_eq!(rollback.code, 0);
        }
        after_tx_done.wait();
        installer.join().unwrap();

        let (remotes, _) = exec_inner_with_gate(
            &repo,
            &["remote"],
            None,
            Pathspec::Default,
            &[],
            None,
            &gate,
        )
        .unwrap();
        assert_eq!(remotes.stdout_str().trim(), "origin");
        let _ = std::fs::remove_dir_all(&repo);
    }
}
