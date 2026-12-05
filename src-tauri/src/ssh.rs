//! SSH connections to GitHub (contract: src/api/ssh.ts): the `Host` entries of
//! `~/.ssh/config` (+ `Include`) that reach github.com, which account each one logs in
//! as, adding a new one, small fixes (key permissions, port 443, Windows ssh-agent) and
//! pointing a repository's remote at one.
//!
//! This module stores nothing about accounts and creates no files of its own; everything is
//! read live (config parsed here, aliases resolved with `ssh -G`, identified with
//! `ssh -T -o BatchMode=yes git@<alias>` → "Hi <login>!" on stderr). Only user-confirmed
//! writes happen: a new key pair (generated in-process with `ssh-key`, so a passphrase
//! never reaches a command line), an appended Host block, a key file's mode, a Host
//! block's HostName / Port (+ known_hosts entry) and a remote URL. Private keys are never
//! opened. Every process gets an argv array, never a shell.

use std::collections::{HashMap, HashSet};
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{mpsc, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::{env, git, validate as v};

type CmdResult<T> = Result<T, String>;

// ---- Types (src/api/ssh.ts) ----

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum HostStatus {
    Ok,
    Denied,
    BadPerms,
    Hostkey,
    UnknownHostKey,
    Timeout,
    Unreachable,
    Error,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Source {
    pub file: String,
    /// 1-based line of the `Host` line
    pub line: usize,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct BadKey {
    pub path: String,
    /// octal, e.g. "644" ("" when SSH did not say, as on Windows)
    pub mode: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SshHost {
    pub alias: String,
    pub hostname: String,
    pub port: u16,
    pub identity_files: Vec<String>,
    pub source: Option<Source>,
    pub status: HostStatus,
    pub login: Option<String>,
    pub message: Option<String>,
    pub bad_key: Option<BadKey>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SshReport {
    pub home: String,
    pub config_file: String,
    pub config_files: Vec<String>,
    pub hosts: Vec<SshHost>,
    pub taken_aliases: Vec<String>,
    pub spare_keys: Vec<String>,
    pub agent: &'static str,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum KeyMode {
    New,
    Existing,
}

/// No `Debug`: it carries the passphrase.
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AddRequest {
    pub alias: String,
    pub mode: KeyMode,
    pub key_path: String,
    #[serde(default)]
    pub passphrase: String,
    pub config_file: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AddResult {
    pub host: SshHost,
    pub public_key: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum RemoteKind {
    Ssh,
    Https,
    Other,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct RepoRemote {
    pub name: String,
    pub url: String,
    pub kind: RemoteKind,
    pub host: Option<String>,
    pub owner: Option<String>,
    pub repo: Option<String>,
}

const GITHUB: &str = "github.com";
const GITHUB_SSH_443: &str = "ssh.github.com";
const CACHE_TTL: Duration = Duration::from_secs(10 * 60);
/// Shared budget for all probes (see `probe_all`).
const PROBE_BUDGET: Duration = Duration::from_secs(8);
/// `ssh -G` is local, but `Match exec` in the user's config could hang.
const RESOLVE_TIMEOUT: Duration = Duration::from_secs(4);
/// At most this many config hosts are resolved with `ssh -G`.
const MAX_CANDIDATES: usize = 64;
/// Like OpenSSH's READCONF_MAX_DEPTH.
const MAX_INCLUDE_DEPTH: usize = 16;
const MAX_CONFIG_BYTES: u64 = 1024 * 1024;
const MAX_PUBKEY_BYTES: u64 = 16 * 1024;
const MAX_KNOWN_HOSTS_BYTES: u64 = 8 * 1024 * 1024;
const MAX_PASSPHRASE: usize = 1024;
// `ssh_add` validation errors are "<CODE>: <text>" (ADD_ERRORS in src/api/ssh.ts), so the
// dialog can show them under the right field.
const ALIAS_TAKEN: &str = "ALIAS_TAKEN";
const ALIAS_INVALID: &str = "ALIAS_INVALID";
const KEY_EXISTS: &str = "KEY_EXISTS";
const KEY_INVALID: &str = "KEY_INVALID";
const CONFIG_INVALID: &str = "CONFIG_INVALID";
/// File names under ~/.ssh that belong to SSH itself and can never be a key.
const RESERVED_NAMES: [&str; 7] = [
    "config",
    "known_hosts",
    "known_hosts.old",
    "authorized_keys",
    "authorized_keys2",
    "environment",
    "rc",
];
/// `ssh_open_github` pages: the frontend passes a name, never a URL.
const GITHUB_PAGES: [(&str, &str); 4] = [
    ("login", "https://github.com/login"),
    ("sshNew", "https://github.com/settings/ssh/new"),
    ("sshKeys", "https://github.com/settings/keys"),
    (
        "fingerprints",
        "https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/githubs-ssh-key-fingerprints",
    ),
];
/// Official GitHub SSH host public keys (published at docs.github.com and api.github.com/meta):
/// ED25519 SHA256:+DiY3wvvV6TuJJhbpZisF/zLDA0zPMSvHdkr4UvCOqU
/// ECDSA   SHA256:p2QAMXNIC1TJYWeIOttrVc98/R1BUFWu3/LiyKgUfQM
const GITHUB_HOST_KEYS: [(&str, &str); 2] = [
    (
        "ssh-ed25519",
        "AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl",
    ),
    (
        "ecdsa-sha2-nistp256",
        "AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTYAAABBBEmKSENjQEezOmxkZMy7opKgwFB9nkt5YRrYMjNuG5N87uRgg6CLrbo5wAdT/y6v0mKV0U2w0WZ2YB/++Tpockg=",
    ),
];

// ---- Validation ----

/// GitHub login / organisation name: alphanumerics and `-`, at most 39, no leading `-`.
pub fn valid_login(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 39
        && !s.starts_with('-')
        && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

/// A host alias we are willing to put into an ssh argv and a `git@<alias>:` URL:
/// `[A-Za-z0-9._-]`, not starting with `-` or `.` (so it can never be an option).
pub fn valid_alias(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 253
        && !s.starts_with(['-', '.'])
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_'))
}

/// `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$` (ALIAS_RE and FILE_RE of the contract).
fn name_re(s: &str) -> bool {
    let b = s.as_bytes();
    !b.is_empty()
        && b.len() <= 64
        && b[0].is_ascii_alphanumeric()
        && b.iter()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'_' | b'-'))
}

/// File name of a private key: FILE_RE, not one of SSH's own files, not a `.pub`.
fn valid_key_file_name(s: &str) -> bool {
    name_re(s) && !RESERVED_NAMES.contains(&s) && !s.ends_with(".pub")
}

fn valid_repo_name(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 100
        && s != "."
        && s != ".."
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_'))
}

fn is_github_host(h: &str) -> bool {
    h.eq_ignore_ascii_case(GITHUB) || h.eq_ignore_ascii_case(GITHUB_SSH_443)
}

/// A new alias: ALIAS_RE, not a GitHub host name, not taken (ignoring case).
fn validate_new_alias(alias: &str, taken: &[String]) -> Result<String, String> {
    if !name_re(alias) {
        return Err(format!("{ALIAS_INVALID}: 非法的 Host 别名：{alias}"));
    }
    if is_github_host(alias) {
        return Err(format!(
            "{ALIAS_TAKEN}: {alias} 是 GitHub 的主机名，不能用作别名"
        ));
    }
    if taken.iter().any(|t| t.eq_ignore_ascii_case(alias)) {
        return Err(format!("{ALIAS_TAKEN}: Host {alias} 已存在于 SSH 配置中"));
    }
    Ok(alias.to_string())
}

/// A key path as the user typed it: absolute or `~/…`, no `..`, a valid key file name.
/// Characters ssh_config would split, quote, expand or comment on are refused, so the
/// path can be written verbatim after `IdentityFile`. Returns the expanded path.
fn validate_key_path(given: &str, home: &Path) -> Result<PathBuf, String> {
    let bad = || format!("{KEY_INVALID}: 非法的密钥路径：{given}");
    if given.is_empty()
        || given.len() > 1024
        || given.chars().any(|c| {
            c.is_control() || c.is_whitespace() || matches!(c, '"' | '\'' | '#' | '%' | '$')
        })
    {
        return Err(bad());
    }
    if given.split(['/', '\\']).any(|seg| seg == "..") {
        return Err(bad());
    }
    let path = if let Some(rest) = given.strip_prefix("~/") {
        home.join(rest)
    } else if Path::new(given).is_absolute() {
        PathBuf::from(given)
    } else {
        return Err(format!(
            "{KEY_INVALID}: 密钥路径需要是绝对路径或以 ~/ 开头：{given}"
        ));
    };
    if path.components().any(|c| matches!(c, Component::ParentDir)) {
        return Err(bad());
    }
    let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
    if !valid_key_file_name(name) {
        return Err(format!("{KEY_INVALID}: 非法的密钥文件名：{name}"));
    }
    Ok(path)
}

// ---- Paths ----

/// Where SSH lives for this user. Inner functions take a `Ctx` instead of reading
/// `$HOME`, so tests run against a throwaway home.
#[derive(Clone, Debug)]
pub(crate) struct Ctx {
    pub home: PathBuf,
    pub ssh_dir: PathBuf,
    /// ~/.ssh/config, whether or not it exists
    pub config: PathBuf,
    /// Passed to ssh as `-F` (tests). None: ssh reads its defaults (~/.ssh/config and the
    /// system-wide config), exactly like a terminal `ssh` / `git`.
    pub config_arg: Option<PathBuf>,
    pub ssh: Option<PathBuf>,
}

impl Ctx {
    fn system() -> Result<Ctx, String> {
        let home = home_dir().ok_or("找不到用户主目录")?;
        let ssh_dir = home.join(".ssh");
        Ok(Ctx {
            config: ssh_dir.join("config"),
            ssh_dir,
            home,
            config_arg: None,
            ssh: openssh_tool("ssh"),
        })
    }
}

/// A context rooted at a throwaway home whose `.ssh/config` ssh reads via `-F`.
#[cfg(test)]
pub(crate) fn test_ctx(home: &Path) -> Ctx {
    let ssh_dir = home.join(".ssh");
    let config = ssh_dir.join("config");
    Ctx {
        home: home.to_path_buf(),
        ssh_dir,
        config_arg: Some(config.clone()),
        config,
        ssh: openssh_tool("ssh"),
    }
}

fn home_dir() -> Option<PathBuf> {
    #[cfg(windows)]
    let h = std::env::var_os("USERPROFILE").map(PathBuf::from);
    #[cfg(not(windows))]
    let h = env::effective_var("HOME").map(PathBuf::from);
    h.filter(|p| p.is_absolute())
}

/// Absolute path of an OpenSSH program (`ssh`, `ssh-keygen`); never resolved relative
/// to a repository. Windows prefers the system OpenSSH.
fn openssh_tool(name: &str) -> Option<PathBuf> {
    #[cfg(windows)]
    {
        if let Some(root) = std::env::var_os("SystemRoot").filter(|r| Path::new(r).is_absolute()) {
            let p = Path::new(&root)
                .join(r"System32\OpenSSH")
                .join(format!("{name}.exe"));
            if env::is_executable(&p) {
                return Some(p);
            }
        }
    }
    env::find_executable(name)
}

fn ps(p: &Path) -> String {
    p.to_string_lossy().into_owned()
}

// ---- ssh config parsing ----

/// Split an ssh_config line into its keyword and arguments (`Keyword arg "quoted arg"`,
/// `Keyword=arg`). None for blank lines and comments.
fn split_config_line(line: &str) -> Option<(String, Vec<String>)> {
    let line = line.trim();
    if line.is_empty() || line.starts_with('#') {
        return None;
    }
    let end = line
        .find(|c: char| c.is_whitespace() || c == '=')
        .unwrap_or(line.len());
    let keyword = line[..end].to_string();
    let mut rest = line[end..].trim_start();
    if let Some(r) = rest.strip_prefix('=') {
        rest = r.trim_start();
    }
    let mut args = Vec::new();
    let mut cur = String::new();
    let mut in_quote = false;
    let mut has = false;
    for c in rest.chars() {
        match c {
            '"' => {
                in_quote = !in_quote;
                has = true;
            }
            c if c.is_whitespace() && !in_quote => {
                if has {
                    args.push(std::mem::take(&mut cur));
                    has = false;
                }
            }
            '#' if !in_quote && !has => break,
            c => {
                cur.push(c);
                has = true;
            }
        }
    }
    if has {
        args.push(cur);
    }
    Some((keyword, args))
}

fn keyword_of(line: &str) -> Option<String> {
    split_config_line(line).map(|(k, _)| k.to_ascii_lowercase())
}

/// `Host` token that names one concrete host: no patterns, no negation.
fn is_concrete(token: &str) -> bool {
    !token.is_empty() && !token.contains(['*', '?']) && !token.starts_with('!')
}

/// `*` / `?` glob match of one path component (hidden names only match a pattern that
/// starts with `.`, like glob(3)).
fn wildcard_match(pattern: &str, name: &str) -> bool {
    if name.starts_with('.') && !pattern.starts_with('.') {
        return false;
    }
    let p: Vec<char> = pattern.chars().collect();
    let n: Vec<char> = name.chars().collect();
    let (mut pi, mut ni) = (0, 0);
    let (mut star, mut mark) = (None, 0);
    while ni < n.len() {
        if pi < p.len() && (p[pi] == '?' || p[pi] == n[ni]) {
            pi += 1;
            ni += 1;
        } else if pi < p.len() && p[pi] == '*' {
            star = Some(pi);
            mark = ni;
            pi += 1;
        } else if let Some(s) = star {
            pi = s + 1;
            mark += 1;
            ni = mark;
        } else {
            return false;
        }
    }
    while pi < p.len() && p[pi] == '*' {
        pi += 1;
    }
    pi == p.len()
}

/// Expand `*` / `?` in any component of `path` (sorted, like glob(3)).
fn glob_paths(path: &Path) -> Vec<PathBuf> {
    let mut cur = vec![PathBuf::new()];
    for comp in path.components() {
        let part = comp.as_os_str().to_string_lossy();
        let wild = matches!(comp, Component::Normal(_)) && part.contains(['*', '?']);
        if !wild {
            for p in &mut cur {
                p.push(comp.as_os_str());
            }
            continue;
        }
        let mut next = Vec::new();
        for dir in &cur {
            let Ok(entries) = std::fs::read_dir(dir) else {
                continue;
            };
            let mut names: Vec<String> = entries
                .filter_map(Result::ok)
                .map(|e| e.file_name().to_string_lossy().into_owned())
                .filter(|n| wildcard_match(&part, n))
                .collect();
            names.sort();
            next.extend(names.into_iter().map(|n| dir.join(n)));
        }
        cur = next;
        if cur.is_empty() {
            break;
        }
    }
    cur
}

/// Files an `Include` argument names: `~/…` is relative to the home directory, other
/// relative paths to `~/.ssh` (user config).
fn include_targets(arg: &str, ssh_dir: &Path, home: &Path) -> Vec<PathBuf> {
    let path = if let Some(rest) = arg.strip_prefix("~/").or(arg.strip_prefix("~\\")) {
        home.join(rest)
    } else if Path::new(arg).is_absolute() {
        PathBuf::from(arg)
    } else {
        ssh_dir.join(arg)
    };
    if arg.contains(['*', '?']) {
        glob_paths(&path)
    } else {
        vec![path]
    }
}

/// A concrete, argv-safe alias and where its (first) `Host` line is.
#[derive(Clone, Debug, PartialEq, Eq)]
struct HostDef {
    alias: String,
    file: PathBuf,
    line: usize,
}

#[derive(Debug, Default)]
struct ParsedConfig {
    /// ~/.ssh/config first (even if missing), then every existing included file
    files: Vec<PathBuf>,
    /// first `Host` line of every concrete alias that `valid_alias` accepts, in order
    hosts: Vec<HostDef>,
    /// every concrete `Host` token, in order, de-duplicated
    taken: Vec<String>,
}

impl ParsedConfig {
    fn host(&self, alias: &str) -> Option<&HostDef> {
        self.hosts.iter().find(|h| h.alias == alias)
    }

    /// Whether a `Host` line names this exact token.
    fn names(&self, alias: &str) -> bool {
        self.taken.iter().any(|t| t == alias)
    }
}

fn parse_config(ctx: &Ctx) -> ParsedConfig {
    let mut out = ParsedConfig {
        files: vec![ctx.config.clone()],
        ..Default::default()
    };
    walk_config(&ctx.config, ctx, 0, &mut HashSet::new(), &mut out);
    out
}

fn walk_config(
    file: &Path,
    ctx: &Ctx,
    depth: usize,
    visited: &mut HashSet<PathBuf>,
    out: &mut ParsedConfig,
) {
    if depth > MAX_INCLUDE_DEPTH {
        return;
    }
    let Ok(canon) = std::fs::canonicalize(file) else {
        return;
    };
    if !canon.is_file() || !visited.insert(canon.clone()) {
        return;
    }
    if !std::fs::metadata(&canon).is_ok_and(|m| m.len() <= MAX_CONFIG_BYTES) {
        return;
    }
    let Ok(text) = std::fs::read_to_string(&canon) else {
        return;
    };
    if depth > 0 && !out.files.iter().any(|f| f == file) {
        out.files.push(file.to_path_buf());
    }
    for (i, line) in text.lines().enumerate() {
        let Some((kw, args)) = split_config_line(line) else {
            continue;
        };
        if kw.eq_ignore_ascii_case("host") {
            for a in args {
                if !is_concrete(&a) {
                    continue;
                }
                if valid_alias(&a) && out.host(&a).is_none() {
                    out.hosts.push(HostDef {
                        alias: a.clone(),
                        file: file.to_path_buf(),
                        line: i + 1,
                    });
                }
                if !out.taken.contains(&a) {
                    out.taken.push(a);
                }
            }
        } else if kw.eq_ignore_ascii_case("include") {
            for a in args {
                for t in include_targets(&a, &ctx.ssh_dir, &ctx.home) {
                    walk_config(&t, ctx, depth + 1, visited, out);
                }
            }
        }
    }
}

// ---- Processes: ssh -G / ssh -T / ssh-keygen ----

fn tool_command(program: &Path) -> Command {
    let mut cmd = Command::new(program);
    // SSH_AUTH_SOCK of a custom agent (1Password, …) when launched from Finder.
    for (k, val) in env::imported_vars() {
        cmd.env(k, val);
    }
    cmd.env("PATH", env::shell_path())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        // Own process group: a timeout also kills ProxyCommand children.
        cmd.process_group(0);
    }
    git::hide_window(&mut cmd);
    cmd
}

fn ssh_command(ctx: &Ctx, ssh: &Path) -> Command {
    let mut cmd = tool_command(ssh);
    if let Some(c) = &ctx.config_arg {
        cmd.arg("-F").arg(c);
    }
    cmd
}

struct Ran {
    stdout: String,
    stderr: String,
    /// None when killed by the timeout
    code: Option<i32>,
    timed_out: bool,
}

fn read_all<R: Read + Send + 'static>(r: Option<R>) -> mpsc::Receiver<Vec<u8>> {
    let (tx, rx) = mpsc::channel();
    if let Some(r) = r {
        std::thread::spawn(move || {
            let mut buf = Vec::new();
            let _ = r.take(1024 * 1024).read_to_end(&mut buf);
            let _ = tx.send(buf);
        });
    }
    rx
}

/// Run `cmd`, killing it (and its process group / tree) when `timeout` expires.
fn run_with_timeout(mut cmd: Command, timeout: Duration) -> Result<Ran, String> {
    let mut child = cmd.spawn().map_err(|e| e.to_string())?;
    let out_rx = read_all(child.stdout.take());
    let err_rx = read_all(child.stderr.take());
    let deadline = Instant::now() + timeout;
    let (code, timed_out) = loop {
        match child.try_wait() {
            Ok(Some(st)) => break (st.code(), false),
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(25)),
            _ => {
                git::kill_tree(child.id(), true);
                let _ = child.kill();
                let _ = child.wait();
                break (None, true);
            }
        }
    };
    // A background process (ControlPersist, ProxyCommand) may keep the pipes open.
    let grace = Duration::from_millis(500);
    let text = |rx: mpsc::Receiver<Vec<u8>>| {
        String::from_utf8_lossy(&rx.recv_timeout(grace).unwrap_or_default()).into_owned()
    };
    Ok(Ran {
        stdout: text(out_rx),
        stderr: text(err_rx),
        code,
        timed_out,
    })
}

/// What `ssh -G <alias>` says about a host.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
struct Resolved {
    hostname: String,
    port: u16,
    /// effective IdentityFile paths, expanded (existing or not)
    identity_files: Vec<String>,
    /// UserKnownHostsFile entries, expanded
    known_hosts: Vec<String>,
}

impl Resolved {
    fn existing_identity_files(&self) -> Vec<String> {
        self.identity_files
            .iter()
            .filter(|f| Path::new(f).is_absolute() && Path::new(f).is_file())
            .cloned()
            .collect()
    }
}

/// Expand `~` and the `%` tokens ssh allows in IdentityFile (what `ssh -G` prints is
/// not expanded). Unknown tokens are kept as they are.
fn expand_path(p: &str, home: &Path, tokens: &[(char, &str)]) -> String {
    let home_s = ps(home);
    let mut s = if p == "~" {
        home_s.clone()
    } else if let Some(rest) = p.strip_prefix("~/").or(p.strip_prefix("~\\")) {
        ps(&home.join(rest))
    } else {
        p.to_string()
    };
    if s.contains('%') {
        let mut out = String::with_capacity(s.len());
        let mut chars = s.chars();
        while let Some(c) = chars.next() {
            if c != '%' {
                out.push(c);
                continue;
            }
            match chars.next() {
                Some('%') => out.push('%'),
                Some('d') => out.push_str(&home_s),
                Some(t) => match tokens.iter().find(|(k, _)| *k == t) {
                    Some((_, val)) => out.push_str(val),
                    None => {
                        out.push('%');
                        out.push(t);
                    }
                },
                None => out.push('%'),
            }
        }
        s = out;
    }
    s
}

fn local_user() -> String {
    env::effective_var("USER")
        .or_else(|| std::env::var("USERNAME").ok())
        .unwrap_or_default()
}

/// `ssh -G` output: one `keyword value` per line, keywords lower-case.
fn parse_ssh_g(out: &str, alias: &str, home: &Path) -> Resolved {
    let mut r = Resolved {
        port: 22,
        ..Default::default()
    };
    let mut user = String::new();
    let mut ids: Vec<String> = Vec::new();
    for line in out.lines() {
        let Some((k, val)) = line.trim().split_once(' ') else {
            continue;
        };
        let val = val.trim();
        match k.to_ascii_lowercase().as_str() {
            "hostname" => r.hostname = val.to_string(),
            "port" => r.port = val.parse().unwrap_or(22),
            "user" => user = val.to_string(),
            "identityfile" if !val.is_empty() => ids.push(val.to_string()),
            "userknownhostsfile" => {
                r.known_hosts = val
                    .split_whitespace()
                    .map(|f| expand_path(f, home, &[]))
                    .collect()
            }
            _ => {}
        }
    }
    let port = r.port.to_string();
    let luser = local_user();
    let tokens = [
        ('h', r.hostname.as_str()),
        ('n', alias),
        ('p', port.as_str()),
        ('r', user.as_str()),
        ('u', luser.as_str()),
    ];
    for f in ids {
        let p = expand_path(&f, home, &tokens);
        if !r.identity_files.contains(&p) {
            r.identity_files.push(p);
        }
    }
    r
}

fn resolve_alias(ctx: &Ctx, ssh: &Path, alias: &str) -> Option<Resolved> {
    let mut cmd = ssh_command(ctx, ssh);
    cmd.args(["-G", alias]);
    let ran = run_with_timeout(cmd, RESOLVE_TIMEOUT).ok()?;
    if ran.timed_out {
        return None;
    }
    let r = parse_ssh_g(&ran.stdout, alias, &ctx.home);
    (!r.hostname.is_empty()).then_some(r)
}

/// Result of `ssh -T git@<alias>`.
#[derive(Clone, Debug, PartialEq, Eq)]
struct Probe {
    status: HostStatus,
    login: Option<String>,
    message: Option<String>,
    bad_key: Option<BadKey>,
}

fn last_line(s: &str) -> String {
    let l = s
        .lines()
        .map(str::trim)
        .rfind(|l| !l.is_empty())
        .unwrap_or("");
    if l.chars().count() > 200 {
        format!("{}…", l.chars().take(200).collect::<String>())
    } else {
        l.to_string()
    }
}

/// `Permissions 0644 for '<path>' are too open.` (Unix) / `Permissions for '<path>' are
/// too open.` (Windows), else `Load key "<path>": bad permissions`.
fn parse_bad_key(stderr: &str) -> Option<BadKey> {
    for line in stderr.lines().map(str::trim) {
        let Some(rest) = line.strip_prefix("Permissions ") else {
            continue;
        };
        let Some((head, tail)) = rest.split_once("for '") else {
            continue;
        };
        let Some(path) = tail
            .strip_suffix("' are too open.")
            .or(tail.strip_suffix("' are too open"))
        else {
            continue;
        };
        let mut mode = head.trim();
        if !mode.bytes().all(|b| (b'0'..=b'7').contains(&b)) {
            continue;
        }
        while mode.len() > 3 && mode.starts_with('0') {
            mode = &mode[1..];
        }
        return Some(BadKey {
            path: path.to_string(),
            mode: mode.to_string(),
        });
    }
    stderr.lines().map(str::trim).find_map(|line| {
        let (path, rest) = line.strip_prefix("Load key \"")?.split_once("\": ")?;
        rest.contains("bad permissions").then(|| BadKey {
            path: path.to_string(),
            mode: String::new(),
        })
    })
}

/// Classify the result of `ssh -T git@<alias>`. `message` is the last stderr line (the
/// UI words each status itself).
fn classify_probe(stderr: &str, timed_out: bool) -> Probe {
    if let Some(i) = stderr.find("Hi ") {
        let rest = &stderr[i + 3..];
        if let Some(end) = rest.find('!') {
            let login = &rest[..end];
            if valid_login(login) && rest[end..].contains("successfully authenticated") {
                return Probe {
                    status: HostStatus::Ok,
                    login: Some(login.to_string()),
                    message: None,
                    bad_key: None,
                };
            }
        }
    }
    let has = |s: &str| stderr.contains(s);
    let line = last_line(stderr);
    let message = (!line.is_empty()).then_some(line);
    let with = |status: HostStatus| Probe {
        status,
        login: None,
        message: message.clone(),
        bad_key: None,
    };
    if has("UNPROTECTED PRIVATE KEY FILE") || has("are too open") || has("bad permissions") {
        return Probe {
            bad_key: parse_bad_key(stderr),
            ..with(HostStatus::BadPerms)
        };
    }
    if has("REMOTE HOST IDENTIFICATION HAS CHANGED") {
        return with(HostStatus::Hostkey);
    }
    if has("host key is known for") {
        return with(HostStatus::UnknownHostKey);
    }
    if has("Host key verification failed") {
        return with(HostStatus::Hostkey);
    }
    if has("Permission denied") {
        return with(HostStatus::Denied);
    }
    if timed_out || has("timed out") || has("Connection refused") {
        return with(HostStatus::Timeout);
    }
    if has("Could not resolve")
        || has("Name or service not known")
        || has("nodename nor servname")
        || has("Network is unreachable")
        || has("No route to host")
        || has("Connection closed")
        || has("Connection reset")
        || has("kex_exchange_identification")
    {
        return with(HostStatus::Unreachable);
    }
    with(HostStatus::Error)
}

fn probe(ctx: &Ctx, ssh: &Path, alias: &str, budget: Duration) -> Probe {
    let mut cmd = ssh_command(ctx, ssh);
    let target = format!("git@{alias}");
    cmd.args([
        "-T",
        "-o",
        "BatchMode=yes",
        "-o",
        "ConnectTimeout=5",
        "-o",
        "StrictHostKeyChecking=yes",
        // Leave known_hosts alone.
        "-o",
        "UpdateHostKeys=no",
        // A fresh connection: tests the key, never leaves a master behind.
        "-o",
        "ControlPath=none",
        &target,
    ]);
    let p = match run_with_timeout(cmd, budget) {
        Ok(ran) => classify_probe(&ran.stderr, ran.timed_out),
        Err(e) => Probe {
            status: HostStatus::Error,
            login: None,
            message: Some(format!("无法启动 ssh：{e}")),
            bad_key: None,
        },
    };
    fill_key_mode(p)
}

/// SSH named the refused key but not its mode (`Load key …: bad permissions`): stat it.
#[cfg(unix)]
fn fill_key_mode(mut p: Probe) -> Probe {
    use std::os::unix::fs::PermissionsExt;
    if let Some(k) = p.bad_key.as_mut().filter(|k| k.mode.is_empty()) {
        if let Ok(m) = std::fs::metadata(&k.path) {
            k.mode = format!("{:o}", m.permissions().mode() & 0o777);
        }
    }
    p
}

#[cfg(not(unix))]
fn fill_key_mode(p: Probe) -> Probe {
    p
}

fn make_host(alias: &str, source: Option<Source>, r: &Resolved, p: Probe) -> SshHost {
    SshHost {
        alias: alias.to_string(),
        hostname: r.hostname.clone(),
        port: r.port,
        identity_files: r.existing_identity_files(),
        source,
        status: p.status,
        login: p.login,
        message: p.message,
        bad_key: p.bad_key,
    }
}

fn source_of(def: &HostDef) -> Source {
    Source {
        file: ps(&def.file),
        line: def.line,
    }
}

/// The GitHub hosts of a parsed config: every concrete alias whose effective HostName is
/// github.com / ssh.github.com, plus the implicit `github.com` unless a Host line names
/// it; resolved in parallel, in config order.
fn github_hosts(
    ctx: &Ctx,
    ssh: &Path,
    parsed: &ParsedConfig,
) -> Vec<(String, Option<Source>, Resolved)> {
    let mut cands: Vec<(String, Option<Source>)> = parsed
        .hosts
        .iter()
        .take(MAX_CANDIDATES)
        .map(|h| (h.alias.clone(), Some(source_of(h))))
        .collect();
    if !parsed.taken.iter().any(|t| t.eq_ignore_ascii_case(GITHUB)) {
        cands.push((GITHUB.to_string(), None));
    }
    std::thread::scope(|s| {
        let handles: Vec<_> = cands
            .into_iter()
            .map(|(alias, src)| {
                s.spawn(move || resolve_alias(ctx, ssh, &alias).map(|r| (alias, src, r)))
            })
            .collect();
        handles
            .into_iter()
            .filter_map(|h| h.join().ok().flatten())
            .filter(|(_, _, r)| is_github_host(&r.hostname))
            .collect()
    })
}

/// Probe hosts in parallel within one shared budget.
fn probe_all(
    ctx: &Ctx,
    ssh: &Path,
    hosts: Vec<(String, Option<Source>, Resolved)>,
) -> Vec<SshHost> {
    let started = Instant::now();
    std::thread::scope(|s| {
        let handles: Vec<_> = hosts
            .into_iter()
            .map(|(alias, src, r)| {
                s.spawn(move || {
                    let budget = PROBE_BUDGET.saturating_sub(started.elapsed());
                    let p = probe(ctx, ssh, &alias, budget.max(Duration::from_millis(100)));
                    make_host(&alias, src, &r, p)
                })
            })
            .collect();
        handles.into_iter().filter_map(|h| h.join().ok()).collect()
    })
}

/// One GitHub host from a fresh parse (not the cache): a concrete `Host` alias, or the
/// implicit `github.com`, whose effective HostName is a GitHub host.
fn find_host(ctx: &Ctx, alias: &str) -> Result<(Option<Source>, Resolved), String> {
    if !valid_alias(alias) {
        return Err(format!("非法的 Host 别名：{alias}"));
    }
    let parsed = parse_config(ctx);
    let source = match parsed.host(alias) {
        Some(def) => Some(source_of(def)),
        None if alias == GITHUB && !parsed.names(GITHUB) => None,
        None => return Err(format!("SSH 配置中没有 Host {alias}")),
    };
    let ssh = ctx.ssh.as_deref().ok_or("未找到 ssh 可执行文件")?;
    let r = resolve_alias(ctx, ssh, alias)
        .ok_or_else(|| format!("无法解析 Host {alias}（ssh -G 失败）"))?;
    if !is_github_host(&r.hostname) {
        return Err(format!(
            "Host {alias} 不指向 GitHub（HostName {}）",
            r.hostname
        ));
    }
    Ok((source, r))
}

/// Resolve + probe one host (fresh parse).
fn check_host(ctx: &Ctx, alias: &str) -> Result<SshHost, String> {
    let (source, r) = find_host(ctx, alias)?;
    let ssh = ctx.ssh.as_deref().ok_or("未找到 ssh 可执行文件")?;
    let p = probe(ctx, ssh, alias, PROBE_BUDGET);
    Ok(make_host(alias, source, &r, p))
}

/// Private keys directly in `ssh_dir` (recognised by a `.pub` sibling; only stat'ed,
/// never opened) that are not in `used` (identity files of "ok" hosts).
fn spare_keys(ssh_dir: &Path, used: &[String]) -> Vec<String> {
    let canon = |p: &Path| std::fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
    let used: HashSet<PathBuf> = used.iter().map(|u| canon(Path::new(u))).collect();
    let Ok(entries) = std::fs::read_dir(ssh_dir) else {
        return Vec::new();
    };
    let mut out: Vec<String> = entries
        .filter_map(Result::ok)
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().into_owned();
            let stem = name.strip_suffix(".pub")?;
            if !valid_key_file_name(stem) {
                return None;
            }
            let private = ssh_dir.join(stem);
            (private.is_file() && !used.contains(&canon(&private))).then(|| ps(&private))
        })
        .collect();
    out.sort();
    out
}

fn ok_identity_files(hosts: &[SshHost]) -> Vec<String> {
    hosts
        .iter()
        .filter(|h| h.status == HostStatus::Ok)
        .flat_map(|h| h.identity_files.iter().cloned())
        .collect()
}

/// Windows: `sc query` output → "running" / "stopped".
#[cfg(any(windows, test))]
fn parse_sc_state(out: &str) -> Option<&'static str> {
    let line = out.lines().find(|l| l.trim_start().starts_with("STATE"))?;
    Some(
        if line.contains("RUNNING") || line.contains("START_PENDING") {
            "running"
        } else {
            "stopped"
        },
    )
}

/// State of the OpenSSH Authentication Agent service; "n/a" when it isn't installed and
/// on other platforms.
#[cfg(windows)]
fn agent_state() -> &'static str {
    let mut cmd = Command::new(git::system32().join("sc.exe"));
    cmd.args(["query", "ssh-agent"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    git::hide_window(&mut cmd);
    match run_with_timeout(cmd, Duration::from_secs(5)) {
        Ok(r) if !r.timed_out => parse_sc_state(&r.stdout).unwrap_or("n/a"),
        _ => "n/a",
    }
}

#[cfg(not(windows))]
fn agent_state() -> &'static str {
    "n/a"
}

/// Full detection: fresh parse → `ssh -G` → parallel probes.
fn detect(ctx: &Ctx) -> SshReport {
    let parsed = parse_config(ctx);
    let hosts = match ctx.ssh.as_deref() {
        Some(ssh) => {
            let gh = github_hosts(ctx, ssh, &parsed);
            probe_all(ctx, ssh, gh)
        }
        None => vec![SshHost {
            alias: GITHUB.into(),
            hostname: GITHUB.into(),
            port: 22,
            identity_files: Vec::new(),
            source: None,
            status: HostStatus::Error,
            login: None,
            message: Some("未找到 ssh 可执行文件".into()),
            bad_key: None,
        }],
    };
    SshReport {
        home: ps(&ctx.home),
        config_file: ps(&ctx.config),
        config_files: parsed.files.iter().map(|f| ps(f)).collect(),
        spare_keys: spare_keys(&ctx.ssh_dir, &ok_identity_files(&hosts)),
        taken_aliases: parsed.taken,
        hosts,
        agent: agent_state(),
    }
}

// ---- Cache ----

static CACHE: Mutex<Option<(Instant, SshReport)>> = Mutex::new(None);
/// Serializes detections so concurrent callers share one run.
static DETECTING: Mutex<()> = Mutex::new(());
/// Serializes writes to SSH files (config, keys, known_hosts).
static WRITING: Mutex<()> = Mutex::new(());

fn cached(max_age: Option<Duration>) -> Option<SshReport> {
    let c = CACHE.lock().ok()?;
    let (at, r) = c.as_ref()?;
    match max_age {
        Some(age) if at.elapsed() > age => None,
        _ => Some(r.clone()),
    }
}

fn report(refresh: bool) -> Result<SshReport, String> {
    if !refresh {
        if let Some(r) = cached(Some(CACHE_TTL)) {
            return Ok(r);
        }
    }
    let ctx = Ctx::system()?;
    let started = Instant::now();
    let _guard = DETECTING.lock().unwrap_or_else(|e| e.into_inner());
    // Someone else finished a detection while we waited.
    if let Ok(c) = CACHE.lock() {
        if let Some((at, r)) = c.as_ref() {
            if *at >= started {
                return Ok(r.clone());
            }
        }
    }
    let r = detect(&ctx);
    if let Ok(mut c) = CACHE.lock() {
        *c = Some((Instant::now(), r.clone()));
    }
    Ok(r)
}

/// Put a freshly probed host into the cached report (if any) and recompute what
/// depends on it.
fn cache_host(ctx: &Ctx, host: &SshHost, new_alias: bool) {
    let Ok(mut c) = CACHE.lock() else {
        return;
    };
    let Some((_, r)) = c.as_mut() else {
        return;
    };
    match r.hosts.iter_mut().find(|h| h.alias == host.alias) {
        Some(h) => *h = host.clone(),
        None => r.hosts.push(host.clone()),
    }
    if new_alias && !r.taken_aliases.contains(&host.alias) {
        r.taken_aliases.push(host.alias.clone());
    }
    r.spare_keys = spare_keys(&ctx.ssh_dir, &ok_identity_files(&r.hosts));
}

/// `spare_keys` from a fresh parse and resolution. Statuses come from the cached report
/// where it has the host; hosts it doesn't know are probed now.
fn fresh_spare_keys(ctx: &Ctx, parsed: &ParsedConfig) -> Vec<String> {
    let Some(ssh) = ctx.ssh.as_deref() else {
        return spare_keys(&ctx.ssh_dir, &[]);
    };
    let known: HashMap<String, HostStatus> = cached(None)
        .map(|r| r.hosts.into_iter().map(|h| (h.alias, h.status)).collect())
        .unwrap_or_default();
    let (mut have, mut unknown) = (Vec::new(), Vec::new());
    for (alias, src, r) in github_hosts(ctx, ssh, parsed) {
        match known.get(&alias) {
            Some(st) => have.push(make_host(
                &alias,
                src,
                &r,
                Probe {
                    status: *st,
                    login: None,
                    message: None,
                    bad_key: None,
                },
            )),
            None => unknown.push((alias, src, r)),
        }
    }
    have.extend(probe_all(ctx, ssh, unknown));
    spare_keys(&ctx.ssh_dir, &ok_identity_files(&have))
}

// ---- Writing files ----

/// Create `dir` and missing parents (0700 on Unix: ~/.ssh must not be group-writable).
fn create_dirs(dir: &Path) -> Result<(), String> {
    if dir.is_dir() {
        return Ok(());
    }
    let mut b = std::fs::DirBuilder::new();
    b.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        b.mode(0o700);
    }
    b.create(dir)
        .map_err(|e| format!("无法创建目录 {}：{e}", dir.display()))
}

