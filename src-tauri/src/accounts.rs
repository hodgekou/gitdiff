//! GitHub accounts usable from this machine and per-repository account binding
//! (see src/api/accounts.ts for the contract).
//!
//! Detection never reads private keys: it parses `~/.ssh/config` (+ `Include`) for
//! concrete host aliases, resolves each with `ssh -G` (keeps those whose HostName is
//! github.com / ssh.github.com) and asks GitHub who they are with
//! `ssh -T -o BatchMode=yes git@<alias>` ("Hi <login>! You've successfully
//! authenticated…" on stderr). Every process gets an argv array, never a shell.
//!
//! A binding lives in the repository's own git config, so terminal git honours it too:
//! `gitdiff.account` / `gitdiff.sshalias` / `gitdiff.email`, `user.name` / `user.email`
//! and `url."git@<alias>:".insteadOf` for `git@github.com:`, `https://github.com/` and
//! `ssh://git@github.com/`. git picks the *longest* matching insteadOf prefix across all
//! config files and, on a tie, the rule whose `url.<base>` section it read first — the
//! global one. So a global `url."git@github.com:".insteadOf https://github.com/` beats
//! the local generic rule for https remotes (and insteadOf is never applied twice). For
//! every github.com remote that still doesn't resolve to `git@<alias>:` after the
//! generic rules, bind adds an owner-scoped rule (`url."git@<alias>:<owner>/".insteadOf
//! <remote-url-up-to-owner>/`), which is longer and therefore wins.

