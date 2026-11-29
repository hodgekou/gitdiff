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
        args.first().copied(),
        Some("fetch" | "pull" | "push" | "clone" | "ls-remote" | "submodule")
    )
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

/// Use `DEFAULT_SSH_COMMAND` unless the user configured ssh themselves (in the env we
/// pass to git, including what was imported from the login shell, or via
/// `core.sshCommand`).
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

// ---------------------------------------------------------------------------------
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

/// Registry keys of a network command: the directory it runs in (the canonical repo
/// root for repo operations). A clone is registered under both the parent directory
/// it runs in and the target directory (`<parent>/<last arg>`), so it can be cancelled
/// with either.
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
fn system32() -> PathBuf {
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

/// Kill the running network git commands (fetch / pull / push / clone / ls-remote /
/// submodule) of `repo`: the repository root, or for a clone the parent directory or
/// the target directory. Each killed command fails with `CANCELLED`. Returns how many
/// were running.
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

// ---------------------------------------------------------------------------------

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

/// Output of `exec_capped`.
pub struct Capped {
    pub out: Output,
    /// stdout had more than the limit: only the first `max` bytes were kept and git was
    /// stopped without reading the rest (its exit code is then meaningless).
    pub truncated: bool,
}

/// Like `exec_env`, but reads at most `max` bytes of stdout. If git writes more, the
/// pipe is closed and git is killed instead of reading (and buffering) the rest, so a
/// huge diff / blob / blame costs at most `max` bytes of memory.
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

// ---------------------------------------------------------------------------------
// Limiting concurrent git processes.

/// Most local git processes running at once. Every open tab refreshes (status, refs,
/// log, diff) on file changes and focus; without a limit a burst across many tabs forks
/// dozens of gits that all compete for the same disk and CPU. Network commands
/// (fetch / pull / push / clone, which can take minutes) don't count and never wait.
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

/// Held for the lifetime of one git process.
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
    let err_reader = std::thread::spawn(move || drain_capped(err_pipe, MAX_STDERR));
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

// ---------------------------------------------------------------------------------
// System info.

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

// ---------------------------------------------------------------------------------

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
}