#[cfg(unix)]
fn set_mode(path: &Path, mode: u32) -> std::io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode))
}

/// Write a file that must not exist yet (never overwrites), with `mode` on Unix.
fn write_new(path: &Path, bytes: &[u8], mode: u32) -> Result<(), String> {
    let mut o = std::fs::OpenOptions::new();
    o.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        o.mode(mode);
    }
    #[cfg(not(unix))]
    let _ = mode;
    let mut f = o
        .open(path)
        .map_err(|e| format!("无法创建 {}：{e}", path.display()))?;
    // Windows ignores the mode: give a private file an owner-only ACL before any byte is
    // written (inherited ACLs could expose the key; OpenSSH refuses such keys anyway).
    #[cfg(windows)]
    if mode & 0o077 == 0 {
        if let Err(e) = restrict_to_owner(path) {
            drop(f);
            let _ = std::fs::remove_file(path);
            return Err(format!("无法限制 {} 的访问权限：{e}", path.display()));
        }
    }
    let res = (|| {
        f.write_all(bytes)?;
        f.sync_all()?;
        // Exact mode whatever the umask.
        #[cfg(unix)]
        set_mode(path, mode)?;
        Ok::<(), std::io::Error>(())
    })();
    res.map_err(|e| {
        let _ = std::fs::remove_file(path);
        format!("无法写入 {}：{e}", path.display())
    })
}