use std::collections::{HashMap, HashSet};
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{mpsc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::{env, git, validate as v};

type CmdResult<T> = Result<T, String>;

// ---------------------------------------------------------------------------
// Types (src/api/accounts.ts)
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ProbeStatus {
    Ok,
    Denied,
    Hostkey,
    Unreachable,
    Error,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SshProbe {
    pub alias: String,
    pub hostname: String,
    pub identity_files: Vec<String>,
    pub login: Option<String>,
    pub status: ProbeStatus,
    pub message: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GithubAccount {
    pub login: String,
    pub aliases: Vec<String>,
    pub identity_files: Vec<String>,
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountsReport {
    pub accounts: Vec<GithubAccount>,
    pub probes: Vec<SshProbe>,
    pub ssh_config: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoBinding {
    pub login: String,
    pub alias: String,
    pub user_name: Option<String>,
    pub user_email: Option<String>,
    pub expected_email: Option<String>,
    pub ok: bool,
    pub problems: Vec<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BindRequest {
    pub login: String,
    pub alias: String,
    pub name: String,
    pub email: String,
}

/// What applying the default account did to one repository.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ApplyStatus {
    /// bound to the default account
    Applied,
    /// already bound (kept, unless `overwrite`)
    Bound,
    /// no github.com remote: nothing to bind
    NoGithub,
    /// a remote's owner is another detected account (kept as it is, unless `overwrite`),
    /// or a remote is written with another account's ssh alias (always kept as it is)
    OtherOwner,
    /// the repository has its own `user.name` / `user.email` (kept, unless `overwrite`)
    OwnIdentity,
    /// some ssh aliases did not authenticate, so "the owner is another of the user's
    /// accounts" cannot be ruled out (kept unbound, unless `overwrite`)
    Undetected,
    Error,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplyResult {
    pub repo: String,
    pub status: ApplyStatus,
    /// the other account (`Bound` / `OtherOwner`) or the error text
    pub detail: Option<String>,
}

/// Error prefix of a commit refused because the commit email doesn't match the bound account.
pub const ACCOUNT_MISMATCH: &str = "ACCOUNT_MISMATCH:";

const GITHUB: &str = "github.com";
/// The URL forms rewritten by the generic insteadOf rules.
const GITHUB_PREFIXES: [&str; 3] = [
    "git@github.com:",
    "https://github.com/",
    "ssh://git@github.com/",
];
const CACHE_TTL: Duration = Duration::from_secs(10 * 60);
/// Overall budget for all probes (they run in parallel).
const PROBE_BUDGET: Duration = Duration::from_secs(8);
/// `ssh -G` is local, but `Match exec` in the user's config could hang.
const RESOLVE_TIMEOUT: Duration = Duration::from_secs(4);
/// At most this many config hosts are resolved with `ssh -G`.
const MAX_CANDIDATES: usize = 64;
/// Like OpenSSH's READCONF_MAX_DEPTH.
const MAX_INCLUDE_DEPTH: usize = 16;
const MAX_CONFIG_BYTES: u64 = 1024 * 1024;

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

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

fn validate_name(s: &str) -> Result<String, String> {
    let t = s.trim();
    if t.is_empty() {
        return Err("用户名不能为空".into());
    }
    if t.chars().count() > 200 {
        return Err("用户名太长（最多 200 个字符）".into());
    }
    if t.chars().any(|c| c.is_control()) || t.starts_with('-') || t.contains(['<', '>']) {
        return Err(format!("非法的用户名：{t}"));
    }
    Ok(t.to_string())
}

fn validate_email(s: &str) -> Result<String, String> {
    let t = s.trim();
    let bad = || Err(format!("非法的邮箱：{t}"));
    if t.is_empty() || t.len() > 254 || t.starts_with('-') {
        return bad();
    }
    if t.chars()
        .any(|c| c.is_control() || c.is_whitespace() || matches!(c, '<' | '>' | ',' | ';'))
    {
        return bad();
    }
    let Some((local, domain)) = t.split_once('@') else {
        return bad();
    };
    let domain_ok = domain.contains('.')
        && !domain.contains('@')
        && !domain.starts_with(['.', '-'])
        && !domain.ends_with('.')
        && !domain.contains("..");
    if local.is_empty() || !domain_ok {
        return bad();
    }
    Ok(t.to_string())
}

// ---------------------------------------------------------------------------
// ssh config parsing
// ---------------------------------------------------------------------------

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

/// `Host` token that names one concrete host we can use: no patterns, no negation.
fn is_concrete_alias(token: &str) -> bool {
    !token.contains(['*', '?']) && !token.starts_with('!') && valid_alias(token)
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
fn include_targets(arg: &str, ssh_dir: &Path, home: Option<&Path>) -> Vec<PathBuf> {
    let path = if let Some(rest) = arg.strip_prefix("~/").or(arg.strip_prefix("~\\")) {
        match home {
            Some(h) => h.join(rest),
            None => return Vec::new(),
        }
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

fn collect_hosts(
    file: &Path,
    ssh_dir: &Path,
    home: Option<&Path>,
    depth: usize,
    visited: &mut HashSet<PathBuf>,
    out: &mut Vec<String>,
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
    for line in text.lines() {
        let Some((kw, args)) = split_config_line(line) else {
            continue;
        };
        if kw.eq_ignore_ascii_case("host") {
            for a in args {
                if is_concrete_alias(&a) && !out.contains(&a) {
                    out.push(a);
                }
            }
        } else if kw.eq_ignore_ascii_case("include") {
            for a in args {
                for t in include_targets(&a, ssh_dir, home) {
                    collect_hosts(&t, ssh_dir, home, depth + 1, visited, out);
                }
            }
        }
    }
}

/// Concrete `Host` aliases in `config` and the files it includes, in order, de-duplicated.
pub fn config_hosts(config: &Path, ssh_dir: &Path, home: Option<&Path>) -> Vec<String> {
    let mut out = Vec::new();
    collect_hosts(config, ssh_dir, home, 0, &mut HashSet::new(), &mut out);
    out
}

/// Config hosts plus `github.com` itself (always probed), capped.
fn candidate_aliases(hosts: Vec<String>) -> Vec<String> {
    let mut out: Vec<String> = hosts.into_iter().take(MAX_CANDIDATES).collect();
    if !out.iter().any(|h| h.eq_ignore_ascii_case(GITHUB)) {
        out.push(GITHUB.to_string());
    }
    out
}

// ---------------------------------------------------------------------------
// ssh -G / ssh -T
// ---------------------------------------------------------------------------

#[derive(Debug, Default, PartialEq, Eq)]
struct Resolved {
    hostname: String,
    identity_files: Vec<String>,
}

fn is_github_host(h: &str) -> bool {
    h.eq_ignore_ascii_case(GITHUB) || h.eq_ignore_ascii_case("ssh.github.com")
}

fn expand_tilde(p: &str, home: Option<&Path>) -> String {
    match (p.strip_prefix("~/").or(p.strip_prefix("~\\")), home) {
        (Some(rest), Some(h)) => h.join(rest).to_string_lossy().into_owned(),
        _ => p.to_string(),
    }
}

/// `ssh -G` output: one `keyword value` per line, keywords lower-case.
fn parse_ssh_g(out: &str, home: Option<&Path>) -> Resolved {
    let mut r = Resolved::default();
    for line in out.lines() {
        let Some((k, val)) = line.trim().split_once(' ') else {
            continue;
        };
        let val = val.trim();
        match k.to_ascii_lowercase().as_str() {
            "hostname" => r.hostname = val.to_string(),
            "identityfile" if !val.is_empty() => {
                let p = expand_tilde(val, home);
                if !r.identity_files.contains(&p) {
                    r.identity_files.push(p);
                }
            }
            _ => {}
        }
    }
    r
}

/// Classify the result of `ssh -T git@<alias>`: (status, login, message).
fn classify_probe(stderr: &str, timed_out: bool) -> (ProbeStatus, Option<String>, Option<String>) {
    if let Some(i) = stderr.find("Hi ") {
        let rest = &stderr[i + 3..];
        if let Some(end) = rest.find('!') {
            let login = &rest[..end];
            if valid_login(login) && rest[end..].contains("successfully authenticated") {
                return (ProbeStatus::Ok, Some(login.to_string()), None);
            }
        }
    }
    if timed_out {
        return (ProbeStatus::Unreachable, None, Some("连接超时".into()));
    }
    let has = |s: &str| stderr.contains(s);
    if has("Host key verification failed")
        || has("REMOTE HOST IDENTIFICATION HAS CHANGED")
        || has("host key is known")
    {
        return (
            ProbeStatus::Hostkey,
            None,
            Some("主机密钥未确认：请先在终端里运行 ssh -T 确认 GitHub 的指纹".into()),
        );
    }
    if has("Permission denied") {
        return (
            ProbeStatus::Denied,
            None,
            Some("GitHub 拒绝了该密钥（Permission denied）".into()),
        );
    }
    if has("Could not resolve")
        || has("Connection")
        || has("Network is unreachable")
        || has("Operation timed out")
        || has("No route to host")
    {
        let line = last_line(stderr);
        return (ProbeStatus::Unreachable, None, Some(line));
    }
    let line = last_line(stderr);
    let msg = if line.is_empty() {
        "未知错误".to_string()
    } else {
        line
    };
    (ProbeStatus::Error, None, Some(msg))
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

fn home_dir() -> Option<PathBuf> {
    #[cfg(windows)]
    let h = std::env::var_os("USERPROFILE").map(PathBuf::from);
    #[cfg(not(windows))]
    let h = env::effective_var("HOME").map(PathBuf::from);
    h.filter(|p| p.is_absolute())
}

/// Absolute path of ssh; never resolved relative to a repository.
fn ssh_path() -> Option<PathBuf> {
    #[cfg(windows)]
    {
        if let Some(root) = std::env::var_os("SystemRoot").filter(|r| Path::new(r).is_absolute()) {
            let p = Path::new(&root).join(r"System32\OpenSSH\ssh.exe");
            if env::is_executable(&p) {
                return Some(p);
            }
        }
    }
    env::find_executable("ssh")
}

fn ssh_command(ssh: &Path, config: Option<&Path>) -> Command {
    let mut cmd = Command::new(ssh);
    // SSH_AUTH_SOCK of a custom agent (1Password, …) when launched from Finder.
    for (k, val) in env::imported_vars() {
        cmd.env(k, val);
    }
    cmd.env("PATH", env::shell_path())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if let Some(c) = config {
        cmd.arg("-F").arg(c);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        // Own process group: a timeout also kills ProxyCommand children.
        cmd.process_group(0);
    }
    git::hide_window(&mut cmd);
    cmd
}

struct Ran {
    stdout: String,
    stderr: String,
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
    let timed_out = loop {
        match child.try_wait() {
            Ok(Some(_)) => break false,
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(25)),
            _ => {
                git::kill_tree(child.id(), true);
                let _ = child.kill();
                let _ = child.wait();
                break true;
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
        timed_out,
    })
}

fn resolve_alias(
    ssh: &Path,
    config: Option<&Path>,
    alias: &str,
    home: Option<&Path>,
) -> Option<Resolved> {
    let mut cmd = ssh_command(ssh, config);
    cmd.args(["-G", alias]);
    let ran = run_with_timeout(cmd, RESOLVE_TIMEOUT).ok()?;
    if ran.timed_out {
        return None;
    }
    let r = parse_ssh_g(&ran.stdout, home);
    (!r.hostname.is_empty()).then_some(r)
}

fn probe(ssh: &Path, alias: &str, resolved: Resolved, budget: Duration) -> SshProbe {
    let mut cmd = ssh_command(ssh, None);
    let target = format!("git@{alias}");
    cmd.args([
        "-T",
        "-o",
        "BatchMode=yes",
        "-o",
        "ConnectTimeout=5",
        "-o",
        "StrictHostKeyChecking=yes",
        // A fresh connection: tests the key, never leaves a master behind.
        "-o",
        "ControlPath=none",
        &target,
    ]);
    let (status, login, message) = match run_with_timeout(cmd, budget) {
        Ok(ran) => classify_probe(&ran.stderr, ran.timed_out),
        Err(e) => (ProbeStatus::Error, None, Some(format!("无法启动 ssh：{e}"))),
    };
    SshProbe {
        alias: alias.to_string(),
        hostname: resolved.hostname,
        identity_files: resolved.identity_files,
        login,
        status,
        message,
    }
}

/// Group successful probes by login; aliases other than plain `github.com` first.
fn group_accounts(probes: &[SshProbe]) -> Vec<GithubAccount> {
    let mut accounts: Vec<GithubAccount> = Vec::new();
    for p in probes {
        let (ProbeStatus::Ok, Some(login)) = (p.status, &p.login) else {
            continue;
        };
        let idx = match accounts
            .iter()
            .position(|a| a.login.eq_ignore_ascii_case(login))
        {
            Some(i) => i,
            None => {
                accounts.push(GithubAccount {
                    login: login.clone(),
                    aliases: Vec::new(),
                    identity_files: Vec::new(),
                });
                accounts.len() - 1
            }
        };
        let a = &mut accounts[idx];
        if !a.aliases.contains(&p.alias) {
            a.aliases.push(p.alias.clone());
        }
        for f in &p.identity_files {
            if !a.identity_files.contains(f) {
                a.identity_files.push(f.clone());
            }
        }
    }
    for a in &mut accounts {
        // Stable: keeps config order within each group.
        a.aliases.sort_by_key(|x| x.eq_ignore_ascii_case(GITHUB));
    }
    accounts
}

/// Full detection: config → `ssh -G` → parallel probes → grouped report.
fn detect() -> AccountsReport {
    let home = home_dir();
    let ssh_dir = home.as_ref().map(|h| h.join(".ssh"));
    let config = ssh_dir
        .as_ref()
        .map(|d| d.join("config"))
        .filter(|c| c.is_file());
    let hosts = match (&config, &ssh_dir) {
        (Some(c), Some(d)) => config_hosts(c, d, home.as_deref()),
        _ => Vec::new(),
    };
    let ssh_config = config.as_ref().map(|c| c.to_string_lossy().into_owned());
    let Some(ssh) = ssh_path() else {
        return AccountsReport {
            accounts: Vec::new(),
            probes: vec![SshProbe {
                alias: GITHUB.into(),
                hostname: GITHUB.into(),
                identity_files: Vec::new(),
                login: None,
                status: ProbeStatus::Error,
                message: Some("未找到 ssh 可执行文件".into()),
            }],
            ssh_config,
        };
    };
    let aliases = candidate_aliases(hosts);
    let resolved: Vec<(String, Resolved)> = std::thread::scope(|s| {
        let handles: Vec<_> = aliases
            .iter()
            .map(|a| {
                let (ssh, home) = (&ssh, home.as_deref());
                s.spawn(move || resolve_alias(ssh, None, a, home).map(|r| (a.clone(), r)))
            })
            .collect();
        handles
            .into_iter()
            .filter_map(|h| h.join().ok().flatten())
            .filter(|(_, r)| is_github_host(&r.hostname))
            .collect()
    });
    let started = Instant::now();
    let probes: Vec<SshProbe> = std::thread::scope(|s| {
        let handles: Vec<_> = resolved
            .into_iter()
            .map(|(alias, r)| {
                let ssh = &ssh;
                s.spawn(move || {
                    let budget = PROBE_BUDGET.saturating_sub(started.elapsed());
                    probe(ssh, &alias, r, budget.max(Duration::from_millis(100)))
                })
            })
            .collect();
        handles.into_iter().filter_map(|h| h.join().ok()).collect()
    });
    AccountsReport {
        accounts: group_accounts(&probes),
        probes,
        ssh_config,
    }
}

// ---------------------------------------------------------------------------
// Cache
// ---------------------------------------------------------------------------

static CACHE: Mutex<Option<(Instant, AccountsReport)>> = Mutex::new(None);
/// Serializes detections so concurrent callers share one run.
static DETECTING: Mutex<()> = Mutex::new(());

fn cached(max_age: Option<Duration>) -> Option<AccountsReport> {
    let c = CACHE.lock().ok()?;
    let (at, r) = c.as_ref()?;
    match max_age {
        Some(age) if at.elapsed() > age => None,
        _ => Some(r.clone()),
    }
}

fn report(refresh: bool) -> AccountsReport {
    if !refresh {
        if let Some(r) = cached(Some(CACHE_TTL)) {
            return r;
        }
    }
    let started = Instant::now();
    let _guard = DETECTING.lock().unwrap_or_else(|e| e.into_inner());
    // Someone else finished a detection while we waited.
    if let Ok(c) = CACHE.lock() {
        if let Some((at, r)) = c.as_ref() {
            if *at >= started {
                return r.clone();
            }
        }
    }
    let r = detect();
    if let Ok(mut c) = CACHE.lock() {
        *c = Some((Instant::now(), r.clone()));
    }
    r
}

// ---------------------------------------------------------------------------
// Repository side
// ---------------------------------------------------------------------------

/// git in a repository, with extra environment (tests point GIT_CONFIG_GLOBAL elsewhere).
struct Repo<'a> {
    dir: &'a Path,
    env: &'a [(&'a str, &'a str)],
}

impl Repo<'_> {
    fn exec(&self, args: &[&str]) -> Result<git::Output, String> {
        git::exec_env(self.dir, args, None, git::Pathspec::Default, self.env)
    }

    fn run(&self, args: &[&str]) -> Result<String, String> {
        let o = self.exec(args)?;
        if o.code == 0 {
            Ok(o.stdout_str())
        } else {
            Err(o.message())
        }
    }

    /// A single config value (or other one-line output); None on failure / empty.
    fn get(&self, args: &[&str]) -> Option<String> {
        let o = git::exec_env(self.dir, args, None, git::Pathspec::Default, self.env).ok()?;
        let s = o.stdout_str().trim_end_matches(['\n', '\r']).to_string();
        (o.code == 0 && !s.is_empty()).then_some(s)
    }

    fn local(&self, key: &str) -> Option<String> {
        self.get(&["config", "--local", "--get", key])
    }

    /// `(key, value)` pairs; keys as git prints them (section / name lower-case,
    /// subsection verbatim).
    fn config_list(&self, local: bool) -> Vec<(String, String)> {
        let mut args = vec!["config"];
        if local {
            args.push("--local");
        }
        args.extend(["--list", "-z"]);
        let out = self.run(&args).unwrap_or_default();
        out.split('\0')
            .filter(|e| !e.is_empty())
            .map(|e| {
                let (k, val) = e.split_once('\n').unwrap_or((e, ""));
                (k.to_string(), val.to_string())
            })
            .collect()
    }

    /// `(name, raw url)` of every remote, `origin` first.
    fn remotes(&self) -> Vec<(String, String)> {
        let mut out: Vec<(String, String)> = Vec::new();
        for (k, val) in self.config_list(false) {
            let Some(name) = k
                .strip_prefix("remote.")
                .and_then(|r| r.strip_suffix(".url"))
            else {
                continue;
            };
            if v::remote(name).is_ok() && !out.iter().any(|(n, _)| n == name) {
                out.push((name.to_string(), val));
            }
        }
        out.sort_by_key(|(n, _)| n != "origin");
        out
    }

    /// Every URL written for a remote (`url` and `pushurl`, all values): `(name, raw url)`.
    fn remote_urls(&self) -> Vec<(String, String)> {
        let mut out = Vec::new();
        for (k, val) in self.config_list(false) {
            let Some(name) = k.strip_prefix("remote.").and_then(|r| {
                r.strip_suffix(".url")
                    .or_else(|| r.strip_suffix(".pushurl"))
            }) else {
                continue;
            };
            if v::remote(name).is_ok() {
                out.push((name.to_string(), val));
            }
        }
        out
    }

    /// Every URL git actually uses for a remote, fetch and push (insteadOf /
    /// pushInsteadOf applied, pushurl included). None when git can't tell.
    fn effective_urls(&self, remote: &str) -> Option<Vec<String>> {
        let mut out = Vec::new();
        for args in [
            ["remote", "get-url", "--all", remote].as_slice(),
            ["remote", "get-url", "--push", "--all", remote].as_slice(),
        ] {
            let urls = self.run(args).ok()?;
            let before = out.len();
            out.extend(
                urls.lines()
                    .map(str::trim)
                    .filter(|l| !l.is_empty())
                    .map(String::from),
            );
            if out.len() == before {
                return None;
            }
        }
        Some(out)
    }

    /// Whether `dir` is the top of a work tree. In a plain folder inside another
    /// repository `git config --local` would write to that outer repository.
    fn is_toplevel(&self) -> bool {
        self.run(&["rev-parse", "--show-prefix"])
            .is_ok_and(|p| p.trim().is_empty())
    }

    /// Path of the repository's own config file (what `--local` reads and writes).
    fn local_config_path(&self) -> Option<PathBuf> {
        let p = PathBuf::from(self.get(&["rev-parse", "--git-path", "config"])?);
        Some(if p.is_absolute() { p } else { self.dir.join(p) })
    }

    /// The fetch URL git actually uses (insteadOf applied).
    fn effective_url(&self, remote: &str) -> Option<String> {
        self.get(&["remote", "get-url", remote])
    }
}

/// A GitHub-ish remote URL: host as written, owner, and the literal URL prefix through
/// `<owner>/` (what an owner-scoped insteadOf has to match).
#[derive(Debug, PartialEq, Eq)]
struct RemoteUrl {
    host: String,
    owner: String,
    prefix: String,
}

fn parse_remote_url(url: &str) -> Option<RemoteUrl> {
    let url = url.trim();
    let (host, path, path_start) = if let Some(i) = url.find("://") {
        let scheme = &url[..i];
        if !matches!(scheme, "https" | "http" | "ssh" | "git+ssh" | "ssh+git") {
            return None;
        }
        let rest = &url[i + 3..];
        let slash = rest.find('/')?;
        let authority = &rest[..slash];
        let hostport = authority.rsplit_once('@').map_or(authority, |(_, h)| h);
        let host = hostport.split_once(':').map_or(hostport, |(h, _)| h);
        (host, &rest[slash + 1..], i + 3 + slash + 1)
    } else {
        // scp-like `[user@]host:path` (a ':' before any '/').
        let colon = url.find(':')?;
        if url[..colon].contains('/') {
            return None;
        }
        let userhost = &url[..colon];
        // `C:/x` is a Windows path, not host `C`.
        if userhost.len() == 1 {
            return None;
        }
        let host = userhost.rsplit_once('@').map_or(userhost, |(_, h)| h);
        let path = &url[colon + 1..];
        let lead = path.len() - path.trim_start_matches('/').len();
        (host, &path[lead..], colon + 1 + lead)
    };
    let mut parts = path.split('/');
    let owner = parts.next()?;
    let repo = parts.next()?;
    if !valid_login(owner) || repo.trim_end_matches(".git").is_empty() || host.is_empty() {
        return None;
    }
    Some(RemoteUrl {
        host: host.to_string(),
        owner: owner.to_string(),
        prefix: format!("{}{owner}/", &url[..path_start]),
    })
}

fn url_key(base: &str) -> String {
    format!("url.{base}.insteadof")
}

/// Escape `s` for git's ERE `--unset-all <key> <value-pattern>` so only exact literal
/// values are removed.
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

/// Per-config-file in-process mutex so concurrent bind / unbind / apply_default calls on
/// the same repository family never interleave their `git config --local` steps.
fn config_lock(repo: &Repo) -> std::sync::Arc<Mutex<()>> {
    use std::sync::Arc;
    static LOCKS: OnceLock<Mutex<HashMap<PathBuf, Arc<Mutex<()>>>>> = OnceLock::new();
    let key = repo
        .local_config_path()
        .map(|p| std::fs::canonicalize(&p).unwrap_or(p))
        .unwrap_or_else(|| repo.dir.to_path_buf());
    let mut map = LOCKS
        .get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    map.entry(key)
        .or_insert_with(|| Arc::new(Mutex::new(())))
        .clone()
}

fn is_app_managed_value(val: &str) -> bool {
    GITHUB_PREFIXES.contains(&val)
        || parse_remote_url(val).is_some_and(|u| is_github_host(&u.host))
        || (val.ends_with('/')
            && parse_remote_url(&format!("{val}repo")).is_some_and(|u| is_github_host(&u.host)))
}

fn unset_exact(repo: &Repo, key: &str, value: &str) -> Result<(), String> {
    let pat = exact_value_regex(value);
    let o = repo.exec(&["config", "--local", "--unset-all", key, &pat])?;
    // Exit 5 = key/value not found (already absent).
    if o.code == 0 || o.code == 5 {
        Ok(())
    } else {
        Err(o.message())
    }
}

fn unset_local_key(repo: &Repo, key: &str) -> Result<(), String> {
    let o = repo.exec(&["config", "--local", "--unset-all", key])?;
    if o.code == 0 || o.code == 5 {
        Ok(())
    } else {
        Err(o.message())
    }
}

/// Remove only the GitHub insteadOf rules this app manages for `aliases`
/// (`url."git@<alias>:…".insteadOf`), leaving any unrelated user-authored values intact.
fn remove_app_rules(repo: &Repo, aliases: &[&str]) -> Result<(), String> {
    let mut pairs: Vec<(String, String)> = Vec::new();
    for (k, val) in repo.config_list(true) {
        let Some(base) = k
            .strip_prefix("url.")
            .and_then(|r| r.strip_suffix(".insteadof"))
        else {
            continue;
        };
        let ours = aliases
            .iter()
            .filter(|a| !a.eq_ignore_ascii_case(GITHUB) && valid_alias(a))
            .any(|a| base.starts_with(&format!("git@{a}:")));
        if ours
            && is_app_managed_value(&val)
            && !pairs.iter().any(|(pk, pv)| pk == &k && pv == &val)
        {
            pairs.push((k, val));
        }
    }
    for (k, val) in pairs {
        unset_exact(repo, &k, &val)?;
    }
    Ok(())
}

fn has_local_value(list: &[(String, String)], key: &str, value: &str) -> bool {
    list.iter().any(|(k, val)| k == key && val == value)
}

/// Write the binding (inputs already validated). Acquires the per-config-file lock.
fn apply_binding(repo: &Repo, req: &BindRequest) -> Result<(), String> {
    let lock = config_lock(repo);
    let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
    apply_binding_unlocked(repo, req)
}

fn apply_binding_unlocked(repo: &Repo, req: &BindRequest) -> Result<(), String> {
    let old = repo.local("gitdiff.sshalias");
    let mut stale: Vec<&str> = vec![req.alias.as_str()];
    if let Some(o) = old.as_deref() {
        stale.push(o);
    }
    remove_app_rules(repo, &stale)?;
    for (k, val) in [
        ("gitdiff.account", req.login.as_str()),
        ("gitdiff.sshalias", req.alias.as_str()),
        ("gitdiff.email", req.email.as_str()),
        ("user.name", req.name.as_str()),
        ("user.email", req.email.as_str()),
    ] {
        repo.run(&["config", "--local", "--replace-all", k, val])?;
    }
    if req.alias.eq_ignore_ascii_case(GITHUB) {
        return Ok(());
    }
    let base = format!("git@{}:", req.alias);
    let key = url_key(&base);
    for p in GITHUB_PREFIXES {
        repo.run(&["config", "--local", "--add", &key, p])?;
    }
    // Remotes a higher-priority rule (e.g. a global insteadOf / pushInsteadOf) still sends
    // elsewhere get an owner-scoped, longer rule (covering both fetch url and pushurl).
    for (name, raw) in repo.remote_urls() {
        let Some(u) = parse_remote_url(&raw).filter(|u| is_github_host(&u.host)) else {
            continue;
        };
        let all_match = repo
            .effective_urls(&name)
            .is_some_and(|urls| urls.iter().all(|eff| eff.starts_with(&base)));
        if all_match {
            continue;
        }
        let scoped = url_key(&format!("{base}{}/", u.owner));
        if !has_local_value(&repo.config_list(true), &scoped, &u.prefix) {
            repo.run(&["config", "--local", "--add", &scoped, &u.prefix])?;
        }
    }
    Ok(())
}

/// The repository's binding; None when unbound. `known_aliases`: GitHub aliases from
/// the cached report (to flag remotes that use another account's alias).
fn read_binding(repo: &Repo, known_aliases: &[String]) -> Option<RepoBinding> {
    let login = repo.local("gitdiff.account")?;
    let alias = repo.local("gitdiff.sshalias").unwrap_or_default();
    let expected = repo.local("gitdiff.email");
    let user_name = repo.local("user.name");
    let user_email = repo.local("user.email");
    let mut problems = Vec::new();
    if user_name.is_none() {
        problems.push("未设置仓库级 user.name".to_string());
    }
    match (&user_email, &expected) {
        (None, _) => problems.push("未设置仓库级 user.email".to_string()),
        (Some(u), Some(e)) if !u.eq_ignore_ascii_case(e) => {
            problems.push(format!("user.email（{u}）与绑定账号的邮箱（{e}）不一致"))
        }
        (Some(_), Some(e)) => {
            // Detect worktree-specific override (extensions.worktreeConfig = true) that
            // would cause commit_guard to reject commits despite matching local config.
            if let Some(eff) = repo.get(&["config", "--get", "user.email"]) {
                if !eff.eq_ignore_ascii_case(e) {
                    problems.push(format!(
                        "当前工作树生效的 user.email（{eff}）覆盖了绑定账号的邮箱（{e}）"
                    ));
                }
            }
        }
        _ => {}
    }
    if expected.is_none() {
        problems.push("缺少 gitdiff.email".to_string());
    }
    if alias.is_empty() {
        problems.push("缺少 gitdiff.sshalias".to_string());
    } else if !alias.eq_ignore_ascii_case(GITHUB) {
        let base = format!("git@{alias}:");
        let key = url_key(&base);
        let list = repo.config_list(true);
        for p in GITHUB_PREFIXES {
            if !has_local_value(&list, &key, p) {
                problems.push(format!("缺少 insteadOf 规则：{p} → {base}"));
            }
        }
        let mut checked_github: Vec<String> = Vec::new();
        for (name, raw) in repo.remote_urls() {
            let Some(u) = parse_remote_url(&raw) else {
                continue;
            };
            if is_github_host(&u.host) {
                if checked_github.contains(&name) {
                    continue;
                }
                checked_github.push(name.clone());
                let effs = repo.effective_urls(&name).unwrap_or_default();
                if let Some(bad) = effs.iter().find(|eff| !eff.starts_with(&base)) {
                    let safe = crate::commands::redact_credentials(bad);
                    problems.push(format!(
                        "远程 {name} 实际使用 {safe}，没有经过 {base}（可能被其他 insteadOf / pushInsteadOf 规则覆盖），请重新绑定"
                    ));
                } else if effs.is_empty() {
                    let eff = repo.effective_url(&name).unwrap_or_default();
                    if !eff.starts_with(&base) {
                        let safe = crate::commands::redact_credentials(&eff);
                        problems.push(format!(
                            "远程 {name} 实际使用 {safe}，没有经过 {base}（可能被其他 insteadOf 规则覆盖），请重新绑定"
                        ));
                    }
                }
            } else if u.host != alias && known_aliases.iter().any(|a| a == &u.host) {
                let msg = format!("远程 {name} 使用 git@{}:，不会使用绑定的 {base}", u.host);
                if !problems.contains(&msg) {
                    problems.push(msg);
                }
            }
        }
    }
    Some(RepoBinding {
        login,
        alias,
        user_name,
        user_email,
        expected_email: expected,
        ok: problems.is_empty(),
        problems,
    })
}

fn unbind_repo(repo: &Repo) -> Result<(), String> {
    let lock = config_lock(repo);
    let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(alias) = repo.local("gitdiff.sshalias") {
        remove_app_rules(repo, &[alias.as_str()])?;
    }
    for k in ["gitdiff.account", "gitdiff.sshalias", "gitdiff.email"] {
        unset_local_key(repo, k)?;
    }
    Ok(())
}

/// Whether `host` is github.com itself or one of the ssh aliases that resolve to it.
fn is_github_remote(host: &str, report: &AccountsReport) -> bool {
    is_github_host(host) || report.probes.iter().any(|p| p.alias == host)
}

/// The detected login equal (case-insensitively) to a GitHub remote's owner.
fn owner_login(repo: &Repo, report: &AccountsReport) -> Option<String> {
    for (_, raw) in repo.remotes() {
        let Some(u) = parse_remote_url(&raw) else {
            continue;
        };
        if !is_github_remote(&u.host, report) {
            continue;
        }
        if let Some(a) = report
            .accounts
            .iter()
            .find(|a| a.login.eq_ignore_ascii_case(&u.owner))
        {
            return Some(a.login.clone());
        }
    }
    None
}

/// `owner_login`, for unbound repos only.
fn suggest_login(repo: &Repo, report: &AccountsReport) -> Option<String> {
    if repo.local("gitdiff.account").is_some() {
        return None;
    }
    owner_login(repo, report)
}

/// The detected login an ssh alias authenticates as.
fn alias_login<'a>(report: &'a AccountsReport, alias: &str) -> Option<&'a str> {
    report
        .accounts
        .iter()
        .find(|a| a.aliases.iter().any(|x| x == alias))
        .map(|a| a.login.as_str())
}

/// The account behind a remote URL (`url` or `pushurl`) that is written with an ssh alias
/// other than `req`'s and not authenticating as `req.login` (the alias itself when its
/// login is unknown). The insteadOf rules of a binding only rewrite github.com URLs, so
/// such a remote would keep fetching or pushing as that account whatever the repository
/// is bound to.
fn foreign_alias(repo: &Repo, req: &BindRequest, report: &AccountsReport) -> Option<String> {
    for (_, raw) in repo.remote_urls() {
        let Some(u) = parse_remote_url(&raw) else {
            continue;
        };
        if is_github_host(&u.host)
            || u.host == req.alias
            || !report.probes.iter().any(|p| p.alias == u.host)
        {
            continue;
        }
        match alias_login(report, &u.host) {
            Some(l) if l.eq_ignore_ascii_case(&req.login) => {}
            Some(l) => return Some(l.to_string()),
            None => return Some(u.host),
        }
    }
    None
}

/// Whose repository this is, as far as binding it to `login` without asking goes.
enum Owner {
    /// every GitHub remote belongs to `login`
    Mine,
    /// a remote belongs to this other detected account
    Other(String),
    /// a remote belongs to someone who is not a detected account (an organisation, a
    /// stranger… or an account of the user's whose ssh alias did not authenticate)
    Unknown,
}

/// Every GitHub remote URL is checked, not only the first whose owner is a detected
/// account.
fn remote_owner(repo: &Repo, login: &str, report: &AccountsReport) -> Owner {
    let mut owner = Owner::Mine;
    for (_, raw) in repo.remote_urls() {
        let Some(u) = parse_remote_url(&raw).filter(|u| is_github_remote(&u.host, report)) else {
            continue;
        };
        if u.owner.eq_ignore_ascii_case(login) {
            continue;
        }
        if let Some(a) = report
            .accounts
            .iter()
            .find(|a| a.login.eq_ignore_ascii_case(&u.owner))
        {
            return Owner::Other(a.login.clone());
        }
        owner = Owner::Unknown;
    }
    owner
}

/// GitHub remotes whose effective fetch or push URL would not run as the account of
/// `req` (`name → url`): another account's alias, a `pushurl` / insteadOf /
/// pushInsteadOf rule that leads elsewhere, or — for a binding to plain `github.com`,
/// which writes no rewrite rules — anything a rule sends through an alias.
fn off_account_remotes(repo: &Repo, req: &BindRequest, report: &AccountsReport) -> Vec<String> {
    let plain = req.alias.eq_ignore_ascii_case(GITHUB);
    let runs_as_account = |url: &str| {
        let Some(u) = parse_remote_url(url) else {
            return false;
        };
        if plain {
            return is_github_host(&u.host);
        }
        u.host == req.alias
            || alias_login(report, &u.host).is_some_and(|l| l.eq_ignore_ascii_case(&req.login))
    };
    let mut names: Vec<String> = Vec::new();
    for (name, raw) in repo.remote_urls() {
        let github = parse_remote_url(&raw).is_some_and(|u| is_github_remote(&u.host, report));
        if github && !names.contains(&name) {
            names.push(name);
        }
    }
    let mut out = Vec::new();
    for name in names {
        match repo.effective_urls(&name) {
            Some(urls) => {
                if let Some(bad) = urls.iter().find(|u| !runs_as_account(u)) {
                    let safe = crate::commands::redact_credentials(bad);
                    out.push(format!("{name} → {safe}"));
                }
            }
            None => out.push(format!("{name} → ?")),
        }
    }
    out
}

/// Bind `repo` to the default account `req` (already validated) when that is safe to do
/// without asking. Without `overwrite` a repository is left alone when it is already
/// bound, has a `user.name` / `user.email` of its own, has a remote owned by another
/// detected account, or has a remote owned by someone else while account detection was
/// incomplete. In either mode it is left alone when a remote is written with another
/// account's ssh alias, and when binding it would not move the transport of every
/// GitHub remote to the account: the config is then put back exactly as it was. So
/// `Applied` means commit identity *and* transport belong to the default account, and
/// every other status means nothing changed.
fn apply_default(
    repo: &Repo,
    req: &BindRequest,
    report: &AccountsReport,
    overwrite: bool,
) -> (ApplyStatus, Option<String>) {
    if !repo.is_toplevel() {
        return (
            ApplyStatus::Error,
            Some("不是 git 仓库的根目录".to_string()),
        );
    }
    let has_github = repo
        .remote_urls()
        .iter()
        .filter_map(|(_, raw)| parse_remote_url(raw))
        .any(|u| is_github_remote(&u.host, report));
    if !has_github {
        return (ApplyStatus::NoGithub, None);
    }
    if !overwrite {
        if let Some(bound) = repo.local("gitdiff.account") {
            return (ApplyStatus::Bound, Some(bound));
        }
    }
    if let Some(other) = foreign_alias(repo, req, report) {
        return (ApplyStatus::OtherOwner, Some(other));
    }
    if !overwrite {
        match remote_owner(repo, &req.login, report) {
            Owner::Mine => {}
            Owner::Other(owner) => return (ApplyStatus::OtherOwner, Some(owner)),
            Owner::Unknown => {
                // With every alias authenticated, an unknown owner is not one of the
                // user's accounts. Otherwise it may be the one that failed (offline,
                // key not in the agent): don't decide for the user.
                if let Some(p) = report.probes.iter().find(|p| p.status != ProbeStatus::Ok) {
                    return (ApplyStatus::Undetected, Some(p.alias.clone()));
                }
            }
        }
        // An identity someone set by hand for this repository is not ours to replace.
        let name = repo.local("user.name");
        let email = repo.local("user.email");
        let same = |cur: &Option<String>, want: &str| cur.as_deref().is_none_or(|c| c == want);
        if !(same(&name, &req.name) && same(&email, &req.email)) {
            return (
                ApplyStatus::OwnIdentity,
                Some(format!(
                    "{} <{}>",
                    name.unwrap_or_default(),
                    email.unwrap_or_default()
                )),
            );
        }
    }
    // Hold the per-config-file lock across check + apply + rollback. Roll back through
    // `git config --local` (never raw `fs::write`) so git's own `.git/config.lock` is
    // respected and unrelated concurrent writes / comments / permissions stay intact.
    let lock = config_lock(repo);
    let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());

    let tracked_keys = [
        "gitdiff.account",
        "gitdiff.sshalias",
        "gitdiff.email",
        "user.name",
        "user.email",
    ];
    let old_alias = repo.local("gitdiff.sshalias");
    let prev_list = repo.config_list(true);
    let prev_scalars: Vec<(&str, Vec<String>)> = tracked_keys
        .iter()
        .map(|&k| {
            let vals = prev_list
                .iter()
                .filter(|(ck, _)| ck == k)
                .map(|(_, v)| v.clone())
                .collect();
            (k, vals)
        })
        .collect();
    let mut tracked_aliases: Vec<&str> = vec![req.alias.as_str()];
    if let Some(o) = old_alias.as_deref() {
        tracked_aliases.push(o);
    }
    let prev_rules: Vec<(String, String)> = prev_list
        .iter()
        .filter(|(k, val)| {
            let Some(base) = k
                .strip_prefix("url.")
                .and_then(|r| r.strip_suffix(".insteadof"))
            else {
                return false;
            };
            let ours = tracked_aliases
                .iter()
                .filter(|a| !a.eq_ignore_ascii_case(GITHUB) && valid_alias(a))
                .any(|a| base.starts_with(&format!("git@{a}:")));
            ours && is_app_managed_value(val)
        })
        .cloned()
        .collect();

    let failure = match apply_binding_unlocked(repo, req) {
        Err(e) => Some(e),
        Ok(()) => {
            let off = off_account_remotes(repo, req, report);
            (!off.is_empty()).then(|| {
                format!(
                    "远程不会使用 {} 的账号（{}），未做改动",
                    req.alias,
                    off.join("，")
                )
            })
        }
    };
    match failure {
        None => (ApplyStatus::Applied, None),
        Some(mut why) => {
            let mut rollback_err: Option<String> = None;
            if let Err(e) = remove_app_rules(repo, &tracked_aliases) {
                rollback_err = Some(e);
            }
            for (k, vals) in &prev_scalars {
                if let Err(e) = unset_local_key(repo, k) {
                    rollback_err.get_or_insert(e);
                }
                for val in vals {
                    if let Err(e) = repo.run(&["config", "--local", "--add", k, val]) {
                        rollback_err.get_or_insert(e);
                    }
                }
            }
            for (k, val) in &prev_rules {
                if let Err(e) = repo.run(&["config", "--local", "--add", k, val]) {
                    rollback_err.get_or_insert(e);
                }
            }
            if let Some(e) = rollback_err {
                why = format!("{why}；回滚配置失败：{e}");
            }
            (ApplyStatus::Error, Some(why))
        }
    }
}

/// Whether `alias` may be bound for `login` according to `report`: Ok(canonical login),
/// Err(reason) when the alias authenticates as someone else, None when unknown.
fn check_alias(
    report: &AccountsReport,
    login: &str,
    alias: &str,
) -> Option<Result<String, String>> {
    if let Some(a) = report
        .accounts
        .iter()
        .find(|a| a.aliases.iter().any(|x| x == alias))
    {
        return Some(if a.login.eq_ignore_ascii_case(login) {
            Ok(a.login.clone())
        } else {
            Err(format!("{alias} 认证的是 {}，不是 {login}", a.login))
        });
    }
    // A config host resolving to github.com whose probe didn't succeed (yet).
    report
        .probes
        .iter()
        .any(|p| p.alias == alias)
        .then(|| Ok(login.to_string()))
}

/// `apply_binding` without detection, for tests in other modules.
#[cfg(test)]
pub(crate) fn bind_for_test(dir: &Path, login: &str, alias: &str, name: &str, email: &str) {
    let req = BindRequest {
        login: login.into(),
        alias: alias.into(),
        name: name.into(),
        email: email.into(),
    };
    apply_binding(&Repo { dir, env: &[] }, &req).unwrap();
}

/// Refuse a commit whose effective user.email differs from the bound account's email.
pub fn commit_guard(dir: &Path) -> Result<(), String> {
    let repo = Repo { dir, env: &[] };
    let Some(expected) = repo.local("gitdiff.email") else {
        return Ok(());
    };
    let actual = repo.get(&["config", "--get", "user.email"]);
    if actual
        .as_deref()
        .is_some_and(|a| a.trim().eq_ignore_ascii_case(expected.trim()))
    {
        return Ok(());
    }
    let login = repo
        .local("gitdiff.account")
        .unwrap_or_else(|| "（未知）".into());
    Err(format!(
        "{ACCOUNT_MISMATCH}该仓库绑定了 GitHub 账号 {login}，提交邮箱应为 {expected}，但当前生效的 user.email 是 {}。请在账号设置中修复绑定后再提交。",
        actual.as_deref().unwrap_or("（未设置）")
    ))
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

async fn blocking<T, F>(f: F) -> CmdResult<T>
where
    T: Send + 'static,
    F: FnOnce() -> CmdResult<T> + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| e.to_string())?
}

fn known_aliases() -> Vec<String> {
    cached(None)
        .map(|r| r.probes.into_iter().map(|p| p.alias).collect())
        .unwrap_or_default()
}

#[tauri::command]
pub async fn accounts_list(refresh: bool) -> CmdResult<AccountsReport> {
    blocking(move || Ok(report(refresh))).await
}

#[tauri::command]
pub async fn accounts_binding(repo: String) -> CmdResult<Option<RepoBinding>> {
    blocking(move || {
        let dir = v::dir(&repo)?;
        Ok(read_binding(
            &Repo {
                dir: &dir,
                env: &[],
            },
            &known_aliases(),
        ))
    })
    .await
}

/// Validate a bind request and check its alias against the detected accounts (detecting
/// again when the cached report doesn't know the alias). Returns the canonical request.
fn checked_request(req: &BindRequest) -> CmdResult<BindRequest> {
    let login = req.login.trim();
    if !valid_login(login) {
        return Err(format!("非法的 GitHub 用户名：{login}"));
    }
    let alias = req.alias.trim();
    if !valid_alias(alias) {
        return Err(format!("非法的 SSH Host 别名：{alias}"));
    }
    let name = validate_name(&req.name)?;
    let email = validate_email(&req.email)?;
    let login = match check_alias(&report(false), login, alias) {
        Some(r) => r?,
        // Not in the (possibly stale) cache: detect again before refusing.
        None => check_alias(&report(true), login, alias)
            .ok_or_else(|| format!("{alias} 不是 ~/.ssh/config 中指向 github.com 的 Host"))??,
    };
    Ok(BindRequest {
        login,
        alias: alias.to_string(),
        name,
        email,
    })
}

#[tauri::command]
pub async fn accounts_bind(repo: String, req: BindRequest) -> CmdResult<RepoBinding> {
    blocking(move || {
        let _tx = git::try_enter_git_op()?;
        let dir = v::dir(&repo)?;
        let req = checked_request(&req)?;
        let r = Repo {
            dir: &dir,
            env: &[],
        };
        if !r.is_toplevel() {
            return Err("不是 git 仓库的根目录".into());
        }
        apply_binding(&r, &req)?;
        read_binding(&r, &known_aliases()).ok_or_else(|| "绑定失败".to_string())
    })
    .await
}

/// Most repositories one `accounts_apply_default` call handles.
const MAX_APPLY_REPOS: usize = 500;

/// Bind every repository in `repos` to the default account `req` where that needs no
/// question (see `apply_default`); one result per repository, in order.
#[tauri::command]
pub async fn accounts_apply_default(
    repos: Vec<String>,
    req: BindRequest,
    overwrite: bool,
) -> CmdResult<Vec<ApplyResult>> {
    blocking(move || {
        let _tx = git::try_enter_git_op()?;
        if repos.len() > MAX_APPLY_REPOS {
            return Err(format!("仓库过多（最多 {MAX_APPLY_REPOS} 个）"));
        }
        let req = checked_request(&req)?;
        let report = report(false);
        // `checked_request` lets an alias through whose probe did not succeed (binding by
        // hand while offline). Without asking, only an account GitHub just confirmed.
        if !alias_login(&report, &req.alias).is_some_and(|l| l.eq_ignore_ascii_case(&req.login)) {
            return Err(format!(
                "{} 当前没有通过 GitHub 验证（离线或密钥不可用），未应用默认账号",
                req.alias
            ));
        }
        Ok(repos
            .into_iter()
            .map(|repo| {
                let (status, detail) = match v::dir(&repo) {
                    Ok(dir) => apply_default(
                        &Repo {
                            dir: &dir,
                            env: &[],
                        },
                        &req,
                        &report,
                        overwrite,
                    ),
                    Err(e) => (ApplyStatus::Error, Some(e)),
                };
                ApplyResult {
                    repo,
                    status,
                    detail,
                }
            })
            .collect())
    })
    .await
}

#[tauri::command]
pub async fn accounts_unbind(repo: String) -> CmdResult<()> {
    blocking(move || {
        let _tx = git::try_enter_git_op()?;
        let dir = v::dir(&repo)?;
        let r = Repo {
            dir: &dir,
            env: &[],
        };
        if !r.is_toplevel() {
            return Err("不是 git 仓库的根目录".into());
        }
        unbind_repo(&r)
    })
    .await
}

#[tauri::command]
pub async fn accounts_suggest(repo: String) -> CmdResult<Option<String>> {
    blocking(move || {
        let dir = v::dir(&repo)?;
        // Never probe from here: only a report someone already paid for.
        let Some(report) = cached(None) else {
            return Ok(None);
        };
        Ok(suggest_login(
            &Repo {
                dir: &dir,
                env: &[],
            },
            &report,
        ))
    })
    .await
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;

    fn temp_dir(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("gitdiff-acc-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        v::simplify(std::fs::canonicalize(&d).unwrap())
    }

    #[test]
    fn validates_inputs() {
        assert!(valid_login("octocat"));
        assert!(valid_login("a-b-1"));
        assert!(!valid_login("-ab"));
        assert!(!valid_login("a_b"));
        assert!(!valid_login(&"a".repeat(40)));
        assert!(!valid_login(""));
        assert!(valid_alias("github.com-work"));
        assert!(valid_alias("gh_work"));
        assert!(!valid_alias("-oProxyCommand=x"));
        assert!(!valid_alias("a b"));
        assert!(!valid_alias("a:b"));
        assert!(!valid_alias("git@x"));
        assert!(validate_email("583231+octocat@users.noreply.github.com").is_ok());
        assert!(validate_email("a@b").is_err());
        assert!(validate_email("a@b.c\nx").is_err());
        assert!(validate_email("a b@c.d").is_err());
        assert!(validate_email("@c.d").is_err());
        assert!(validate_email("-a@c.d").is_err());
        assert_eq!(validate_name("  张三  ").unwrap(), "张三");
        assert!(validate_name("").is_err());
        assert!(validate_name("a\nb").is_err());
        assert!(validate_name(&"x".repeat(201)).is_err());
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
        assert_eq!(
            split_config_line("host = gh"),
            Some(("host".into(), vec!["gh".into()]))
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
        assert!(wildcard_match("a*b*c", "aXXbYc"));
    }

    #[test]
    fn parses_ssh_config_with_includes_patterns_and_lists() {
        let home = temp_dir("cfg");
        let ssh = home.join(".ssh");
        std::fs::create_dir_all(ssh.join("conf.d")).unwrap();
        std::fs::create_dir_all(home.join("other")).unwrap();
        std::fs::write(
            ssh.join("config"),
            "# main\nInclude conf.d/*.conf\nHost github.com-work gh-personal *.corp !bad\n  HostName github.com\n\
             Host *\n  AddKeysToAgent yes\nMatch host foo\n  User x\nhost=gitlab\nInclude ~/other/extra\n\
             Include missing/*.conf config\nHost \"quoted-alias\" a?b -opt\n",
        )
        .unwrap();
        std::fs::write(
            ssh.join("conf.d/10-a.conf"),
            "Host inc-a\n  HostName ssh.github.com\nInclude ../config\n",
        )
        .unwrap();
        std::fs::write(ssh.join("conf.d/20-b.conf"), "Host inc-b inc-a\n").unwrap();
        std::fs::write(ssh.join("conf.d/30-c.txt"), "Host not-included\n").unwrap();
        std::fs::write(home.join("other/extra"), "Host tilde-inc\n").unwrap();
        let hosts = config_hosts(&ssh.join("config"), &ssh, Some(&home));
        assert_eq!(
            hosts,
            vec![
                "inc-a",
                "inc-b",
                "github.com-work",
                "gh-personal",
                "gitlab",
                "tilde-inc",
                "quoted-alias",
            ]
        );
        let c = candidate_aliases(hosts);
        assert_eq!(c.last().map(String::as_str), Some("github.com"));
        assert_eq!(
            candidate_aliases(vec!["github.com".into(), "x".into()]),
            vec!["github.com", "x"]
        );
        // depth limit: a self-including chain through distinct files terminates
        for i in 0..40 {
            std::fs::write(
                ssh.join(format!("d{i}")),
                format!("Host deep{i}\nInclude d{}\n", i + 1),
            )
            .unwrap();
        }
        let deep = config_hosts(&ssh.join("d0"), &ssh, Some(&home));
        assert_eq!(deep.len(), MAX_INCLUDE_DEPTH + 1);
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn parses_ssh_g_output() {
        let out = "host gh-work\nuser git\nhostname github.com\nport 22\n\
                   identityfile ~/.ssh/id_work\nidentityfile /abs/key\nidentityfile ~/.ssh/id_work\n";
        let r = parse_ssh_g(out, Some(Path::new("/home/u")));
        assert_eq!(r.hostname, "github.com");
        assert_eq!(
            r.identity_files,
            vec![
                Path::new("/home/u")
                    .join(".ssh/id_work")
                    .to_string_lossy()
                    .into_owned(),
                "/abs/key".to_string()
            ]
        );
        assert!(is_github_host("SSH.GitHub.com"));
        assert!(!is_github_host("gitlab.com"));
    }

    /// Real `ssh -G -F <fake config>`: local only, no network, no key files touched.
    #[test]
    fn resolves_aliases_with_real_ssh() {
        let Some(ssh) = ssh_path() else {
            return;
        };
        let home = temp_dir("sshg");
        let cfg = home.join("config");
        std::fs::write(
            &cfg,
            "Host gh-fake\n  HostName github.com\n  IdentityFile ~/.ssh/id_fake_for_test\n  IdentitiesOnly yes\n\
             Host other-fake\n  HostName example.invalid\n",
        )
        .unwrap();
        let r = resolve_alias(&ssh, Some(&cfg), "gh-fake", Some(&home)).unwrap();
        assert_eq!(r.hostname, "github.com");
        assert!(
            r.identity_files
                .iter()
                .any(|f| f.ends_with("id_fake_for_test")),
            "{:?}",
            r.identity_files
        );
        let o = resolve_alias(&ssh, Some(&cfg), "other-fake", Some(&home)).unwrap();
        assert!(!is_github_host(&o.hostname));
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn classifies_probe_output() {
        let ok = classify_probe(
            "Hi octocat! You've successfully authenticated, but GitHub does not provide shell access.\n",
            false,
        );
        assert_eq!(ok.0, ProbeStatus::Ok);
        assert_eq!(ok.1.as_deref(), Some("octocat"));
        let warn_then_ok = classify_probe(
            "Warning: Permanently added 'github.com' (ED25519) to the list of known hosts.\r\nHi a-b! You've successfully authenticated, but GitHub does not provide shell access.\r\n",
            false,
        );
        assert_eq!(warn_then_ok.1.as_deref(), Some("a-b"));
        assert_eq!(
            classify_probe("git@github.com: Permission denied (publickey).\n", false).0,
            ProbeStatus::Denied
        );
        assert_eq!(
            classify_probe(
                "No ED25519 host key is known for github.com and you have requested strict checking.\nHost key verification failed.\n",
                false
            )
            .0,
            ProbeStatus::Hostkey
        );
        assert_eq!(
            classify_probe(
                "ssh: Could not resolve hostname github.com: nodename nor servname provided\n",
                false
            )
            .0,
            ProbeStatus::Unreachable
        );
        assert_eq!(
            classify_probe(
                "ssh: connect to host github.com port 22: Connection refused\n",
                false
            )
            .0,
            ProbeStatus::Unreachable
        );
        let t = classify_probe("", true);
        assert_eq!(t.0, ProbeStatus::Unreachable);
        assert!(t.2.is_some());
        let e = classify_probe(
            "Load key \"/x/id_k\": invalid format\nsomething odd\n",
            false,
        );
        assert_eq!(e.0, ProbeStatus::Error);
        assert_eq!(e.2.as_deref(), Some("something odd"));
        // a "Hi" that isn't GitHub's greeting
        assert_eq!(
            classify_probe("Hi there! weird banner\n", false).0,
            ProbeStatus::Error
        );
    }

    fn probe_ok(alias: &str, login: &str, keys: &[&str]) -> SshProbe {
        SshProbe {
            alias: alias.into(),
            hostname: GITHUB.into(),
            identity_files: keys.iter().map(|s| s.to_string()).collect(),
            login: Some(login.into()),
            status: ProbeStatus::Ok,
            message: None,
        }
    }

    #[test]
    fn groups_probes_by_login() {
        let mut denied = probe_ok("gh-old", "x", &[]);
        denied.status = ProbeStatus::Denied;
        denied.login = None;
        let probes = vec![
            probe_ok("github.com", "alice", &["/k/a"]),
            probe_ok("gh-work", "bob", &["/k/b"]),
            probe_ok("gh-alice", "Alice", &["/k/a", "/k/a2"]),
            denied,
        ];
        let acc = group_accounts(&probes);
        assert_eq!(acc.len(), 2);
        assert_eq!(acc[0].login, "alice");
        assert_eq!(acc[0].aliases, vec!["gh-alice", "github.com"]);
        assert_eq!(acc[0].identity_files, vec!["/k/a", "/k/a2"]);
        assert_eq!(acc[1].aliases, vec!["gh-work"]);
        let json = serde_json::to_value(AccountsReport {
            accounts: acc,
            probes,
            ssh_config: None,
        })
        .unwrap();
        assert_eq!(json["probes"][0]["identityFiles"][0], "/k/a");
        assert_eq!(json["probes"][3]["status"], "denied");
        assert!(json.get("sshConfig").is_some());
    }

    #[test]
    fn checks_alias_against_report() {
        let mut denied = probe_ok("gh-new", "x", &[]);
        denied.status = ProbeStatus::Denied;
        denied.login = None;
        let probes = vec![probe_ok("gh-work", "Bob", &[]), denied];
        let report = AccountsReport {
            accounts: group_accounts(&probes),
            probes,
            ssh_config: None,
        };
        assert_eq!(
            check_alias(&report, "bob", "gh-work"),
            Some(Ok("Bob".into()))
        );
        assert!(matches!(
            check_alias(&report, "alice", "gh-work"),
            Some(Err(_))
        ));
        assert_eq!(
            check_alias(&report, "alice", "gh-new"),
            Some(Ok("alice".into()))
        );
        assert_eq!(check_alias(&report, "bob", "gitlab"), None);
    }

    #[test]
    fn parses_remote_urls() {
        let p = |u: &str| parse_remote_url(u).map(|r| (r.host, r.owner, r.prefix));
        let t = |h: &str, o: &str, pre: &str| Some((h.to_string(), o.to_string(), pre.to_string()));
        assert_eq!(
            p("git@github.com:Owner/repo.git"),
            t("github.com", "Owner", "git@github.com:Owner/")
        );
        assert_eq!(
            p("https://github.com/o/r"),
            t("github.com", "o", "https://github.com/o/")
        );
        assert_eq!(
            p("https://user@github.com/o/r.git"),
            t("github.com", "o", "https://user@github.com/o/")
        );
        assert_eq!(
            p("ssh://git@github.com/o/r.git"),
            t("github.com", "o", "ssh://git@github.com/o/")
        );
        assert_eq!(
            p("ssh://git@ssh.github.com:443/o/r.git"),
            t("ssh.github.com", "o", "ssh://git@ssh.github.com:443/o/")
        );
        assert_eq!(
            p("git@gh-work:org-1/r.git"),
            t("gh-work", "org-1", "git@gh-work:org-1/")
        );
        assert_eq!(p("/local/path/repo"), None);
        assert_eq!(p("../relative"), None);
        assert_eq!(p("file:///x/y/z"), None);
        assert_eq!(p("git@github.com:onlyowner"), None);
        assert_eq!(p("C:/x/y"), None);
    }

    // ---- repository side (temp repos, isolated global config) ----

    struct Fixture {
        base: PathBuf,
        repo: PathBuf,
        global: String,
    }

    impl Fixture {
        fn new(name: &str, global_cfg: &str) -> Self {
            let base = temp_dir(name);
            let global = base.join("global.cfg");
            std::fs::write(&global, global_cfg).unwrap();
            let repo = base.join("repo");
            std::fs::create_dir_all(&repo).unwrap();
            let f = Fixture {
                base,
                repo,
                global: global.to_string_lossy().into_owned(),
            };
            f.git(&["init", "-q"]);
            f
        }
        fn env(&self) -> [(&str, &str); 2] {
            [
                ("GIT_CONFIG_GLOBAL", self.global.as_str()),
                ("GIT_CONFIG_NOSYSTEM", "1"),
            ]
        }
        fn git(&self, args: &[&str]) -> String {
            let o = Command::new("git")
                .current_dir(&self.repo)
                .env("GIT_CONFIG_GLOBAL", &self.global)
                .env("GIT_CONFIG_NOSYSTEM", "1")
                .args(args)
                .output()
                .unwrap();
            assert!(
                o.status.success(),
                "git {args:?}: {}",
                String::from_utf8_lossy(&o.stderr)
            );
            String::from_utf8_lossy(&o.stdout).trim().to_string()
        }
        fn url(&self, remote: &str) -> String {
            self.git(&["ls-remote", "--get-url", remote])
        }
        fn local_config(&self) -> String {
            std::fs::read_to_string(self.repo.join(".git/config")).unwrap()
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.base);
        }
    }

    fn req(alias: &str) -> BindRequest {
        BindRequest {
            login: "work-user".into(),
            alias: alias.into(),
            name: "Work User".into(),
            email: "1+work-user@users.noreply.github.com".into(),
        }
    }

    const GLOBAL_HTTPS_TO_SSH: &str =
        "[url \"git@github.com:\"]\n\tinsteadOf = https://github.com/\n";

    fn check_rewrites(f: &Fixture, alias: &str) {
        for r in ["scp", "https", "sshurl", "https2"] {
            let u = f.url(r);
            assert!(u.starts_with(&format!("git@{alias}:")), "{r}: {u}");
            assert!(u.ends_with("/r.git"), "{r}: {u}");
        }
        assert_eq!(f.url("https"), format!("git@{alias}:o/r.git"));
        assert_eq!(f.url("scp"), format!("git@{alias}:o/r.git"));
    }

    fn bind_roundtrip(global: &str) {
        let f = Fixture::new(if global.is_empty() { "bind" } else { "bind-g" }, global);
        f.git(&["remote", "add", "scp", "git@github.com:o/r.git"]);
        f.git(&["remote", "add", "https", "https://github.com/o/r.git"]);
        f.git(&["remote", "add", "sshurl", "ssh://git@github.com/o/r.git"]);
        f.git(&[
            "remote",
            "add",
            "https2",
            "https://github.com/other-org/r.git",
        ]);
        f.git(&["remote", "add", "local", "/some/local/path"]);
        let env = f.env();
        let repo = Repo {
            dir: &f.repo,
            env: &env,
        };
        assert!(read_binding(&repo, &[]).is_none());

        apply_binding(&repo, &req("gh-work")).unwrap();
        check_rewrites(&f, "gh-work");
        assert_eq!(f.url("local"), "/some/local/path");
        let b = read_binding(&repo, &[]).unwrap();
        assert!(b.ok, "{:?}", b.problems);
        assert_eq!(b.login, "work-user");
        assert_eq!(b.alias, "gh-work");
        assert_eq!(b.user_name.as_deref(), Some("Work User"));
        assert_eq!(
            b.expected_email.as_deref(),
            Some("1+work-user@users.noreply.github.com")
        );
        let scoped_rules = f.local_config().matches("git@gh-work:o/").count();
        if global.is_empty() {
            assert_eq!(scoped_rules, 0, "{}", f.local_config());
        } else {
            // the global rule wins ties for https://github.com/, so owner rules were added
            assert!(scoped_rules >= 1, "{}", f.local_config());
        }

        // idempotent
        let before = f.git(&["config", "--local", "--list"]);
        apply_binding(&repo, &req("gh-work")).unwrap();
        let mut a = f
            .git(&["config", "--local", "--list"])
            .lines()
            .map(String::from)
            .collect::<Vec<_>>();
        let mut bl = before.lines().map(String::from).collect::<Vec<_>>();
        a.sort();
        bl.sort();
        assert_eq!(a, bl);

        // user's own rule and user.email drift are detected
        f.git(&["config", "--local", "user.email", "me@example.com"]);
        let b = read_binding(&repo, &[]).unwrap();
        assert!(!b.ok);
        assert!(
            b.problems.iter().any(|p| p.contains("user.email")),
            "{:?}",
            b.problems
        );

        // re-bind to another alias replaces the old rules
        f.git(&["config", "--local", "url.git@mine:.insteadOf", "mine:"]);
        apply_binding(&repo, &req("gh-two")).unwrap();
        check_rewrites(&f, "gh-two");
        let cfg = f.local_config();
        assert!(!cfg.contains("gh-work"), "{cfg}");
        assert!(cfg.contains("git@mine:"), "user rule kept: {cfg}");
        assert!(read_binding(&repo, &[]).unwrap().ok);

        // a missing generic rule is reported
        f.git(&[
            "config",
            "--local",
            "--unset",
            "url.git@gh-two:.insteadof",
            "^ssh://",
        ]);
        let b = read_binding(&repo, &[]).unwrap();
        assert!(
            b.problems
                .iter()
                .any(|p| p.contains("ssh://git@github.com/")),
            "{:?}",
            b.problems
        );

        // a remote on another known account's alias is flagged
        f.git(&["remote", "add", "elsewhere", "git@gh-personal:o/r.git"]);
        let b = read_binding(&repo, &["gh-personal".to_string()]).unwrap();
        assert!(
            b.problems.iter().any(|p| p.contains("elsewhere")),
            "{:?}",
            b.problems
        );
        f.git(&["remote", "remove", "elsewhere"]);

        // unbind keeps user.*, removes gitdiff.* and our rules
        unbind_repo(&repo).unwrap();
        assert!(read_binding(&repo, &[]).is_none());
        let cfg = f.local_config();
        assert!(!cfg.contains("gitdiff") && !cfg.contains("gh-two"), "{cfg}");
        assert!(cfg.contains("git@mine:"), "{cfg}");
        assert_eq!(f.git(&["config", "--local", "user.name"]), "Work User");
        unbind_repo(&repo).unwrap();
        let expect_https = if global.is_empty() {
            "https://github.com/o/r.git"
        } else {
            "git@github.com:o/r.git"
        };
        assert_eq!(f.url("https"), expect_https);
    }

    #[test]
    fn bind_rewrites_github_remotes() {
        bind_roundtrip("");
    }

    /// The user's machine has a global `url."git@github.com:".insteadOf https://github.com/`.
    #[test]
    fn bind_wins_over_global_https_rule() {
        bind_roundtrip(GLOBAL_HTTPS_TO_SSH);
    }

    /// Precondition for the owner-scoped rules: with only the generic local rule, the
    /// global rule wins the tie for https remotes.
    #[test]
    fn global_rule_wins_ties_without_owner_rules() {
        let f = Fixture::new("tie", GLOBAL_HTTPS_TO_SSH);
        f.git(&["remote", "add", "origin", "https://github.com/o/r.git"]);
        f.git(&[
            "config",
            "--local",
            "--add",
            "url.git@gh-work:.insteadOf",
            "https://github.com/",
        ]);
        assert_eq!(f.url("origin"), "git@github.com:o/r.git");
    }

    #[test]
    fn bind_plain_github_alias_adds_no_rules() {
        let f = Fixture::new("plain", "");
        f.git(&["remote", "add", "origin", "https://github.com/o/r.git"]);
        let env = f.env();
        let repo = Repo {
            dir: &f.repo,
            env: &env,
        };
        apply_binding(&repo, &req("gh-work")).unwrap();
        apply_binding(&repo, &req("github.com")).unwrap();
        let cfg = f.local_config();
        assert!(
            !cfg.contains("insteadof") && !cfg.contains("insteadOf"),
            "{cfg}"
        );
        let b = read_binding(&repo, &[]).unwrap();
        assert!(b.ok, "{:?}", b.problems);
        assert_eq!(b.alias, "github.com");
        unbind_repo(&repo).unwrap();
        assert!(read_binding(&repo, &[]).is_none());
    }

    #[test]
    fn suggests_login_from_remote_owner() {
        let f = Fixture::new("suggest", "");
        let env = f.env();
        let repo = Repo {
            dir: &f.repo,
            env: &env,
        };
        let probes = vec![
            probe_ok("gh-work", "WorkUser", &[]),
            probe_ok("github.com", "me", &[]),
        ];
        let report = AccountsReport {
            accounts: group_accounts(&probes),
            probes,
            ssh_config: None,
        };
        assert_eq!(suggest_login(&repo, &report), None);
        f.git(&[
            "remote",
            "add",
            "upstream",
            "https://github.com/someone/r.git",
        ]);
        assert_eq!(suggest_login(&repo, &report), None);
        f.git(&["remote", "add", "fork", "git@gh-work:workuser/r.git"]);
        assert_eq!(suggest_login(&repo, &report).as_deref(), Some("WorkUser"));
        f.git(&["remote", "add", "origin", "ssh://git@github.com/ME/r.git"]);
        // origin first
        assert_eq!(suggest_login(&repo, &report).as_deref(), Some("me"));
        // unknown alias forms don't count
        f.git(&["remote", "remove", "fork"]);
        f.git(&["remote", "remove", "origin"]);
        f.git(&["remote", "add", "gl", "git@gitlab-alias:workuser/r.git"]);
        assert_eq!(suggest_login(&repo, &report), None);
        // bound repos get no suggestion
        f.git(&["remote", "add", "origin", "git@github.com:me/r.git"]);
        assert_eq!(suggest_login(&repo, &report).as_deref(), Some("me"));
        f.git(&["config", "--local", "gitdiff.account", "me"]);
        assert_eq!(suggest_login(&repo, &report), None);
    }

    #[test]
    fn default_account_applies_only_where_safe() {
        let f = Fixture::new("default", "");
        let env = f.env();
        let repo = Repo {
            dir: &f.repo,
            env: &env,
        };
        let probes = vec![
            probe_ok("gh-work", "work-user", &[]),
            probe_ok("github.com", "me", &[]),
        ];
        let report = AccountsReport {
            accounts: group_accounts(&probes),
            probes,
            ssh_config: None,
        };
        let r = req("gh-work");
        let status = |overwrite| apply_default(&repo, &r, &report, overwrite);

        // no GitHub remote: never touched, not even with overwrite
        f.git(&["remote", "add", "gl", "git@gitlab.com:work-user/r.git"]);
        assert_eq!(status(true), (ApplyStatus::NoGithub, None));
        assert!(read_binding(&repo, &[]).is_none());

        // a remote owned by another detected account: left for the user to decide
        f.git(&["remote", "add", "origin", "git@github.com:ME/r.git"]);
        assert_eq!(status(false), (ApplyStatus::OtherOwner, Some("me".into())));
        assert!(read_binding(&repo, &[]).is_none());

        // someone else's repo (or the default account's own): bound
        f.git(&["remote", "set-url", "origin", "https://github.com/o/r.git"]);
        assert_eq!(status(false), (ApplyStatus::Applied, None));
        let b = read_binding(&repo, &[]).unwrap();
        assert!(b.ok, "{:?}", b.problems);
        assert_eq!(
            (b.login.as_str(), b.alias.as_str()),
            ("work-user", "gh-work")
        );
        assert_eq!(f.url("origin"), "git@gh-work:o/r.git");

        // an existing binding is kept unless overwriting
        f.git(&["config", "--local", "gitdiff.account", "me"]);
        assert_eq!(status(false), (ApplyStatus::Bound, Some("me".into())));
        assert_eq!(status(true), (ApplyStatus::Applied, None));
        assert_eq!(read_binding(&repo, &[]).unwrap().login, "work-user");

        // overwrite also covers repos owned by another account
        unbind_repo(&repo).unwrap();
        f.git(&["remote", "set-url", "origin", "git@github.com:me/r.git"]);
        assert_eq!(status(true), (ApplyStatus::Applied, None));
        // a remote that already goes through the default account's alias counts as GitHub
        unbind_repo(&repo).unwrap();
        f.git(&["remote", "set-url", "origin", "git@gh-work:o/r.git"]);
        assert_eq!(status(false), (ApplyStatus::Applied, None));
    }

    fn two_account_report() -> AccountsReport {
        let probes = vec![
            probe_ok("gh-work", "work-user", &[]),
            probe_ok("gh-work2", "work-user", &[]),
            probe_ok("gh-me", "me", &[]),
        ];
        AccountsReport {
            accounts: group_accounts(&probes),
            probes,
            ssh_config: None,
        }
    }

    /// A remote written with another account's ssh alias keeps fetching and pushing as
    /// that account: the default account must not take over the commit identity.
    #[test]
    fn default_account_never_takes_a_repo_on_another_alias() {
        let f = Fixture::new("default-alias", "");
        let env = f.env();
        let repo = Repo {
            dir: &f.repo,
            env: &env,
        };
        let report = two_account_report();
        let r = req("gh-work");
        f.git(&["remote", "add", "origin", "git@gh-me:o/r.git"]);
        for overwrite in [false, true] {
            assert_eq!(
                apply_default(&repo, &r, &report, overwrite),
                (ApplyStatus::OtherOwner, Some("me".into()))
            );
        }
        assert!(read_binding(&repo, &[]).is_none());
        assert!(!f.local_config().contains("[user]"), "{}", f.local_config());
        assert_eq!(f.url("origin"), "git@gh-me:o/r.git");
        assert_eq!(
            f.git(&["remote", "get-url", "--push", "origin"]),
            "git@gh-me:o/r.git"
        );

        // another alias of the default account itself is no conflict
        f.git(&["remote", "set-url", "origin", "git@gh-work2:o/r.git"]);
        assert_eq!(
            apply_default(&repo, &r, &report, false),
            (ApplyStatus::Applied, None)
        );
    }

    /// Every remote is checked for another account's owner, not only the first match.
    #[test]
    fn default_account_checks_every_remote_owner() {
        let f = Fixture::new("default-owners", "");
        let env = f.env();
        let repo = Repo {
            dir: &f.repo,
            env: &env,
        };
        let report = two_account_report();
        let r = req("gh-work");
        f.git(&["remote", "add", "origin", "git@github.com:work-user/r.git"]);
        f.git(&["remote", "add", "fork", "https://github.com/ME/r.git"]);
        assert_eq!(
            apply_default(&repo, &r, &report, false),
            (ApplyStatus::OtherOwner, Some("me".into()))
        );
        assert!(read_binding(&repo, &[]).is_none());
        f.git(&["remote", "remove", "fork"]);
        assert_eq!(
            apply_default(&repo, &r, &report, false),
            (ApplyStatus::Applied, None)
        );
    }

    /// `Applied` is only reported when fetch and push really run as the account; when
    /// they would not, every local config entry written during the attempt is rolled back.
    #[test]
    fn default_account_changes_nothing_when_transport_stays_elsewhere() {
        // A global pushInsteadOf cannot be overridden by local insteadOf rules.
        let global_push = "[url \"git@github.com:o/\"]\n\tpushInsteadOf = https://github.com/o/\n";
        let f = Fixture::new("default-push", global_push);
        let env = f.env();
        let repo = Repo {
            dir: &f.repo,
            env: &env,
        };
        let report = two_account_report();
        f.git(&["remote", "add", "origin", "https://github.com/o/r.git"]);
        let before = repo.config_list(true);
        for overwrite in [false, true] {
            let (status, detail) = apply_default(&repo, &req("gh-work"), &report, overwrite);
            assert_eq!(status, ApplyStatus::Error);
            assert!(
                detail.as_deref().is_some_and(|d| d.contains("origin")),
                "{detail:?}"
            );
            assert_eq!(repo.config_list(true), before);
            assert!(read_binding(&repo, &[]).is_none());
        }
        // Without the conflicting global pushInsteadOf, even a separate GitHub pushurl
        // is rewritten cleanly to the bound account.
        std::fs::write(&f.global, "").unwrap();
        f.git(&[
            "config",
            "remote.origin.pushurl",
            "git@ssh.github.com:o/r.git",
        ]);
        assert_eq!(
            apply_default(&repo, &req("gh-work"), &report, false),
            (ApplyStatus::Applied, None)
        );
        assert_eq!(
            f.git(&["remote", "get-url", "--push", "origin"]),
            "git@gh-work:o/r.git"
        );
    }

    /// A pushurl on another account's alias is that account's transport, even when the
    /// fetch URL is the default account's.
    #[test]
    fn default_account_checks_pushurl() {
        let f = Fixture::new("default-pushurl", "");
        let env = f.env();
        let repo = Repo {
            dir: &f.repo,
            env: &env,
        };
        let report = two_account_report();
        f.git(&["remote", "add", "origin", "git@gh-work:work-user/r.git"]);
        f.git(&[
            "config",
            "remote.origin.pushurl",
            "git@gh-me:work-user/r.git",
        ]);
        let before = f.local_config();
        for overwrite in [false, true] {
            assert_eq!(
                apply_default(&repo, &req("gh-work"), &report, overwrite),
                (ApplyStatus::OtherOwner, Some("me".into()))
            );
        }
        assert_eq!(f.local_config(), before);
        // a pushurl owned by another detected account counts like any other remote URL
        f.git(&["config", "remote.origin.pushurl", "git@github.com:me/r.git"]);
        assert_eq!(
            apply_default(&repo, &req("gh-work"), &report, false),
            (ApplyStatus::OtherOwner, Some("me".into()))
        );
    }

    /// Binding to plain github.com writes no rewrite rules: a global rule that sends the
    /// remote through another account's alias must not be reported as applied.
    #[test]
    fn default_account_on_plain_github_checks_transport() {
        let f = Fixture::new(
            "default-plain",
            "[url \"git@gh-me:org/\"]\n\tinsteadOf = https://github.com/org/\n",
        );
        let env = f.env();
        let repo = Repo {
            dir: &f.repo,
            env: &env,
        };
        let probes = vec![
            probe_ok("github.com", "work-user", &[]),
            probe_ok("gh-me", "me", &[]),
        ];
        let report = AccountsReport {
            accounts: group_accounts(&probes),
            probes,
            ssh_config: None,
        };
        f.git(&["remote", "add", "origin", "https://github.com/org/r.git"]);
        let before = f.local_config();
        let (status, detail) = apply_default(&repo, &req("github.com"), &report, false);
        assert_eq!(status, ApplyStatus::Error);
        assert!(
            detail.as_deref().is_some_and(|d| d.contains("gh-me")),
            "{detail:?}"
        );
        assert_eq!(f.local_config(), before);
        f.git(&[
            "remote",
            "set-url",
            "origin",
            "https://github.com/other/r.git",
        ]);
        assert_eq!(
            apply_default(&repo, &req("github.com"), &report, false),
            (ApplyStatus::Applied, None)
        );
    }

    /// A user.name / user.email set by hand for the repository is kept.
    #[test]
    fn default_account_keeps_a_hand_set_identity() {
        let f = Fixture::new("default-identity", "");
        let env = f.env();
        let repo = Repo {
            dir: &f.repo,
            env: &env,
        };
        let report = two_account_report();
        let r = req("gh-work");
        f.git(&[
            "remote",
            "add",
            "origin",
            "https://github.com/client-org/r.git",
        ]);
        f.git(&["config", "user.email", "me@client.example"]);
        let before = f.local_config();
        assert_eq!(
            apply_default(&repo, &r, &report, false),
            (
                ApplyStatus::OwnIdentity,
                Some(" <me@client.example>".into())
            )
        );
        assert_eq!(f.local_config(), before);
        // only a name of its own counts too
        f.git(&["config", "--unset", "user.email"]);
        f.git(&["config", "user.name", "Client Me"]);
        assert_eq!(
            apply_default(&repo, &r, &report, false).0,
            ApplyStatus::OwnIdentity
        );
        // the default account's own identity is no conflict; "all repositories" replaces any
        f.git(&["config", "user.name", &r.name]);
        f.git(&["config", "user.email", &r.email]);
        assert_eq!(
            apply_default(&repo, &r, &report, false),
            (ApplyStatus::Applied, None)
        );
        unbind_repo(&repo).unwrap();
        f.git(&["config", "user.email", "me@client.example"]);
        assert_eq!(
            apply_default(&repo, &r, &report, true),
            (ApplyStatus::Applied, None)
        );
    }

    /// With an alias that did not authenticate (offline, key not loaded), a repository
    /// owned by anyone but the default account may be that account's: left alone.
    #[test]
    fn default_account_waits_for_complete_detection() {
        let f = Fixture::new("default-offline", "");
        let env = f.env();
        let repo = Repo {
            dir: &f.repo,
            env: &env,
        };
        let mut failed = probe_ok("gh-me", "me", &[]);
        failed.status = ProbeStatus::Unreachable;
        failed.login = None;
        let probes = vec![probe_ok("gh-work", "work-user", &[]), failed];
        let report = AccountsReport {
            accounts: group_accounts(&probes),
            probes,
            ssh_config: None,
        };
        let r = req("gh-work");
        f.git(&["remote", "add", "origin", "git@github.com:me/r.git"]);
        let before = f.local_config();
        assert_eq!(
            apply_default(&repo, &r, &report, false),
            (ApplyStatus::Undetected, Some("gh-me".into()))
        );
        assert_eq!(f.local_config(), before);
        // the default account's own repository needs no other account to be known
        f.git(&[
            "remote",
            "set-url",
            "origin",
            "git@github.com:Work-User/r.git",
        ]);
        assert_eq!(
            apply_default(&repo, &r, &report, false),
            (ApplyStatus::Applied, None)
        );
    }

    /// A folder inside a repository is not that repository: nothing is written to it.
    #[test]
    fn default_account_only_touches_repository_roots() {
        let f = Fixture::new("default-nested", "");
        f.git(&["remote", "add", "origin", "https://github.com/o/r.git"]);
        let sub = f.repo.join("was-a-repo");
        std::fs::create_dir_all(&sub).unwrap();
        let env = f.env();
        let before = f.local_config();
        let (status, _) = apply_default(
            &Repo {
                dir: &sub,
                env: &env,
            },
            &req("gh-work"),
            &two_account_report(),
            true,
        );
        assert_eq!(status, ApplyStatus::Error);
        assert_eq!(f.local_config(), before);
    }

    /// Detection against this machine's real ~/.ssh/config (network). Prints logins,
    /// aliases and key *file names* only.
    #[test]
    #[ignore]
    fn smoke_detect_real_accounts() {
        let started = Instant::now();
        let r = detect();
        println!(
            "ssh config: {:?}  ({:.1}s)",
            r.ssh_config.as_deref().map(|_| "found"),
            started.elapsed().as_secs_f32()
        );
        for p in &r.probes {
            let keys: Vec<String> = p
                .identity_files
                .iter()
                .filter_map(|f| {
                    Path::new(f)
                        .file_name()
                        .map(|n| n.to_string_lossy().into_owned())
                })
                .collect();
            println!(
                "probe {:<24} host={:<16} status={:?} login={:?} msg={:?} keys={:?}",
                p.alias, p.hostname, p.status, p.login, p.message, keys
            );
        }
        for a in &r.accounts {
            println!("account {} aliases={:?}", a.login, a.aliases);
        }
        assert!(started.elapsed() < Duration::from_secs(15));
    }
}