/// The current user's SID (`whoami /user`), e.g. "S-1-5-21-…".
#[cfg(windows)]
fn current_user_sid() -> Result<String, String> {
    let mut cmd = Command::new(git::system32().join("whoami.exe"));
    cmd.args(["/user", "/fo", "csv", "/nh"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    git::hide_window(&mut cmd);
    let r = run_with_timeout(cmd, Duration::from_secs(10))?;
    if r.code != Some(0) {
        return Err(r.stderr.trim().to_string());
    }
    // "DOMAIN\user","S-1-5-21-…"
    let sid = r
        .stdout
        .trim()
        .rsplit(',')
        .next()
        .unwrap_or("")
        .trim_matches('"')
        .to_string();
    let ok = sid.starts_with("S-1-")
        && sid.len() <= 184
        && sid[4..].chars().all(|c| c.is_ascii_digit() || c == '-');
    if ok {
        Ok(sid)
    } else {
        Err("无法确定当前用户".to_string())
    }
}

/// Owner-only access: inheritance removed, full control for the current user only.
#[cfg(windows)]
fn restrict_to_owner(path: &Path) -> Result<(), String> {
    let sid = current_user_sid()?;
    let mut cmd = Command::new(git::system32().join("icacls.exe"));
    cmd.arg(path)
        .args(["/inheritance:r", "/grant:r"])
        .arg(format!("*{sid}:F"))
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    git::hide_window(&mut cmd);
    let r = run_with_timeout(cmd, Duration::from_secs(10))?;
    if r.code == Some(0) {
        Ok(())
    } else {
        Err(format!("{}{}", r.stdout.trim(), r.stderr.trim()))
    }
}

/// The real file behind `path` (a dotfiles symlink is followed, not replaced).
fn real_target(path: &Path) -> PathBuf {
    if std::fs::symlink_metadata(path).is_ok() {
        if let Ok(c) = std::fs::canonicalize(path) {
            return v::simplify(c);
        }
    }
    path.to_path_buf()
}

/// Replace `path` atomically: temp file in the same directory + rename. An existing
/// file keeps its mode; a new one gets `new_mode` (Unix).
fn write_atomic(path: &Path, contents: &str, new_mode: u32) -> Result<(), String> {
    let target = real_target(path);
    let dir = target
        .parent()
        .ok_or_else(|| format!("无效的路径：{}", target.display()))?;
    create_dirs(dir)?;
    let perms = std::fs::metadata(&target).ok().map(|m| m.permissions());
    let name = target
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.subsec_nanos())
        .unwrap_or(0);
    let tmp = dir.join(format!(
        ".{name}.gitdiff-{}-{nanos}.tmp",
        std::process::id()
    ));
    write_new(&tmp, contents.as_bytes(), 0o600)?;
    let finish = (|| {
        match perms {
            Some(p) => std::fs::set_permissions(&tmp, p)?,
            #[cfg(unix)]
            None => set_mode(&tmp, new_mode)?,
            #[cfg(not(unix))]
            None => {
                let _ = new_mode;
            }
        }
        std::fs::rename(&tmp, &target)
    })();
    finish.map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("无法写入 {}：{e}", target.display())
    })
}

fn read_text(path: &Path, max: u64) -> Result<String, String> {
    let meta = std::fs::metadata(path).map_err(|e| format!("{}：{e}", path.display()))?;
    if meta.len() > max {
        return Err(format!("{} 太大", path.display()));
    }
    std::fs::read_to_string(path).map_err(|e| format!("{}：{e}", path.display()))
}

/// The Host block `add` appends (exactly the text of the contract).
fn host_block(alias: &str, key_path: &str) -> String {
    format!(
        "Host {alias}\n  HostName github.com\n  User git\n  IdentityFile {key_path}\n  IdentitiesOnly yes\n"
    )
}

/// Whether the text's last line is empty (it ends with a line break after an empty line,
/// or is a lone line break).
fn ends_with_blank_line(s: &str) -> bool {
    let Some(t) = s.strip_suffix('\n') else {
        return false;
    };
    let t = t.strip_suffix('\r').unwrap_or(t);
    t.is_empty() || t.ends_with('\n')
}

/// `existing` + `block`, separated by one empty line unless the file is empty or
/// already ends with one.
fn append_block_text(existing: &str, block: &str) -> String {
    let mut s = existing.to_string();
    if !s.is_empty() && !ends_with_blank_line(&s) {
        if !s.ends_with('\n') {
            s.push('\n');
        }
        if !ends_with_blank_line(&s) {
            s.push('\n');
        }
    }
    s.push_str(block);
    s
}

/// Append `block` to config file `path` (created 0600 if missing, in a 0700 directory).
fn append_host_block(path: &Path, block: &str) -> Result<(), String> {
    let target = real_target(path);
    let existing = if target.exists() {
        read_text(&target, MAX_CONFIG_BYTES)?
    } else {
        String::new()
    };
    write_atomic(&target, &append_block_text(&existing, block), 0o600)
}

/// Set `HostName ssh.github.com` and `Port 443` in the block whose `Host` line is
/// `host_line` (1-based, must name only `alias`; the block ends at the next `Host` /
/// `Match`). Existing lines (any case) are replaced in place; missing ones go right after
/// the Host line with the block's indentation (two spaces in an empty block).
fn set_port_443(text: &str, host_line: usize, alias: &str) -> Result<String, String> {
    let mut lines: Vec<String> = text.split_inclusive('\n').map(String::from).collect();
    let idx = host_line.wrapping_sub(1);
    let changed = || format!("SSH 配置已变化：第 {host_line} 行不再是 Host {alias}");
    let host = lines.get(idx).ok_or_else(changed)?;
    match split_config_line(host) {
        Some((k, args)) if k.eq_ignore_ascii_case("host") && args.iter().any(|a| a == alias) => {
            // the block's settings apply to every pattern on the line: changing them would
            // redirect the other aliases (or a wildcard's hosts) too
            if args.len() != 1 {
                return Err(format!(
                    "第 {host_line} 行的 Host 同时匹配 {}，改端口会影响其他连接。请先把 {alias} 拆成单独的 Host 块。未做任何改动。",
                    args.join(" ")
                ));
            }
        }
        _ => return Err(changed()),
    }
    let nl = if host.ends_with("\r\n") { "\r\n" } else { "\n" };
    let end = (idx + 1..lines.len())
        .find(|&i| matches!(keyword_of(&lines[i]).as_deref(), Some("host" | "match")))
        .unwrap_or(lines.len());
    let indent_of = |l: &str| l[..l.len() - l.trim_start().len()].to_string();
    let block_indent = (idx + 1..end)
        .find(|&i| keyword_of(&lines[i]).is_some())
        .map(|i| indent_of(&lines[i]))
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "  ".to_string());
    let (mut has_name, mut has_port) = (false, false);
    for line in &mut lines[idx + 1..end] {
        let (want, flag) = match keyword_of(line).as_deref() {
            Some("hostname") => ("HostName ssh.github.com", &mut has_name),
            Some("port") => ("Port 443", &mut has_port),
            _ => continue,
        };
        *flag = true;
        let ending = if line.ends_with("\r\n") {
            "\r\n"
        } else if line.ends_with('\n') {
            "\n"
        } else {
            ""
        };
        *line = format!("{}{want}{ending}", indent_of(line));
    }
    let mut insert = Vec::new();
    if !has_name {
        insert.push(format!("{block_indent}HostName ssh.github.com{nl}"));
    }
    if !has_port {
        insert.push(format!("{block_indent}Port 443{nl}"));
    }
    if !insert.is_empty() && !lines[idx].ends_with('\n') {
        lines[idx].push_str(nl);
    }
    for (n, l) in insert.into_iter().enumerate() {
        lines.insert(idx + 1 + n, l);
    }
    Ok(lines.concat())
}

/// Remove the `Host <alias>` block starting at 1-based `host_line` (up to the next `Host`
/// or `Match`). Refuses if the line changed or also matches other aliases/patterns.
fn remove_host_block(text: &str, host_line: usize, alias: &str) -> Result<String, String> {
    let lines: Vec<&str> = text.split_inclusive('\n').collect();
    let idx = host_line.wrapping_sub(1);
    let changed = || format!("SSH 配置已变化：第 {host_line} 行不再是 Host {alias}");
    let host = lines.get(idx).copied().ok_or_else(changed)?;
    match split_config_line(host) {
        Some((k, args)) if k.eq_ignore_ascii_case("host") && args.iter().any(|a| a == alias) => {
            if args.len() != 1 {
                return Err(format!(
                    "第 {host_line} 行的 Host 同时匹配 {}，删除会影响其他连接。请先手动拆分配置。未做任何改动。",
                    args.join(" ")
                ));
            }
        }
        _ => return Err(changed()),
    }
    let end = (idx + 1..lines.len())
        .find(|&i| matches!(keyword_of(lines[i]).as_deref(), Some("host" | "match")))
        .unwrap_or(lines.len());
    // Also drop one preceding blank line when removing a block that had a separator gap.
    let start = if idx > 0 && lines[idx - 1].trim().is_empty() {
        idx - 1
    } else {
        idx
    };
    let mut kept: Vec<&str> = Vec::with_capacity(lines.len());
    kept.extend_from_slice(&lines[..start]);
    // Avoid leaving leading blank lines when the very first block was removed.
    let mut tail_start = end;
    if kept.is_empty() {
        while tail_start < lines.len() && lines[tail_start].trim().is_empty() {
            tail_start += 1;
        }
    }
    kept.extend_from_slice(&lines[tail_start..]);
    Ok(kept.concat())
}

/// `<type> <base64>` key entries in `ssh-keygen -F` output (comment and marker lines
/// skipped; the host field may be hashed).
fn known_host_keys(out: &str) -> Vec<(String, String)> {
    let mut keys: Vec<(String, String)> = Vec::new();
    for line in out.lines().map(str::trim) {
        if line.is_empty() || line.starts_with('#') || line.starts_with('@') {
            continue;
        }
        let mut f = line.split_whitespace();
        let (Some(_host), Some(kind), Some(key)) = (f.next(), f.next(), f.next()) else {
            continue;
        };
        if valid_key_type(kind) && is_base64(key) {
            let e = (kind.to_string(), key.to_string());
            if !keys.contains(&e) {
                keys.push(e);
            }
        }
    }
    keys
}

fn keygen_find(keygen: &Path, known_hosts: &Path, host: &str) -> Option<String> {
    let mut cmd = tool_command(keygen);
    cmd.arg("-F").arg(host).arg("-f").arg(known_hosts);
    let ran = run_with_timeout(cmd, RESOLVE_TIMEOUT).ok()?;
    (ran.code == Some(0)).then_some(ran.stdout)
}

/// `<type> <base64>` of every `@revoked` line in a known_hosts file, whatever its hosts.
fn revoked_keys(text: &str) -> Vec<(String, String)> {
    text.lines()
        .map(str::trim)
        .filter_map(|l| {
            let mut f = l.split_whitespace();
            if !f.next()?.eq_ignore_ascii_case("@revoked") {
                return None;
            }
            let (_hosts, kind, key) = (f.next()?, f.next()?, f.next()?);
            Some((kind.to_string(), key.to_string()))
        })
        .collect()
}

/// Make `[ssh.github.com]:443` known with the same keys the user already trusts for
/// github.com (GitHub serves the same host keys there). Nothing happens when the file
/// has no github.com entry or already knows `[ssh.github.com]:443`.
fn ensure_port_443_known(keygen: &Path, known_hosts: &Path) -> Result<(), String> {
    if !known_hosts.is_file() {
        return Ok(());
    }
    let host443 = format!("[{GITHUB_SSH_443}]:443");
    if keygen_find(keygen, known_hosts, &host443).is_some_and(|o| !known_host_keys(&o).is_empty()) {
        return Ok(());
    }
    let existing = read_text(known_hosts, MAX_KNOWN_HOSTS_BYTES)?;
    // a key revoked anywhere in the file is never copied: it would be trusted at the new
    // endpoint while SSH rejects it for github.com
    let revoked = revoked_keys(&existing);
    let keys: Vec<_> = keygen_find(keygen, known_hosts, GITHUB)
        .map(|o| known_host_keys(&o))
        .unwrap_or_default()
        .into_iter()
        .filter(|k| !revoked.contains(k))
        .collect();
    if keys.is_empty() {
        return Ok(());
    }
    let mut add = String::new();
    if !existing.is_empty() && !existing.ends_with('\n') {
        add.push('\n');
    }
    for (kind, key) in keys {
        add.push_str(&format!("{host443} {kind} {key}\n"));
    }
    let mut f = std::fs::OpenOptions::new()
        .append(true)
        .open(known_hosts)
        .map_err(|e| format!("{}：{e}", known_hosts.display()))?;
    f.write_all(add.as_bytes())
        .and_then(|_| f.sync_all())
        .map_err(|e| format!("{}：{e}", known_hosts.display()))
}

/// Record GitHub's official SSH host public keys for both `github.com` and
/// `[ssh.github.com]:443` in `known_hosts` (creating `~/.ssh` 0700 and `known_hosts` 0600
/// when missing), skipping keys already present or marked `@revoked`.
fn ensure_github_host_keys(keygen: Option<&Path>, known_hosts: &Path) -> Result<(), String> {
    let target = real_target(known_hosts);
    let existing = if target.is_file() {
        read_text(&target, MAX_KNOWN_HOSTS_BYTES)?
    } else {
        String::new()
    };
    let revoked = revoked_keys(&existing);
    let host443 = format!("[{GITHUB_SSH_443}]:443");
    let endpoints = [GITHUB, host443.as_str()];
    let mut add = String::new();
    for endpoint in endpoints {
        let have: Vec<(String, String)> = if target.is_file() {
            if let Some(kg) = keygen {
                keygen_find(kg, &target, endpoint)
                    .map(|o| known_host_keys(&o))
                    .unwrap_or_default()
            } else {
                existing
                    .lines()
                    .map(str::trim)
                    .filter(|l| !l.is_empty() && !l.starts_with('#') && !l.starts_with('@'))
                    .filter_map(|l| {
                        let mut f = l.split_whitespace();
                        let (hosts, kind, key) = (f.next()?, f.next()?, f.next()?);
                        hosts
                            .split(',')
                            .any(|h| h.eq_ignore_ascii_case(endpoint))
                            .then(|| (kind.to_string(), key.to_string()))
                    })
                    .collect()
            }
        } else {
            Vec::new()
        };
        for (kind, key) in GITHUB_HOST_KEYS {
            let pair = (kind.to_string(), key.to_string());
            if revoked.contains(&pair) || have.contains(&pair) {
                continue;
            }
            add.push_str(&format!("{endpoint} {kind} {key}\n"));
        }
    }
    if add.is_empty() {
        return Ok(());
    }
    let mut next = existing;
    if !next.is_empty() && !next.ends_with('\n') {
        next.push('\n');
    }
    next.push_str(&add);
    write_atomic(&target, &next, 0o600)
}

// ---- Keys ----

fn valid_key_type(t: &str) -> bool {
    matches!(
        t,
        "ssh-ed25519"
            | "ssh-rsa"
            | "ssh-dss"
            | "ecdsa-sha2-nistp256"
            | "ecdsa-sha2-nistp384"
            | "ecdsa-sha2-nistp521"
            | "sk-ssh-ed25519@openssh.com"
            | "sk-ecdsa-sha2-nistp256@openssh.com"
    )
}

fn is_base64(s: &str) -> bool {
    !s.is_empty()
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/' | b'='))
}

/// One OpenSSH public key line: `<type> <base64> [comment]`.
fn looks_like_public_key(line: &str) -> bool {
    let mut f = line.split_whitespace();
    !line.contains(['\n', '\r'])
        && f.next().is_some_and(valid_key_type)
        && f.next().is_some_and(is_base64)
}

/// Contents of `<key>.pub`, trimmed; size-capped and checked to be a public key line.
fn read_public_key(private: &Path) -> Result<String, String> {
    let mut p = private.as_os_str().to_owned();
    p.push(".pub");
    let pubp = PathBuf::from(p);
    let text = read_text(&pubp, MAX_PUBKEY_BYTES)?;
    let line = text.trim();
    if !looks_like_public_key(line) {
        return Err(format!("{} 不是 OpenSSH 公钥", pubp.display()));
    }
    Ok(line.to_string())
}

/// This machine's short host name (`hostname` / COMPUTERNAME), for key comments.
fn short_hostname() -> Option<String> {
    #[cfg(windows)]
    let raw = std::env::var("COMPUTERNAME").ok();
    #[cfg(not(windows))]
    let raw = {
        let prog = env::find_executable("hostname").or_else(|| {
            ["/bin/hostname", "/usr/bin/hostname"]
                .iter()
                .map(PathBuf::from)
                .find(|p| env::is_executable(p))
        });
        prog.and_then(|p| {
            let mut cmd = tool_command(&p);
            cmd.env_remove("SSH_AUTH_SOCK");
            run_with_timeout(cmd, Duration::from_secs(2))
                .ok()
                .filter(|r| r.code == Some(0))
                .map(|r| r.stdout)
        })
    };
    let short: String = raw?
        .trim()
        .split('.')
        .next()
        .unwrap_or("")
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
        .take(64)
        .collect();
    (!short.is_empty()).then_some(short)
}

fn key_comment(alias: &str) -> String {
    match short_hostname() {
        Some(h) => format!("{alias}@{h}"),
        None => alias.to_string(),
    }
}

/// Generate an Ed25519 key pair at `path` / `path.pub` (neither may exist; private 0600,
/// public 0644 on Unix; parent directories created 0700). Encrypted with `passphrase`
/// when it isn't empty. Returns the public key line.
fn generate_key(path: &Path, comment: &str, passphrase: &str) -> Result<String, String> {
    use ssh_key::rand_core::OsRng;
    use ssh_key::{Algorithm, LineEnding, PrivateKey};
    let mut pub_os = path.as_os_str().to_owned();
    pub_os.push(".pub");
    let pub_path = PathBuf::from(pub_os);
    if std::fs::symlink_metadata(path).is_ok() || std::fs::symlink_metadata(&pub_path).is_ok() {
        return Err(format!(
            "{KEY_EXISTS}: {} 或其 .pub 已存在，不会覆盖",
            path.display()
        ));
    }
    let mut key = PrivateKey::random(&mut OsRng, Algorithm::Ed25519)
        .map_err(|e| format!("生成密钥失败：{e}"))?;
    key.set_comment(comment);
    let public = key
        .public_key()
        .to_openssh()
        .map_err(|e| format!("生成密钥失败：{e}"))?;
    let key = if passphrase.is_empty() {
        key
    } else {
        key.encrypt(&mut OsRng, passphrase)
            .map_err(|e| format!("加密密钥失败：{e}"))?
    };
    let pem = key
        .to_openssh(LineEnding::LF)
        .map_err(|e| format!("生成密钥失败：{e}"))?;
    if let Some(dir) = path.parent() {
        create_dirs(dir)?;
    }
    write_new(path, pem.as_bytes(), 0o600)?;
    if let Err(e) = write_new(&pub_path, format!("{public}\n").as_bytes(), 0o644) {
        let _ = std::fs::remove_file(path);
        return Err(e);
    }
    Ok(public)
}

// ---- Add ----

#[derive(Debug)]
struct AddPlan {
    alias: String,
    mode: KeyMode,
    /// as the user typed it (written into the Host block)
    key_given: String,
    key_path: PathBuf,
    config_file: PathBuf,
}

/// Validate `req` against a fresh parse. `spare` computes the spare keys (only called
/// for "existing").
fn plan_add(
    ctx: &Ctx,
    parsed: &ParsedConfig,
    req: &AddRequest,
    spare: impl FnOnce() -> Vec<String>,
) -> Result<AddPlan, String> {
    let alias = validate_new_alias(&req.alias, &parsed.taken)?;
    let key_path = validate_key_path(&req.key_path, &ctx.home)?;
    let config_file = parsed
        .files
        .iter()
        .find(|f| ps(f) == req.config_file)
        .cloned()
        .ok_or_else(|| {
            format!(
                "{CONFIG_INVALID}: 不是可写入的 SSH 配置文件：{}",
                req.config_file
            )
        })?;
    let mut pub_os = key_path.as_os_str().to_owned();
    pub_os.push(".pub");
    let pub_path = PathBuf::from(pub_os);
    match req.mode {
        KeyMode::New => {
            if req.passphrase.len() > MAX_PASSPHRASE || req.passphrase.contains('\0') {
                return Err("密码短语无效".into());
            }
            if std::fs::symlink_metadata(&key_path).is_ok()
                || std::fs::symlink_metadata(&pub_path).is_ok()
            {
                return Err(format!(
                    "{KEY_EXISTS}: {} 或其 .pub 已存在，不会覆盖",
                    key_path.display()
                ));
            }
        }
        KeyMode::Existing => {
            let canon = |p: &Path| std::fs::canonicalize(p).ok();
            let want = canon(&key_path);
            let ok = want.is_some() && spare().iter().any(|s| canon(Path::new(s)) == want);
            if !ok || !pub_path.is_file() {
                return Err(format!(
                    "{KEY_INVALID}: {} 不是可用的已有密钥（需要在 ~/.ssh 下、有 .pub 且未被其他可用连接使用）",
                    req.key_path
                ));
            }
        }
    }
    Ok(AddPlan {
        alias,
        mode: req.mode,
        key_given: req.key_path.clone(),
        key_path,
        config_file,
    })
}

/// Generate the key ("new") and append the Host block; a failed append removes the key
/// files it just created. Returns the public key line.
fn execute_add(plan: &AddPlan, passphrase: &str, comment: &str) -> Result<String, String> {
    let created = match plan.mode {
        KeyMode::New => {
            generate_key(&plan.key_path, comment, passphrase)?;
            true
        }
        KeyMode::Existing => false,
    };
    let block = host_block(&plan.alias, &plan.key_given);
    if let Err(e) = append_host_block(&plan.config_file, &block) {
        if created {
            let mut pub_os = plan.key_path.as_os_str().to_owned();
            pub_os.push(".pub");
            let _ = std::fs::remove_file(PathBuf::from(pub_os));
            let _ = std::fs::remove_file(&plan.key_path);
        }
        return Err(e);
    }
    read_public_key(&plan.key_path)
}

// ---- Repository remotes ----

#[derive(Debug, PartialEq, Eq)]
struct ParsedUrl {
    kind: RemoteKind,
    /// host as written (ssh / https)
    host: Option<String>,
    /// `owner`, `repo` (without ".git"), had ".git"
    path: Option<(String, String, bool)>,
}

fn owner_repo(path: &str) -> Option<(String, String, bool)> {
    let path = path.trim_end_matches('/');
    let (owner, repo) = path.split_once('/')?;
    if repo.contains('/') || !valid_login(owner) {
        return None;
    }
    let (name, git) = match repo.strip_suffix(".git") {
        Some(n) => (n, true),
        None => (repo, false),
    };
    valid_repo_name(name).then(|| (owner.to_string(), name.to_string(), git))
}

fn parse_url(url: &str) -> ParsedUrl {
    let url = url.trim();
    let other = ParsedUrl {
        kind: RemoteKind::Other,
        host: None,
        path: None,
    };
    if let Some(i) = url.find("://") {
        let scheme = url[..i].to_ascii_lowercase();
        let kind = match scheme.as_str() {
            "ssh" | "git+ssh" | "ssh+git" => RemoteKind::Ssh,
            "https" => RemoteKind::Https,
            _ => return other,
        };
        let rest = &url[i + 3..];
        let slash = rest.find('/').unwrap_or(rest.len());
        let authority = &rest[..slash];
        let hostport = authority.rsplit_once('@').map_or(authority, |(_, h)| h);
        let host = if let Some(h) = hostport.strip_prefix('[') {
            h.split_once(']').map_or(h, |(h, _)| h)
        } else {
            hostport.split_once(':').map_or(hostport, |(h, _)| h)
        };
        if host.is_empty() {
            return other;
        }
        let path = rest.get(slash + 1..).unwrap_or("");
        return ParsedUrl {
            kind,
            host: Some(host.to_string()),
            path: owner_repo(path),
        };
    }
    // scp-like `[user@]host:path` (a ':' before any '/').
    let Some(colon) = url.find(':') else {
        return other;
    };
    let userhost = &url[..colon];
    // `C:/x` is a Windows path, not host `C`.
    if userhost.contains('/') || userhost.len() < 2 {
        return other;
    }
    let host = userhost.rsplit_once('@').map_or(userhost, |(_, h)| h);
    let host = host.trim_start_matches('[').trim_end_matches(']');
    if host.is_empty() {
        return other;
    }
    ParsedUrl {
        kind: RemoteKind::Ssh,
        host: Some(host.to_string()),
        path: owner_repo(url[colon + 1..].trim_start_matches('/')),
    }
}

/// Decides whether an ssh host goes to GitHub: github.com / ssh.github.com, or a config
/// alias whose effective HostName is one (fresh parse + `ssh -G`, no probes, memoized).
struct GithubHosts<'a> {
    ctx: &'a Ctx,
    parsed: ParsedConfig,
    memo: HashMap<String, bool>,
}

impl<'a> GithubHosts<'a> {
    fn new(ctx: &'a Ctx) -> Self {
        GithubHosts {
            ctx,
            parsed: parse_config(ctx),
            memo: HashMap::new(),
        }
    }

    fn is_github(&mut self, host: &str) -> bool {
        if is_github_host(host) {
            return true;
        }
        if let Some(&b) = self.memo.get(host) {
            return b;
        }
        let b = self.parsed.host(host).is_some()
            && self
                .ctx
                .ssh
                .as_deref()
                .and_then(|ssh| resolve_alias(self.ctx, ssh, host))
                .is_some_and(|r| is_github_host(&r.hostname));
        self.memo.insert(host.to_string(), b);
        b
    }

    /// Whether `p` points at a GitHub repository.
    fn points_at_github(&mut self, p: &ParsedUrl) -> bool {
        p.path.is_some()
            && match (p.kind, p.host.as_deref()) {
                (RemoteKind::Https, Some(h)) => h.eq_ignore_ascii_case(GITHUB),
                (RemoteKind::Ssh, Some(h)) => self.is_github(h),
                _ => false,
            }
    }
}

/// `git@<alias>:<owner>/<repo>[.git]` for a URL that points at GitHub.
fn rewrite_url(url: &str, alias: &str, gh: &mut GithubHosts) -> Option<String> {
    let p = parse_url(url);
    if !gh.points_at_github(&p) {
        return None;
    }
    let (owner, repo, git) = p.path?;
    Some(format!(
        "git@{alias}:{owner}/{repo}{}",
        if git { ".git" } else { "" }
    ))
}

/// Rewrite a GitHub clone input (`https://github.com/owner/repo[.git]`,
/// `git@<gh-host>:owner/repo[.git]`, `ssh://git@<gh-host>/owner/repo[.git]`, or
/// `owner/repo[.git]`) to `git@<alias>:<owner>/<repo>.git` after verifying `alias` is a
/// GitHub SSH Host.
fn rewrite_clone_url_in(ctx: &Ctx, url: &str, alias: &str) -> Result<String, String> {
    find_host(ctx, alias)?;
    let trimmed = url.trim();
    if !trimmed.contains("://") && !trimmed.contains(':') && !trimmed.starts_with('/') {
        if let Some((owner, repo, _)) = owner_repo(trimmed) {
            return Ok(format!("git@{alias}:{owner}/{repo}.git"));
        }
    }
    let mut gh = GithubHosts::new(ctx);
    let p = parse_url(trimmed);
    if !gh.points_at_github(&p) {
        return Err("只有 GitHub 仓库地址才能指定 GitHub SSH 账号克隆".into());
    }
    let (owner, repo, _) = p
        .path
        .ok_or_else(|| "无法从仓库地址解析 GitHub owner/repo".to_string())?;
    Ok(format!("git@{alias}:{owner}/{repo}.git"))
}

pub(crate) fn rewrite_clone_url(url: &str, alias: &str) -> Result<String, String> {
    let ctx = Ctx::system()?;
    rewrite_clone_url_in(&ctx, url, alias)
}

/// The URL as shown: credentials in an https (or password-carrying) URL are hidden.
fn display_url(url: &str) -> String {
    let Some(i) = url.find("://") else {
        return url.to_string();
    };
    let rest = &url[i + 3..];
    let authority = &rest[..rest.find('/').unwrap_or(rest.len())];
    match authority.rsplit_once('@') {
        Some((userinfo, _))
            if userinfo.contains(':') || url[..i].to_ascii_lowercase().starts_with("http") =>
        {
            crate::commands::redact_credentials(url)
        }
        _ => url.to_string(),
    }
}

/// All values of a git config key (`local`: only the repository's own file).
fn config_values(dir: &Path, key: &str, local: bool) -> Result<Vec<String>, String> {
    let mut args = vec!["config"];
    if local {
        args.extend(["--local", "--no-includes"]);
    }
    args.extend(["--null", "--get-all", key]);
    let out = git::exec(dir, &args, None)?;
    match out.code {
        0 => Ok(out
            .stdout_str()
            .split('\0')
            .filter(|s| !s.is_empty())
            .map(String::from)
            .collect()),
        1 => Ok(Vec::new()),
        _ => Err(crate::commands::redact_credentials(&out.message())),
    }
}

/// The GitHub login SSH alias `alias` authenticated as in the last SSH check, if any. Reads the
/// cache only: never probes.
pub(crate) fn cached_login(alias: &str) -> Option<String> {
    cached(None)?
        .hosts
        .into_iter()
        .find(|h| h.alias == alias)?
        .login
}

/// An SSH alias that signed in as GitHub `login` in the last SSH check (cache only).
pub(crate) fn cached_alias_for(login: &str) -> Option<String> {
    cached(None)?
        .hosts
        .into_iter()
        .find(|h| {
            h.login
                .as_deref()
                .is_some_and(|l| l.eq_ignore_ascii_case(login))
                && valid_alias(&h.alias)
        })
        .map(|h| h.alias)
}

/// Remotes of `dir` that push over SSH to a GitHub repository owned by the login of their
/// SSH alias (own repos / forks, not an organisation's or a colleague's). Uses the cached
/// SSH report, probing when there is none; empty when that can't be told.
pub(crate) fn own_remotes(dir: &Path) -> Vec<String> {
    let Ok(ctx) = Ctx::system() else {
        return Vec::new();
    };
    let Ok(remotes) = repo_remotes_in(&ctx, dir) else {
        return Vec::new();
    };
    let candidates: Vec<&RepoRemote> = remotes
        .iter()
        .filter(|r| r.kind == RemoteKind::Ssh && r.host.is_some() && r.owner.is_some())
        .collect();
    if candidates.is_empty() {
        return Vec::new();
    }
    let Ok(rep) = report(false) else {
        return Vec::new();
    };
    owned_by_login(&candidates, &rep.hosts)
}

fn owned_by_login(remotes: &[&RepoRemote], hosts: &[SshHost]) -> Vec<String> {
    remotes
        .iter()
        .filter(|r| {
            hosts.iter().any(|h| {
                r.host.as_deref() == Some(h.alias.as_str())
                    && h.login
                        .as_deref()
                        .zip(r.owner.as_deref())
                        .is_some_and(|(login, owner)| login.eq_ignore_ascii_case(owner))
            })
        })
        .map(|r| r.name.clone())
        .collect()
}

pub(crate) fn repo_remotes_in(ctx: &Ctx, dir: &Path) -> Result<Vec<RepoRemote>, String> {
    let names = git::run(dir, &["remote"])?;
    let mut gh = GithubHosts::new(ctx);
    let mut out = Vec::new();
    for name in names.lines().map(str::trim).filter(|n| !n.is_empty()) {
        if v::remote(name).is_err() {
            continue;
        }
        let Ok(pushes) = push_urls(dir, name) else {
            continue;
        };
        let Some(url) = pushes.first().map(String::as_str) else {
            continue;
        };
        let mut p = parse_url(url);
        if pushes.len() > 1 {
            // several destinations: a refusal can't be tied to one of them
            p = ParsedUrl {
                kind: RemoteKind::Other,
                host: None,
                path: None,
            };
        }
        let github = gh.points_at_github(&p);
        let (owner, repo) = match (&p.path, github) {
            (Some((o, r, _)), true) => (Some(o.clone()), Some(r.clone())),
            _ => (None, None),
        };
        out.push(RepoRemote {
            name: name.to_string(),
            url: display_url(url),
            kind: p.kind,
            host: if p.kind == RemoteKind::Ssh {
                p.host
            } else {
                None
            },
            owner,
            repo,
        });
    }
    Ok(out)
}

/// Escape `s` for git's value regex so only that exact value matches.
fn exact_value_regex(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('^');
    for c in s.chars() {
        if matches!(
            c,
            '.' | '^' | '$' | '*' | '+' | '?' | '(' | ')' | '[' | ']' | '{' | '}' | '|' | '\\'
        ) {
            out.push('\\');
        }
        out.push(c);
    }
    out.push('$');
    out
}

/// Where `git push <name>` goes: `git remote get-url --push --all` (pushurl if set, else
/// url, after insteadOf / pushInsteadOf).
fn push_urls(dir: &Path, name: &str) -> Result<Vec<String>, String> {
    let out = git::run(dir, &["remote", "get-url", "--push", "--all", name])
        .map_err(|e| crate::commands::redact_credentials(&e))?;
    Ok(out
        .lines()
        .filter(|l| !l.is_empty())
        .map(String::from)
        .collect())
}

/// Point remote `remote` (and its GitHub pushurls) at `alias`; returns the new fetch URL.
/// Nothing is written if the remote no longer pushes to `expected` (the URL the user
/// confirmed), and every write is undone unless git then pushes to the same GitHub
/// owner/repo through `alias` (a pushInsteadOf rule could map it elsewhere).
pub(crate) fn set_remote_host_in(
    ctx: &Ctx,
    dir: &Path,
    remote: &str,
    alias: &str,
    expected: &str,
) -> Result<String, String> {
    let name = v::remote(remote)?;
    find_host(ctx, alias)?;
    let mut gh = GithubHosts::new(ctx);
    // the destination the user saw
    let before = push_urls(dir, &name)?;
    let [dest] = before.as_slice() else {
        return Err(format!(
            "remote {name} 有多个推送地址，无法在这里修改。未做任何改动。"
        ));
    };
    if display_url(dest) != expected {
        return Err(format!(
            "remote {name} 的推送地址已变成 {}，与确认时不同。未做任何改动。",
            display_url(dest)
        ));
    }
    let dp = parse_url(dest);
    let target = match (&dp.path, gh.points_at_github(&dp)) {
        (Some((o, r, _)), true) => (o.clone(), r.clone()),
        _ => return Err(format!("remote {name} 不是推送到 GitHub 仓库")),
    };

    let locked = |what: &str| {
        format!(
            "remote {name} 的{what}有多个值，或定义在仓库配置文件之外（include / 全局配置），无法在这里修改。未做任何改动。"
        )
    };
    let url_key = format!("remote.{name}.url");
    let urls = config_values(dir, &url_key, false)?;
    if urls.is_empty() {
        return Err(format!("remote {name} 不存在或没有配置 URL"));
    }
    if urls.len() != 1 || urls != config_values(dir, &url_key, true)? {
        return Err(locked(" URL "));
    }
    let new_url = rewrite_url(&urls[0], alias, &mut gh)
        .ok_or_else(|| format!("remote {name} 不指向 GitHub 仓库"))?;
    let push_key = format!("remote.{name}.pushurl");
    let pushes = config_values(dir, &push_key, false)?;
    let local_pushes = config_values(dir, &push_key, true)?;
    // (is pushurl, old value, new value)
    let mut changes = vec![(false, urls[0].clone(), new_url.clone())];
    for p in &pushes {
        let Some(np) = rewrite_url(p, alias, &mut gh) else {
            continue;
        };
        if !local_pushes.contains(p) || pushes.iter().filter(|x| *x == p).count() > 1 {
            return Err(locked("推送 URL "));
        }
        changes.push((true, p.clone(), np));
    }

    // git has no multi-key transaction: apply one by one and undo the applied ones if a
    // later write fails (e.g. another git process holds the config lock) or the result is
    // not the confirmed repository, so the remote is never left half rewritten
    let redact = |e: String| crate::commands::redact_credentials(&e);
    let set = |push: bool, value: &str, current: &str| -> Result<(), String> {
        if push {
            let pat = exact_value_regex(current);
            git::run_verbose(dir, &["remote", "set-url", "--push", &name, value, &pat])
        } else {
            git::run_verbose(dir, &["remote", "set-url", &name, value])
        }
        .map(drop)
        .map_err(redact)
    };
    let undo = |applied: &[(bool, String, String)], why: String| -> String {
        let failed: Vec<String> = applied
            .iter()
            .rev()
            .filter_map(|(push, old, new)| set(*push, old, new).err())
            .collect();
        if failed.is_empty() {
            format!("{why}\n未做任何改动。")
        } else {
            format!(
                "{why}\n撤销已做的修改也失败了，请检查 remote {name} 的 URL：{}",
                failed.join("; ")
            )
        }
    };
    for (i, (push, old, new)) in changes.iter().enumerate() {
        if let Err(e) = set(*push, new, old) {
            return Err(undo(&changes[..i], e));
        }
    }
    let after = push_urls(dir, &name).unwrap_or_default();
    let same_repo = match after.as_slice() {
        [u] => {
            let p = parse_url(u);
            p.kind == RemoteKind::Ssh
                && p.host.as_deref() == Some(alias)
                && p.path.as_ref().is_some_and(|(o, r, _)| {
                    o.eq_ignore_ascii_case(&target.0) && r.eq_ignore_ascii_case(&target.1)
                })
        }
        _ => false,
    };
    if !same_repo {
        let now = after.iter().map(|u| display_url(u)).collect::<Vec<_>>();
        return Err(undo(
            &changes,
            format!(
                "改写后 git 会推送到 {}，不是 {}/{}（可能有 pushInsteadOf 规则）",
                now.join(", "),
                target.0,
                target.1
            ),
        ));
    }
    Ok(new_url)
}

// ---- Commands ----

async fn blocking<T, F>(f: F) -> CmdResult<T>
where
    T: Send + 'static,
    F: FnOnce() -> CmdResult<T> + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn ssh_list(refresh: bool) -> CmdResult<SshReport> {
    blocking(move || report(refresh)).await
}

#[tauri::command]
pub async fn ssh_verify(alias: String) -> CmdResult<SshHost> {
    blocking(move || {
        let ctx = Ctx::system()?;
        let host = check_host(&ctx, &alias)?;
        cache_host(&ctx, &host, false);
        Ok(host)
    })
    .await
}

#[tauri::command]
pub async fn ssh_add(req: AddRequest) -> CmdResult<AddResult> {
    blocking(move || {
        let ctx = Ctx::system()?;
        let public_key = {
            let _w = WRITING.lock().unwrap_or_else(|e| e.into_inner());
            let parsed = parse_config(&ctx);
            let plan = plan_add(&ctx, &parsed, &req, || fresh_spare_keys(&ctx, &parsed))?;
            let comment = key_comment(&plan.alias);
            let pub_key = execute_add(&plan, &req.passphrase, &comment)?;
            let known = find_host(&ctx, &plan.alias)
                .ok()
                .and_then(|(_, r)| r.known_hosts.into_iter().next().map(PathBuf::from))
                .unwrap_or_else(|| ctx.ssh_dir.join("known_hosts"));
            let keygen = openssh_tool("ssh-keygen");
            let _ = ensure_github_host_keys(keygen.as_deref(), &known);
            pub_key
        };
        let host = check_host(&ctx, &req.alias)
            .map_err(|e| format!("已写入密钥和 Host 块，但 ssh 没有按预期使用它：{e}"))?;
        cache_host(&ctx, &host, true);
        Ok(AddResult { host, public_key })
    })
    .await
}

#[tauri::command]
pub async fn ssh_public_key(alias: String) -> CmdResult<String> {
    blocking(move || {
        let ctx = Ctx::system()?;
        let (_, r) = find_host(&ctx, &alias)?;
        let first = r
            .existing_identity_files()
            .into_iter()
            .next()
            .ok_or_else(|| format!("Host {alias} 没有存在的密钥文件"))?;
        read_public_key(Path::new(&first))
    })
    .await
}

#[tauri::command]
pub async fn ssh_fix_key_permissions(alias: String) -> CmdResult<SshHost> {
    blocking(move || {
        #[cfg(not(unix))]
        {
            let _ = alias;
            Err("Windows 上无法用 chmod 修复密钥权限".to_string())
        }
        #[cfg(unix)]
        {
            let ctx = Ctx::system()?;
            let host = check_host(&ctx, &alias)?;
            let bad = match (&host.status, &host.bad_key) {
                (HostStatus::BadPerms, Some(k)) => k.clone(),
                _ => return Err(format!("SSH 没有因为权限拒绝 Host {alias} 的密钥")),
            };
            let canon = |p: &str| std::fs::canonicalize(p).ok();
            let key = host
                .identity_files
                .iter()
                .find(|f| **f == bad.path || (canon(f).is_some() && canon(f) == canon(&bad.path)))
                .ok_or_else(|| format!("{} 不是 Host {alias} 的密钥文件", bad.path))?;
            set_mode(Path::new(key), 0o600).map_err(|e| format!("{key}：{e}"))?;
            let host = check_host(&ctx, &alias)?;
            cache_host(&ctx, &host, false);
            Ok(host)
        }
    })
    .await
}

#[tauri::command]
pub async fn ssh_use_port_443(alias: String) -> CmdResult<SshHost> {
    blocking(move || {
        let ctx = Ctx::system()?;
        {
            let _w = WRITING.lock().unwrap_or_else(|e| e.into_inner());
            let (source, r) = find_host(&ctx, &alias)?;
            let source = source.ok_or("隐含的 github.com 没有 Host 块，无法修改")?;
            let file = PathBuf::from(&source.file);
            let text = read_text(&real_target(&file), MAX_CONFIG_BYTES)?;
            let new = set_port_443(&text, source.line, &alias)?;
            if new != text {
                write_atomic(&file, &new, 0o600)?;
            }
            let known = r
                .known_hosts
                .first()
                .map(PathBuf::from)
                .unwrap_or_else(|| ctx.ssh_dir.join("known_hosts"));
            if let Some(keygen) = openssh_tool("ssh-keygen") {
                ensure_port_443_known(&keygen, &known)?;
            }
        }
        let host = check_host(&ctx, &alias)?;
        cache_host(&ctx, &host, false);
        Ok(host)
    })
    .await
}

#[tauri::command]
pub async fn ssh_trust_github_host(alias: String) -> CmdResult<SshHost> {
    blocking(move || {
        let ctx = Ctx::system()?;
        {
            let _w = WRITING.lock().unwrap_or_else(|e| e.into_inner());
            let (_, r) = find_host(&ctx, &alias)?;
            let known = r
                .known_hosts
                .first()
                .map(PathBuf::from)
                .unwrap_or_else(|| ctx.ssh_dir.join("known_hosts"));
            let keygen = openssh_tool("ssh-keygen");
            ensure_github_host_keys(keygen.as_deref(), &known)?;
        }
        let host = check_host(&ctx, &alias)?;
        cache_host(&ctx, &host, false);
        Ok(host)
    })
    .await
}

#[tauri::command]
pub async fn ssh_remove(alias: String) -> CmdResult<SshReport> {
    blocking(move || {
        let ctx = Ctx::system()?;
        {
            let _w = WRITING.lock().unwrap_or_else(|e| e.into_inner());
            let (source, _) = find_host(&ctx, &alias)?;
            let source = source.ok_or("默认 github.com 没有独立 Host 配置块，无需移除")?;
            let file = PathBuf::from(&source.file);
            let text = read_text(&real_target(&file), MAX_CONFIG_BYTES)?;
            let next = remove_host_block(&text, source.line, &alias)?;
            if next != text {
                write_atomic(&file, &next, 0o600)?;
            }
        }
        report(true)
    })
    .await
}

#[cfg(windows)]
fn start_agent() -> Result<(), String> {
    const SCRIPT: &str = "Start-Process powershell -Verb RunAs -Wait -WindowStyle Hidden -ArgumentList '-NoProfile -Command Set-Service ssh-agent -StartupType Manual; Start-Service ssh-agent'";
    let powershell = git::system32().join(r"WindowsPowerShell\v1.0\powershell.exe");
    let mut cmd = Command::new(powershell);
    cmd.args(["-NoProfile", "-NonInteractive", "-Command", SCRIPT])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    git::hide_window(&mut cmd);
    let ran = run_with_timeout(cmd, Duration::from_secs(300))?;
    if agent_state() == "running" {
        Ok(())
    } else {
        let why = last_line(&ran.stderr);
        Err(if why.is_empty() {
            "未能启动 ssh-agent 服务".to_string()
        } else {
            format!("未能启动 ssh-agent 服务：{why}")
        })
    }
}

#[cfg(not(windows))]
fn start_agent() -> Result<(), String> {
    Err("只有 Windows 需要启动 ssh-agent 服务".into())
}

#[tauri::command]
pub async fn ssh_start_agent() -> CmdResult<()> {
    blocking(start_agent).await
}

fn github_page_url(page: &str) -> Result<&'static str, String> {
    GITHUB_PAGES
        .iter()
        .find(|(k, _)| *k == page)
        .map(|(_, u)| *u)
        .ok_or_else(|| format!("unknown page: {page}"))
}

#[tauri::command]
pub async fn ssh_open_github(app: tauri::AppHandle, page: String) -> CmdResult<()> {
    use tauri_plugin_opener::OpenerExt;
    blocking(move || {
        let url = github_page_url(&page)?;
        app.opener()
            .open_url(url, None::<&str>)
            .map_err(|e| e.to_string())
    })
    .await
}

#[tauri::command]
pub async fn ssh_repo_remotes(repo: String) -> CmdResult<Vec<RepoRemote>> {
    blocking(move || {
        let dir = v::dir(&repo)?;
        let ctx = Ctx::system()?;
        repo_remotes_in(&ctx, &dir)
    })
    .await
}

#[tauri::command]
pub async fn ssh_set_remote_host(
    repo: String,
    remote: String,
    alias: String,
    expected: String,
) -> CmdResult<String> {
    blocking(move || {
        let _tx = git::try_enter_git_op()?;
        let dir = v::dir(&repo)?;
        let ctx = Ctx::system()?;
        set_remote_host_in(&ctx, &dir, &remote, &alias, &expected)
    })
    .await
}

#[cfg(test)]
mod tests {
    #[test]
    fn own_remotes_are_those_owned_by_the_ssh_login() {
        let remote = |name: &str, host: &str, owner: &str| RepoRemote {
            name: name.into(),
            url: String::new(),
            kind: RemoteKind::Ssh,
            host: Some(host.into()),
            owner: Some(owner.into()),
            repo: Some("app".into()),
        };
        let host = |alias: &str, login: Option<&str>| SshHost {
            alias: alias.into(),
            hostname: "github.com".into(),
            port: 22,
            identity_files: Vec::new(),
            source: None,
            status: HostStatus::Ok,
            login: login.map(String::from),
            message: None,
            bad_key: None,
        };
        let (mine, org, colleague, unknown) = (
            remote("origin", "gh-me", "Me"),
            remote("upstream", "gh-me", "acme"),
            remote("f.yang", "gh-me", "someone"),
            remote("other", "gh-x", "me"),
        );
        let hosts = [host("gh-me", Some("me")), host("gh-x", None)];
        assert_eq!(
            owned_by_login(&[&mine, &org, &colleague, &unknown], &hosts),
            ["origin"]
        );
    }

    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("gitdiff-ssh-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        v::simplify(std::fs::canonicalize(&d).unwrap())
    }

    #[cfg(unix)]
    fn mode(p: &Path) -> u32 {
        use std::os::unix::fs::PermissionsExt;
        std::fs::metadata(p).unwrap().permissions().mode() & 0o777
    }

    #[test]
    fn validates_names() {
        assert!(valid_login("octocat"));
        assert!(!valid_login("-ab"));
        assert!(!valid_login(&"a".repeat(40)));
        assert!(valid_alias("github.com-work"));
        assert!(!valid_alias("-oProxyCommand=x"));
        assert!(!valid_alias("a b"));
        assert!(!valid_alias("git@x"));
        assert!(name_re("gh-work_2.x"));
        assert!(name_re(&"a".repeat(64)));
        assert!(!name_re(&"a".repeat(65)));
        assert!(!name_re(".hidden"));
        assert!(!name_re("_x"));
        assert!(!name_re("a/b"));
        assert!(!name_re(""));
        assert!(valid_key_file_name("id_work"));
        for bad in [
            "config",
            "known_hosts",
            "authorized_keys",
            "rc",
            "id.pub",
            "a b",
        ] {
            assert!(!valid_key_file_name(bad), "{bad}");
        }
        let taken = vec!["Work".to_string()];
        assert!(validate_new_alias("gh-new", &taken).is_ok());
        assert!(validate_new_alias("work", &taken).is_err());
        assert!(validate_new_alias("GitHub.com", &taken).is_err());
        assert!(validate_new_alias("ssh.github.com", &taken).is_err());
        assert!(validate_new_alias("-x", &taken).is_err());
        assert!(validate_new_alias("a*", &taken).is_err());
    }

    #[test]
    fn validates_key_paths() {
        let home = Path::new(if cfg!(windows) {
            r"C:\Users\u"
        } else {
            "/home/u"
        });
        assert_eq!(
            validate_key_path("~/.ssh/id_work", home).unwrap(),
            home.join(".ssh/id_work")
        );
        let abs = if cfg!(windows) {
            r"C:\keys\id_x"
        } else {
            "/keys/id_x"
        };
        assert_eq!(validate_key_path(abs, home).unwrap(), PathBuf::from(abs));
        for bad in [
            "",
            "id_work",
            ".ssh/id_work",
            "~/../etc/id",
            "~/.ssh/../x/id",
            "~/.ssh/config",
            "~/.ssh/known_hosts",
            "~/.ssh/id.pub",
            "~/.ssh/my key",
            "~/.ssh/id#x",
            "~/.ssh/%d",
            "~/.ssh/${X}",
            "~/.ssh/\"q\"",
            "~/.ssh/.hidden",
            "~/.ssh/",
            "~user/.ssh/id",
        ] {
            assert!(validate_key_path(bad, home).is_err(), "{bad}");
        }
    }

    #[test]
    fn splits_config_lines() {
        assert_eq!(split_config_line("  # c"), None);
        assert_eq!(split_config_line(""), None);
        assert_eq!(
            split_config_line("Host a b\tc # trailing"),
            Some(("Host".into(), vec!["a".into(), "b".into(), "c".into()]))
        );
        assert_eq!(
            split_config_line("HostName=github.com"),
            Some(("HostName".into(), vec!["github.com".into()]))
        );
        assert_eq!(
            split_config_line(r#"Include "my dir/x" y"#),
            Some(("Include".into(), vec!["my dir/x".into(), "y".into()]))
        );
    }

    #[test]
    fn wildcard_matches() {
        assert!(wildcard_match("*", "a"));
        assert!(wildcard_match("*.conf", "x.conf"));
        assert!(!wildcard_match("*.conf", "x.conf.bak"));
        assert!(wildcard_match("a?c", "abc"));
        assert!(!wildcard_match("*", ".hidden"));
        assert!(wildcard_match(".*", ".hidden"));
    }

    #[test]
    fn parses_config_with_includes_lines_and_taken_aliases() {
        let home = temp_dir("cfg");
        let ssh = home.join(".ssh");
        std::fs::create_dir_all(ssh.join("conf.d")).unwrap();
        std::fs::create_dir_all(home.join("other")).unwrap();
        std::fs::write(
            ssh.join("config"),
            "# main\nInclude conf.d/*.conf\nHost github.com-work gh-personal *.corp !bad\n  HostName github.com\n\
             Host *\n  AddKeysToAgent yes\nMatch host foo\n  User x\nhost=gitlab\nInclude ~/other/extra\n\
             Include missing/*.conf config\nHost \"quoted-alias\" a?b -opt weird+name\n",
        )
        .unwrap();
        std::fs::write(
            ssh.join("conf.d/10-a.conf"),
            "Host inc-a\n  HostName ssh.github.com\nInclude ../config\n",
        )
        .unwrap();
        std::fs::write(ssh.join("conf.d/20-b.conf"), "\n\nHost inc-b inc-a\n").unwrap();
        std::fs::write(ssh.join("conf.d/30-c.txt"), "Host not-included\n").unwrap();
        std::fs::write(home.join("other/extra"), "Host tilde-inc\n").unwrap();
        let ctx = test_ctx(&home);
        let p = parse_config(&ctx);
        assert_eq!(
            p.files,
            vec![
                ssh.join("config"),
                ssh.join("conf.d").join("10-a.conf"),
                ssh.join("conf.d").join("20-b.conf"),
                home.join("other").join("extra"),
            ]
        );
        let hosts: Vec<(&str, PathBuf, usize)> = p
            .hosts
            .iter()
            .map(|h| (h.alias.as_str(), h.file.clone(), h.line))
            .collect();
        let main = ssh.join("config");
        assert_eq!(
            hosts,
            vec![
                ("inc-a", ssh.join("conf.d").join("10-a.conf"), 1),
                ("inc-b", ssh.join("conf.d").join("20-b.conf"), 3),
                ("github.com-work", main.clone(), 3),
                ("gh-personal", main.clone(), 3),
                ("gitlab", main.clone(), 9),
                ("tilde-inc", home.join("other").join("extra"), 1),
                ("quoted-alias", main.clone(), 12),
            ]
        );
        assert_eq!(
            p.taken,
            vec![
                "inc-a",
                "inc-b",
                "github.com-work",
                "gh-personal",
                "gitlab",
                "tilde-inc",
                "quoted-alias",
                "-opt",
                "weird+name",
            ]
        );
        assert!(p.names("gitlab") && !p.names("github.com"));
        // a missing ~/.ssh/config is still the first config file
        let empty = temp_dir("cfg-empty");
        let p = parse_config(&test_ctx(&empty));
        assert_eq!(p.files, vec![empty.join(".ssh").join("config")]);
        assert!(p.hosts.is_empty() && p.taken.is_empty());
        // depth limit: a chain through distinct files terminates
        for i in 0..40 {
            std::fs::write(
                ssh.join(format!("d{i}")),
                format!("Host deep{i}\nInclude d{}\n", i + 1),
            )
            .unwrap();
        }
        let mut deep = test_ctx(&home);
        deep.config = ssh.join("d0");
        assert_eq!(parse_config(&deep).hosts.len(), MAX_INCLUDE_DEPTH + 1);
        let _ = std::fs::remove_dir_all(&home);
        let _ = std::fs::remove_dir_all(&empty);
    }

    #[test]
    fn parses_ssh_g_output() {
        let home = Path::new("/home/u");
        let out = "host gh-work\nuser git\nhostname ssh.github.com\nport 443\n\
                   identityfile ~/.ssh/id_work\nidentityfile /abs/key\nidentityfile ~/.ssh/id_work\n\
                   identityfile %d/.ssh/id_%r_%h_%n%%\n\
                   userknownhostsfile ~/.ssh/known_hosts /etc/kh2\n";
        let r = parse_ssh_g(out, "gh-work", home);
        assert_eq!(r.hostname, "ssh.github.com");
        assert_eq!(r.port, 443);
        assert_eq!(
            r.identity_files,
            vec![
                ps(&home.join(".ssh/id_work")),
                "/abs/key".to_string(),
                "/home/u/.ssh/id_git_ssh.github.com_gh-work%".to_string(),
            ]
        );
        assert_eq!(
            r.known_hosts,
            vec![ps(&home.join(".ssh/known_hosts")), "/etc/kh2".to_string()]
        );
        assert_eq!(parse_ssh_g("hostname x\nport nope\n", "x", home).port, 22);
        assert!(is_github_host("SSH.GitHub.com"));
        assert!(!is_github_host("gitlab.com"));
    }

    /// Real `ssh -G -F <fake config>`: local only, no network, no key files touched.
    #[test]
    fn resolves_hosts_with_real_ssh() {
        let home = temp_dir("sshg");
        let ctx = test_ctx(&home);
        let Some(ssh) = ctx.ssh.clone() else {
            return;
        };
        std::fs::create_dir_all(&ctx.ssh_dir).unwrap();
        std::fs::write(ctx.ssh_dir.join("id_fake"), "not a key").unwrap();
        std::fs::write(
            &ctx.config,
            "Host gh-fake\n  HostName github.com\n  IdentityFile ~/.ssh/id_fake\n  IdentityFile ~/.ssh/id_missing\n  IdentitiesOnly yes\n\
             Host gh-443\n  HostName ssh.github.com\n  Port 443\n\
             Host other-fake\n  HostName example.invalid\n",
        )
        .unwrap();
        let r = resolve_alias(&ctx, &ssh, "gh-fake").unwrap();
        assert_eq!((r.hostname.as_str(), r.port), ("github.com", 22));
        // Windows OpenSSH may expand `~` itself (to the real profile), so only Unix
        // checks the expansion against the throwaway home.
        #[cfg(unix)]
        assert_eq!(
            r.existing_identity_files(),
            vec![ps(&ctx.ssh_dir.join("id_fake"))]
        );
        let parsed = parse_config(&ctx);
        let gh: Vec<(String, Option<Source>, u16)> = github_hosts(&ctx, &ssh, &parsed)
            .into_iter()
            .map(|(a, s, r)| (a, s, r.port))
            .collect();
        let src = |line| {
            Some(Source {
                file: ps(&ctx.config),
                line,
            })
        };
        assert_eq!(
            gh,
            vec![
                ("gh-fake".to_string(), src(1), 22),
                ("gh-443".to_string(), src(6), 443),
                ("github.com".to_string(), None, 22),
            ]
        );
        assert!(find_host(&ctx, "gh-443").is_ok());
        assert!(find_host(&ctx, "other-fake").is_err());
        assert!(find_host(&ctx, "nope").is_err());
        assert!(find_host(&ctx, "-oX").is_err());
        assert_eq!(find_host(&ctx, "github.com").unwrap().0, None);
        // a Host block naming github.com replaces the implicit entry
        std::fs::write(&ctx.config, "Host github.com\n  User git\n").unwrap();
        let parsed = parse_config(&ctx);
        let gh = github_hosts(&ctx, &ssh, &parsed);
        assert_eq!(gh.len(), 1);
        assert_eq!(gh[0].1, src(1));
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn classifies_probe_output() {
        let ok = classify_probe(
            "Warning: Permanently added 'github.com' (ED25519) to the list of known hosts.\r\nHi a-b! You've successfully authenticated, but GitHub does not provide shell access.\r\n",
            false,
        );
        assert_eq!(
            (ok.status, ok.login.as_deref()),
            (HostStatus::Ok, Some("a-b"))
        );
        assert_eq!(ok.message, None);

        let denied = classify_probe("git@github.com: Permission denied (publickey).\n", false);
        assert_eq!(denied.status, HostStatus::Denied);
        assert_eq!(
            denied.message.as_deref(),
            Some("git@github.com: Permission denied (publickey).")
        );

        let perms = "@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@\n\
            @         WARNING: UNPROTECTED PRIVATE KEY FILE!          @\n\
            @@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@\n\
            Permissions 0644 for '/home/u/.ssh/id work' are too open.\n\
            It is required that your private key files are NOT accessible by others.\n\
            This private key will be ignored.\n\
            Load key \"/home/u/.ssh/id work\": bad permissions\n\
            git@github.com: Permission denied (publickey).\n";
        let b = classify_probe(perms, false);
        assert_eq!(b.status, HostStatus::BadPerms);
        assert_eq!(
            b.bad_key,
            Some(BadKey {
                path: "/home/u/.ssh/id work".into(),
                mode: "644".into()
            })
        );
        let win = classify_probe(
            "Permissions for 'C:\\Users\\u/.ssh/id_x' are too open.\r\nLoad key \"C:\\Users\\u/.ssh/id_x\": bad permissions\r\n",
            false,
        );
        assert_eq!(win.status, HostStatus::BadPerms);
        assert_eq!(
            win.bad_key,
            Some(BadKey {
                path: "C:\\Users\\u/.ssh/id_x".into(),
                mode: String::new()
            })
        );
        let load_only = classify_probe("Load key \"/k/id\": bad permissions\n", false);
        assert_eq!(load_only.bad_key.map(|k| k.path), Some("/k/id".to_string()));
        // a working second key wins over a refused one
        assert_eq!(
            classify_probe(
                &format!("{perms}Hi octocat! You've successfully authenticated, but…\n"),
                false
            )
            .status,
            HostStatus::Ok
        );

        assert_eq!(
            classify_probe("No ED25519 host key is known for github.com and you have requested strict checking.\nHost key verification failed.", false).status,
            HostStatus::UnknownHostKey
        );
        assert_eq!(
            classify_probe("WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!", false).status,
            HostStatus::Hostkey
        );
        for t in [
            "ssh: connect to host github.com port 22: Connection timed out\n",
            "ssh: connect to host github.com port 22: Operation timed out\n",
            "ssh: connect to host github.com port 22: Connection refused\n",
        ] {
            let p = classify_probe(t, false);
            assert_eq!(p.status, HostStatus::Timeout, "{t}");
            assert_eq!(p.message.as_deref(), Some(t.trim()));
        }
        let own = classify_probe("", true);
        assert_eq!((own.status, own.message), (HostStatus::Timeout, None));
        for u in [
            "ssh: Could not resolve hostname github.com: nodename nor servname provided, or not known\n",
            "ssh: connect to host github.com port 22: Network is unreachable\n",
            "ssh: connect to host github.com port 22: No route to host\n",
            "kex_exchange_identification: Connection closed by remote host\n",
        ] {
            assert_eq!(classify_probe(u, false).status, HostStatus::Unreachable, "{u}");
        }
        let e = classify_probe(
            "Load key \"/x/id_k\": invalid format\nsomething odd\n",
            false,
        );
        assert_eq!(
            (e.status, e.message.as_deref()),
            (HostStatus::Error, Some("something odd"))
        );
        assert_eq!(
            classify_probe("Hi there! weird banner\n", false).status,
            HostStatus::Error
        );
        assert_eq!(classify_probe("", false).message, None);
    }

    #[test]
    fn serializes_contract_shapes() {
        let h = SshHost {
            alias: "gh".into(),
            hostname: GITHUB.into(),
            port: 22,
            identity_files: vec![],
            source: Some(Source {
                file: "/c".into(),
                line: 3,
            }),
            status: HostStatus::BadPerms,
            login: None,
            message: None,
            bad_key: Some(BadKey {
                path: "/k".into(),
                mode: "644".into(),
            }),
        };
        let j = serde_json::to_value(&h).unwrap();
        assert_eq!(j["status"], "badPerms");
        assert_eq!(j["identityFiles"], serde_json::json!([]));
        assert_eq!(j["badKey"]["mode"], "644");
        assert_eq!(j["source"]["line"], 3);
        let req: AddRequest = serde_json::from_value(serde_json::json!({
            "alias": "a", "mode": "existing", "keyPath": "~/.ssh/a", "passphrase": "", "configFile": "/c"
        }))
        .unwrap();
        assert_eq!(req.mode, KeyMode::Existing);
        assert_eq!(serde_json::to_value(RemoteKind::Https).unwrap(), "https");
    }

    #[test]
    fn appends_host_block_text() {
        let b = host_block("gh-work", "~/.ssh/id_work");
        assert_eq!(
            b,
            "Host gh-work\n  HostName github.com\n  User git\n  IdentityFile ~/.ssh/id_work\n  IdentitiesOnly yes\n"
        );
        assert_eq!(append_block_text("", &b), b);
        assert_eq!(
            append_block_text("Host a\n  User x", &b),
            format!("Host a\n  User x\n\n{b}")
        );
        assert_eq!(append_block_text("Host a\n", &b), format!("Host a\n\n{b}"));
        assert_eq!(
            append_block_text("Host a\n\n", &b),
            format!("Host a\n\n{b}")
        );
        assert_eq!(
            append_block_text("Host a\r\n\r\n", &b),
            format!("Host a\r\n\r\n{b}")
        );
        assert_eq!(
            append_block_text("Host a\r\n", &b),
            format!("Host a\r\n\n{b}")
        );
        assert_eq!(append_block_text("\n", &b), format!("\n{b}"));
    }

    #[test]
    fn appends_host_block_to_files() {
        let home = temp_dir("append");
        let ssh = home.join(".ssh");
        let cfg = ssh.join("config");
        let b = host_block("gh", "~/.ssh/id");
        // new ~/.ssh (0700) and new config (0600)
        append_host_block(&cfg, &b).unwrap();
        assert_eq!(std::fs::read_to_string(&cfg).unwrap(), b);
        #[cfg(unix)]
        {
            assert_eq!(mode(&ssh), 0o700);
            assert_eq!(mode(&cfg), 0o600);
            // an existing file keeps its mode
            set_mode(&cfg, 0o644).unwrap();
        }
        append_host_block(&cfg, &host_block("gh2", "/k/id2")).unwrap();
        let text = std::fs::read_to_string(&cfg).unwrap();
        assert_eq!(text, format!("{b}\n{}", host_block("gh2", "/k/id2")));
        #[cfg(unix)]
        assert_eq!(mode(&cfg), 0o644);
        // no temp files left behind
        let names: Vec<String> = std::fs::read_dir(&ssh)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(names, vec!["config"]);
        // a symlinked config is written through, not replaced
        #[cfg(unix)]
        {
            let real = home.join("dotfiles-config");
            std::fs::write(&real, "Host x\n").unwrap();
            let link = home.join("link-config");
            std::os::unix::fs::symlink(&real, &link).unwrap();
            append_host_block(&link, &b).unwrap();
            assert!(std::fs::symlink_metadata(&link)
                .unwrap()
                .file_type()
                .is_symlink());
            assert_eq!(
                std::fs::read_to_string(&real).unwrap(),
                format!("Host x\n\n{b}")
            );
        }
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn sets_port_443_in_one_block() {
        // existing HostName / Port (any case, `=` form), other blocks untouched
        let text = "Host a\n  HostName github.com\n  port=22\n\nHost gh\n    hostname github.com\n    User git\n    PORT 22\nHost other\n  HostName github.com\n  Port 22\n";
        assert_eq!(
            set_port_443(text, 5, "gh").unwrap(),
            "Host a\n  HostName github.com\n  port=22\n\nHost gh\n    HostName ssh.github.com\n    User git\n    Port 443\nHost other\n  HostName github.com\n  Port 22\n"
        );
        // missing lines are inserted after the Host line with the block's indentation;
        // the block ends at Match
        let text = "Host gh\n\tUser git\n\tIdentityFile ~/.ssh/id\nMatch host y\n  Port 22\n";
        assert_eq!(
            set_port_443(text, 1, "gh").unwrap(),
            "Host gh\n\tHostName ssh.github.com\n\tPort 443\n\tUser git\n\tIdentityFile ~/.ssh/id\nMatch host y\n  Port 22\n"
        );
        // only HostName present: Port inserted after the Host line
        let text = "# c\nHost gh\n  HostName github.com\n";
        assert_eq!(
            set_port_443(text, 2, "gh").unwrap(),
            "# c\nHost gh\n  Port 443\n  HostName ssh.github.com\n"
        );
        // empty block at end of file without newline; CRLF kept
        assert_eq!(
            set_port_443("Host gh", 1, "gh").unwrap(),
            "Host gh\n  HostName ssh.github.com\n  Port 443\n"
        );
        assert_eq!(
            set_port_443("Host gh\r\n  User git\r\n", 1, "gh").unwrap(),
            "Host gh\r\n  HostName ssh.github.com\r\n  Port 443\r\n  User git\r\n"
        );
        // the line must still be that Host
        assert!(set_port_443("Host other\n", 1, "gh").is_err());
        assert!(set_port_443("Host gh\n", 2, "gh").is_err());
        assert!(set_port_443("Host gh\n", 0, "gh").is_err());
        // a block shared with other aliases or patterns is refused
        assert!(set_port_443("Host x gh\n  User git\n", 1, "gh").is_err());
        assert!(set_port_443("Host gh *.corp\n", 1, "gh").is_err());
    }

    #[test]
    fn generates_keys() {
        use ssh_key::{PrivateKey, PublicKey};
        let dir = temp_dir("keygen");
        // plain, in a directory that doesn't exist yet
        let plain = dir.join("sub").join("id_plain");
        let public = generate_key(&plain, "gh@host", "").unwrap();
        let k = PrivateKey::from_openssh(std::fs::read_to_string(&plain).unwrap()).unwrap();
        assert!(!k.is_encrypted());
        assert_eq!(k.algorithm(), ssh_key::Algorithm::Ed25519);
        let pub_text = std::fs::read_to_string(dir.join("sub").join("id_plain.pub")).unwrap();
        assert_eq!(pub_text, format!("{public}\n"));
        assert!(public.starts_with("ssh-ed25519 ") && public.ends_with(" gh@host"));
        let p = PublicKey::from_openssh(&public).unwrap();
        assert_eq!(p.key_data(), k.public_key().key_data());
        assert_eq!(read_public_key(&plain).unwrap(), public);
        #[cfg(unix)]
        {
            assert_eq!(mode(&plain), 0o600);
            assert_eq!(mode(&dir.join("sub").join("id_plain.pub")), 0o644);
            assert_eq!(mode(&dir.join("sub")), 0o700);
        }
        // encrypted: needs the passphrase
        let enc = dir.join("id_enc");
        let public = generate_key(&enc, "gh", "correct horse").unwrap();
        let k = PrivateKey::from_openssh(std::fs::read_to_string(&enc).unwrap()).unwrap();
        assert!(k.is_encrypted());
        assert!(k.decrypt("wrong").is_err());
        let d = k.decrypt("correct horse").unwrap();
        assert_eq!(
            PublicKey::from_openssh(&public).unwrap().key_data(),
            d.public_key().key_data()
        );
        // never overwrites, and leaves existing files untouched
        std::fs::write(dir.join("id_taken"), "x").unwrap();
        assert!(generate_key(&dir.join("id_taken"), "c", "")
            .unwrap_err()
            .starts_with("KEY_EXISTS: "));
        assert_eq!(std::fs::read_to_string(dir.join("id_taken")).unwrap(), "x");
        std::fs::write(dir.join("id_half.pub"), "y").unwrap();
        assert!(generate_key(&dir.join("id_half"), "c", "").is_err());
        assert!(!dir.join("id_half").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn checks_public_keys() {
        assert!(looks_like_public_key("ssh-ed25519 AAAAC3Nza+/= me@x"));
        assert!(looks_like_public_key("sk-ssh-ed25519@openssh.com AAAA"));
        // a private key's first line (built, so the repository's private-key hook doesn't flag the test)
        let private_header = format!("-----BEGIN OPENSSH {} KEY-----", "PRIVATE");
        assert!(!looks_like_public_key(&private_header));
        assert!(!looks_like_public_key("ssh-ed25519"));
        assert!(!looks_like_public_key("ssh-ed25519 not*base64"));
        assert!(!looks_like_public_key("foo AAAA"));
        let dir = temp_dir("pubkey");
        std::fs::write(dir.join("id.pub"), "garbage\n").unwrap();
        assert!(read_public_key(&dir.join("id")).is_err());
        std::fs::write(
            dir.join("big.pub"),
            "ssh-ed25519 ".to_string() + &"A".repeat(20_000),
        )
        .unwrap();
        assert!(read_public_key(&dir.join("big")).is_err());
        assert!(read_public_key(&dir.join("none")).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn lists_spare_keys() {
        let dir = temp_dir("spare");
        for f in [
            "id_a",
            "id_a.pub",
            "id_b.pub",
            "id_used",
            "id_used.pub",
            "config",
            "config.pub",
            "known_hosts",
        ] {
            std::fs::write(dir.join(f), "x").unwrap();
        }
        std::fs::create_dir_all(dir.join("id_dir")).unwrap();
        std::fs::write(dir.join("id_dir.pub"), "x").unwrap();
        let used = vec![ps(&dir.join("id_used"))];
        assert_eq!(spare_keys(&dir, &used), vec![ps(&dir.join("id_a"))]);
        assert_eq!(
            spare_keys(&dir, &[]),
            vec![ps(&dir.join("id_a")), ps(&dir.join("id_used"))]
        );
        assert!(spare_keys(&dir.join("missing"), &[]).is_empty());
        let host = |status, files: &[&str]| SshHost {
            alias: "a".into(),
            hostname: GITHUB.into(),
            port: 22,
            identity_files: files.iter().map(|s| s.to_string()).collect(),
            source: None,
            status,
            login: None,
            message: None,
            bad_key: None,
        };
        assert_eq!(
            ok_identity_files(&[
                host(HostStatus::Ok, &["/k1"]),
                host(HostStatus::Denied, &["/k2"])
            ]),
            vec!["/k1"]
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn add_req(alias: &str, mode: KeyMode, key: &str, cfg: &Path) -> AddRequest {
        AddRequest {
            alias: alias.into(),
            mode,
            key_path: key.into(),
            passphrase: String::new(),
            config_file: ps(cfg),
        }
    }

    #[test]
    fn plans_and_executes_add() {
        let home = temp_dir("add");
        let ctx = test_ctx(&home);
        std::fs::create_dir_all(ctx.ssh_dir.join("conf.d")).unwrap();
        std::fs::write(
            &ctx.config,
            "Include conf.d/*\nHost taken\n  HostName github.com",
        )
        .unwrap();
        let inc = ctx.ssh_dir.join("conf.d").join("work");
        std::fs::write(&inc, "Host Work2\n").unwrap();
        std::fs::write(ctx.ssh_dir.join("id_old"), "x").unwrap();
        std::fs::write(ctx.ssh_dir.join("id_old.pub"), "ssh-ed25519 AAAA old\n").unwrap();
        let parsed = parse_config(&ctx);
        let none = Vec::new;
        let cfg = ctx.config.clone();
        // rejections, with the field codes of the contract
        std::fs::write(ctx.ssh_dir.join("id_halfpub.pub"), "x").unwrap();
        for (req, code) in [
            (
                add_req("taken", KeyMode::New, "~/.ssh/id_n", &cfg),
                ALIAS_TAKEN,
            ),
            (
                add_req("work2", KeyMode::New, "~/.ssh/id_n", &cfg),
                ALIAS_TAKEN,
            ),
            (
                add_req("github.com", KeyMode::New, "~/.ssh/id_n", &cfg),
                ALIAS_TAKEN,
            ),
            (
                add_req("bad alias", KeyMode::New, "~/.ssh/id_n", &cfg),
                ALIAS_INVALID,
            ),
            (
                add_req("-x", KeyMode::New, "~/.ssh/id_n", &cfg),
                ALIAS_INVALID,
            ),
            (add_req("gh", KeyMode::New, "id_n", &cfg), KEY_INVALID),
            (
                add_req("gh", KeyMode::New, "~/.ssh/../id_n", &cfg),
                KEY_INVALID,
            ),
            (
                add_req("gh", KeyMode::New, "~/.ssh/known_hosts", &cfg),
                KEY_INVALID,
            ),
            (
                add_req("gh", KeyMode::New, "~/.ssh/id_old", &cfg),
                KEY_EXISTS,
            ),
            (
                add_req("gh", KeyMode::New, "~/.ssh/id_halfpub", &cfg),
                KEY_EXISTS,
            ),
            (
                add_req("gh", KeyMode::New, "~/.ssh/id_n", &home.join("x")),
                CONFIG_INVALID,
            ),
            (
                add_req("gh", KeyMode::Existing, "~/.ssh/id_old", &cfg),
                KEY_INVALID,
            ),
            (
                add_req("gh", KeyMode::Existing, "~/.ssh/id_none", &cfg),
                KEY_INVALID,
            ),
        ] {
            let err = plan_add(&ctx, &parsed, &req, none).unwrap_err();
            assert!(
                err.starts_with(&format!("{code}: ")),
                "{} {}: {err}",
                req.alias,
                req.key_path
            );
        }
        // other failures are plain errors
        let mut long = add_req("gh", KeyMode::New, "~/.ssh/id_n", &cfg);
        long.passphrase = "x".repeat(MAX_PASSPHRASE + 1);
        let err = plan_add(&ctx, &parsed, &long, none).unwrap_err();
        assert!(!err.contains(": "), "{err}");
        // existing spare key, written to the included file
        let spare = || spare_keys(&ctx.ssh_dir, &[]);
        let req = add_req("gh-old", KeyMode::Existing, "~/.ssh/id_old", &inc);
        let plan = plan_add(&ctx, &parsed, &req, spare).unwrap();
        assert_eq!(plan.config_file, inc);
        assert_eq!(execute_add(&plan, "", "c").unwrap(), "ssh-ed25519 AAAA old");
        assert_eq!(
            std::fs::read_to_string(&inc).unwrap(),
            format!("Host Work2\n\n{}", host_block("gh-old", "~/.ssh/id_old"))
        );
        // new key into the main config
        let req = add_req("gh-new", KeyMode::New, "~/.ssh/keys/id_new", &cfg);
        let plan = plan_add(&ctx, &parsed, &req, none).unwrap();
        let public = execute_add(&plan, "", "gh-new@box").unwrap();
        assert!(public.ends_with(" gh-new@box"));
        assert!(ctx.ssh_dir.join("keys").join("id_new").is_file());
        assert_eq!(
            std::fs::read_to_string(&cfg).unwrap(),
            format!(
                "Include conf.d/*\nHost taken\n  HostName github.com\n\n{}",
                host_block("gh-new", "~/.ssh/keys/id_new")
            )
        );
        // a failed append removes the key it just generated
        let blocker = home.join("blocked");
        std::fs::create_dir_all(blocker.join("config")).unwrap();
        let plan = AddPlan {
            alias: "gh-fail".into(),
            mode: KeyMode::New,
            key_given: "~/.ssh/id_fail".into(),
            key_path: ctx.ssh_dir.join("id_fail"),
            config_file: blocker.join("config"),
        };
        assert!(execute_add(&plan, "", "c").is_err());
        assert!(!ctx.ssh_dir.join("id_fail").exists());
        assert!(!ctx.ssh_dir.join("id_fail.pub").exists());
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn adds_port_443_known_hosts() {
        use ssh_key::rand_core::OsRng;
        let Some(keygen) = openssh_tool("ssh-keygen") else {
            return;
        };
        let dir = temp_dir("kh");
        let kh = dir.join("known_hosts");
        let k = ssh_key::PrivateKey::random(&mut OsRng, ssh_key::Algorithm::Ed25519).unwrap();
        let line = k.public_key().to_openssh().unwrap();
        let mut f = line.split_whitespace();
        let (kind, key) = (f.next().unwrap(), f.next().unwrap());
        // no file / no github.com entry: nothing happens
        ensure_port_443_known(&keygen, &kh).unwrap();
        assert!(!kh.exists());
        std::fs::write(&kh, format!("gitlab.com {kind} {key}")).unwrap();
        ensure_port_443_known(&keygen, &kh).unwrap();
        assert_eq!(
            std::fs::read_to_string(&kh).unwrap(),
            format!("gitlab.com {kind} {key}")
        );
        // a hashed github.com entry is copied once
        std::fs::write(&kh, format!("github.com {kind} {key}\n")).unwrap();
        let o = Command::new(&keygen)
            .arg("-H")
            .arg("-f")
            .arg(&kh)
            .output()
            .unwrap();
        assert!(o.status.success());
        let _ = std::fs::remove_file(dir.join("known_hosts.old"));
        let hashed = std::fs::read_to_string(&kh).unwrap();
        assert!(hashed.starts_with("|1|"), "{hashed}");
        ensure_port_443_known(&keygen, &kh).unwrap();
        ensure_port_443_known(&keygen, &kh).unwrap();
        assert_eq!(
            std::fs::read_to_string(&kh).unwrap(),
            format!("{hashed}[ssh.github.com]:443 {kind} {key}\n")
        );
        assert!(keygen_find(&keygen, &kh, "[ssh.github.com]:443").is_some());
        // a revoked key is not copied
        let text = format!("github.com {kind} {key}\n@revoked * {kind} {key}\n");
        std::fs::write(&kh, &text).unwrap();
        ensure_port_443_known(&keygen, &kh).unwrap();
        assert_eq!(std::fs::read_to_string(&kh).unwrap(), text);
        assert_eq!(
            revoked_keys(&text),
            vec![(kind.to_string(), key.to_string())]
        );
        assert_eq!(
            known_host_keys(&format!("# Host github.com found: line 1\n@revoked * {kind} {key}\ngithub.com {kind} {key}\ngithub.com {kind} {key}\nbad line\n")),
            vec![(kind.to_string(), key.to_string())]
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn parses_and_rewrites_remote_urls() {
        let p = |u: &str| parse_url(u);
        let gh = |o: &str, r: &str, g: bool| Some((o.to_string(), r.to_string(), g));
        assert_eq!(
            p("git@github.com:Owner/repo.git"),
            ParsedUrl {
                kind: RemoteKind::Ssh,
                host: Some("github.com".into()),
                path: gh("Owner", "repo", true)
            }
        );
        assert_eq!(p("gh-work:o/r").host.as_deref(), Some("gh-work"));
        assert_eq!(p("git@gh-work:/o/r/").path, gh("o", "r", false));
        let s = p("ssh://git@ssh.github.com:443/o/r.git");
        assert_eq!(
            (s.kind, s.host.as_deref()),
            (RemoteKind::Ssh, Some("ssh.github.com"))
        );
        assert_eq!(s.path, gh("o", "r", true));
        assert_eq!(p("git+ssh://git@github.com/o/r").kind, RemoteKind::Ssh);
        let h = p("https://user:tok@github.com/o/r.git");
        assert_eq!(
            (h.kind, h.host.as_deref()),
            (RemoteKind::Https, Some("github.com"))
        );
        assert_eq!(h.path, gh("o", "r", true));
        assert_eq!(p("http://github.com/o/r").kind, RemoteKind::Other);
        assert_eq!(p("git://github.com/o/r").kind, RemoteKind::Other);
        assert_eq!(p("/local/path/repo").kind, RemoteKind::Other);
        assert_eq!(p("C:/x/y").kind, RemoteKind::Other);
        assert_eq!(p("file:///x/y/z").kind, RemoteKind::Other);
        assert_eq!(p("git@github.com:onlyowner").path, None);
        assert_eq!(p("git@github.com:o/r/extra").path, None);
        assert_eq!(p("git@github.com:-o/r").path, None);
        assert_eq!(p("git@github.com:o/..").path, None);

        // GitHub decisions without ssh: only github.com / ssh.github.com hosts
        let home = temp_dir("rewrite");
        let mut ctx = test_ctx(&home);
        ctx.ssh = None;
        let mut g = GithubHosts::new(&ctx);
        let rw = |u: &str, g: &mut GithubHosts| rewrite_url(u, "gh-work", g);
        assert_eq!(
            rw("git@github.com:o/r.git", &mut g).as_deref(),
            Some("git@gh-work:o/r.git")
        );
        assert_eq!(
            rw("git@github.com:o/r", &mut g).as_deref(),
            Some("git@gh-work:o/r")
        );
        assert_eq!(
            rw("ssh://git@ssh.github.com:443/o/r.git", &mut g).as_deref(),
            Some("git@gh-work:o/r.git")
        );
        assert_eq!(
            rw("https://github.com/o/r", &mut g).as_deref(),
            Some("git@gh-work:o/r")
        );
        assert_eq!(
            rw("https://GitHub.com/o/r.git", &mut g).as_deref(),
            Some("git@gh-work:o/r.git")
        );
        for other in [
            "https://gitlab.com/o/r.git",
            "git@gitlab.com:o/r.git",
            "git@unknown-alias:o/r.git",
            "https://github.com/o",
            "/local/repo",
        ] {
            assert_eq!(rw(other, &mut g), None, "{other}");
        }
        assert_eq!(
            display_url("https://u:tok@github.com/o/r"),
            "https://***@github.com/o/r"
        );
        assert_eq!(
            display_url("https://tok@github.com/o/r"),
            "https://***@github.com/o/r"
        );
        assert_eq!(
            display_url("ssh://git@github.com/o/r"),
            "ssh://git@github.com/o/r"
        );
        assert_eq!(display_url("git@github.com:o/r"), "git@github.com:o/r");
        assert_eq!(exact_value_regex("git@a.b:o/r+x"), r"^git@a\.b:o/r\+x$");
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn maps_github_pages_and_agent_state() {
        assert_eq!(
            github_page_url("login").unwrap(),
            "https://github.com/login"
        );
        assert_eq!(
            github_page_url("sshNew").unwrap(),
            "https://github.com/settings/ssh/new"
        );
        assert_eq!(
            github_page_url("sshKeys").unwrap(),
            "https://github.com/settings/keys"
        );
        assert!(github_page_url("fingerprints")
            .unwrap()
            .starts_with("https://docs.github.com/"));
        assert!(github_page_url("https://evil.example").is_err());
        assert_eq!(
            parse_sc_state("SERVICE_NAME: ssh-agent\r\n        TYPE               : 10  WIN32_OWN_PROCESS\r\n        STATE              : 4  RUNNING\r\n"),
            Some("running")
        );
        assert_eq!(
            parse_sc_state("        STATE              : 1  STOPPED\n"),
            Some("stopped")
        );
        assert_eq!(
            parse_sc_state("[SC] EnumQueryServicesStatus:OpenService FAILED 1060:\n"),
            None
        );
        #[cfg(not(windows))]
        {
            assert_eq!(agent_state(), "n/a");
            assert!(start_agent().is_err());
        }
    }

    #[test]
    fn removes_host_block_safely() {
        let cfg = "Host gh-a\n  HostName github.com\n  IdentityFile ~/.ssh/id_a\n\nHost gh-b\n  HostName github.com\n  IdentityFile ~/.ssh/id_b\n";
        assert_eq!(
            remove_host_block(cfg, 5, "gh-b").unwrap(),
            "Host gh-a\n  HostName github.com\n  IdentityFile ~/.ssh/id_a\n"
        );
        assert_eq!(
            remove_host_block(cfg, 1, "gh-a").unwrap(),
            "Host gh-b\n  HostName github.com\n  IdentityFile ~/.ssh/id_b\n"
        );
        // Removing the sole block leaves an empty config.
        let single = "Host gh-only\n  HostName github.com\n";
        assert_eq!(remove_host_block(single, 1, "gh-only").unwrap(), "");
        // Multi-pattern Host lines are refused.
        let shared = "Host gh-a gh-b\n  HostName github.com\n";
        assert!(remove_host_block(shared, 1, "gh-a").is_err());
        assert!(remove_host_block(single, 1, "other").is_err());
    }

    #[test]
    fn trusts_pinned_github_host_keys_without_duplicating_or_adding_revoked() {
        let home = temp_dir("trust-gh");
        let known = home.join(".ssh").join("known_hosts");
        let keygen = openssh_tool("ssh-keygen");
        ensure_github_host_keys(keygen.as_deref(), &known).unwrap();
        let first = std::fs::read_to_string(&known).unwrap();
        assert!(first.contains("github.com ssh-ed25519 "));
        assert!(first.contains("[ssh.github.com]:443 ssh-ed25519 "));
        // Idempotent on second call.
        ensure_github_host_keys(keygen.as_deref(), &known).unwrap();
        assert_eq!(std::fs::read_to_string(&known).unwrap(), first);

        // Respects @revoked lines.
        let revoked_home = temp_dir("trust-gh-revoked");
        let revoked_known = revoked_home.join(".ssh").join("known_hosts");
        std::fs::create_dir_all(revoked_known.parent().unwrap()).unwrap();
        std::fs::write(
            &revoked_known,
            format!(
                "@revoked * {} {}\n",
                GITHUB_HOST_KEYS[0].0, GITHUB_HOST_KEYS[0].1
            ),
        )
        .unwrap();
        ensure_github_host_keys(keygen.as_deref(), &revoked_known).unwrap();
        let text = std::fs::read_to_string(&revoked_known).unwrap();
        assert!(!text.contains("github.com ssh-ed25519 "));
        assert!(text.contains("github.com ecdsa-sha2-nistp256 "));

        let _ = std::fs::remove_dir_all(&home);
        let _ = std::fs::remove_dir_all(&revoked_home);
    }

    #[test]
    fn rewrites_clone_url_for_chosen_github_ssh_alias() {
        let home = temp_dir("clone-rewrite");
        let ctx = test_ctx(&home);
        if ctx.ssh.is_none() {
            let _ = std::fs::remove_dir_all(&home);
            return;
        }
        std::fs::create_dir_all(&ctx.ssh_dir).unwrap();
        std::fs::write(
            &ctx.config,
            "Host gh-work\n  HostName github.com\n  User git\n\nHost gh-personal\n  HostName ssh.github.com\n  Port 443\n  User git\n\nHost gitlab-corp\n  HostName gitlab.example.com\n",
        )
        .unwrap();

        assert_eq!(
            rewrite_clone_url_in(&ctx, "https://github.com/acme/service", "gh-work").unwrap(),
            "git@gh-work:acme/service.git"
        );
        assert_eq!(
            rewrite_clone_url_in(&ctx, "git@github.com:acme/service.git", "gh-personal").unwrap(),
            "git@gh-personal:acme/service.git"
        );
        assert_eq!(
            rewrite_clone_url_in(&ctx, "git@gh-work:acme/service.git", "gh-personal").unwrap(),
            "git@gh-personal:acme/service.git"
        );
        assert_eq!(
            rewrite_clone_url_in(&ctx, "acme/service", "gh-work").unwrap(),
            "git@gh-work:acme/service.git"
        );
        // Non-GitHub repository URL or non-GitHub SSH alias must be rejected.
        assert!(
            rewrite_clone_url_in(&ctx, "https://gitlab.com/acme/service.git", "gh-work").is_err()
        );
        assert!(
            rewrite_clone_url_in(&ctx, "https://github.com/acme/service.git", "gitlab-corp")
                .is_err()
        );
        let _ = std::fs::remove_dir_all(&home);
    }

    /// Detection against this machine's real ~/.ssh/config (network). Prints aliases,
    /// statuses and key *file names* only.
    #[test]
    #[ignore]
    fn smoke_detect_real_hosts() {
        let started = Instant::now();
        let r = detect(&Ctx::system().unwrap());
        for h in &r.hosts {
            let keys: Vec<String> = h
                .identity_files
                .iter()
                .filter_map(|f| {
                    Path::new(f)
                        .file_name()
                        .map(|n| n.to_string_lossy().into_owned())
                })
                .collect();
            println!(
                "{:<24} {}:{} status={:?} login={:?} msg={:?} keys={keys:?}",
                h.alias, h.hostname, h.port, h.status, h.login, h.message
            );
        }
        println!(
            "config files: {}  spare keys: {}",
            r.config_files.len(),
            r.spare_keys.len()
        );
        assert!(started.elapsed() < Duration::from_secs(15));
    }
}
