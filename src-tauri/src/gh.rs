//! The local GitHub CLI (`gh`) as GitDiff uses it: where it is, what it supports, which
//! accounts it has signed in (read only, Settings › GitHub CLI), and running one `gh` command
//! as one of those accounts (Pull Requests: one account per repository).
//!
//! GitDiff never signs in or out, never switches gh's active account and stores no token. To
//! run a command as a given account it reads that account's token with
//! `gh auth token --hostname github.com --user <login>` and hands it to that single child in
//! `GH_TOKEN`; the token never reaches argv, logs, error text or the frontend. Every gh child
//! drops inherited `GH_TOKEN` / `GITHUB_TOKEN` (and the enterprise / host / debug variables),
//! so a token in GitDiff's own environment never silently decides the account.

use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, ExitStatus, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::{env, git};

/// The only host GitDiff talks to (Pull Requests resolve remotes to github.com only).
pub const HOST: &str = "github.com";

/// Variables that would make gh pick a token / host / repository on its own, or print
/// request traces. Removed from every gh child.
const AUTH_VARS: &[&str] = &[
    "GH_TOKEN",
    "GITHUB_TOKEN",
    "GH_ENTERPRISE_TOKEN",
    "GITHUB_ENTERPRISE_TOKEN",
    "GH_HOST",
    "GH_REPO",
    "GH_DEBUG",
    "DEBUG",
];
/// The subset reported in Settings when GitDiff itself was started with them.
const ENV_TOKEN_VARS: &[&str] = &["GH_TOKEN", "GITHUB_TOKEN"];

const PROBE_TIMEOUT: Duration = Duration::from_secs(10);
const STATUS_TTL: Duration = Duration::from_secs(60);
/// `gh auth token` may wait on a keychain prompt (macOS asks again after gh is upgraded).
const TOKEN_TIMEOUT: Duration = Duration::from_secs(30);

/// What the installed gh can do. Detected from its help text, not its version number, so
/// builds that backport or drop a flag are judged by what they really accept.
#[derive(Clone, Debug)]
pub struct Caps {
    pub path: PathBuf,
    pub version: Option<String>,
    /// `gh auth token --user` (several accounts per host, gh ≥ 2.40).
    pub multi_account: bool,
    /// `gh auth status --json`.
    pub status_json: bool,
    /// `gh auth status --no-refresh`.
    pub no_refresh: bool,
}

static CAPS: Mutex<Option<Caps>> = Mutex::new(None);

/// The gh executable and its capabilities; `refresh` looks for gh again (after the user
/// installed or upgraded it).
pub fn caps(refresh: bool) -> Option<Caps> {
    if !refresh {
        if let Some(c) = CAPS.lock().ok().and_then(|c| c.clone()) {
            if env::is_executable(&c.path) {
                return Some(c);
            }
        }
    }
    let found = crate::links::find_gh().map(detect_caps);
    if let Ok(mut c) = CAPS.lock() {
        c.clone_from(&found);
    }
    found
}

fn detect_caps(path: PathBuf) -> Caps {
    let text = |args: &[&str]| -> String {
        let mut cmd = base(&path);
        cmd.args(args);
        match run(cmd, PROBE_TIMEOUT) {
            Ok(o) => {
                let mut s = String::from_utf8_lossy(&o.stdout).into_owned();
                s.push_str(&String::from_utf8_lossy(&o.stderr));
                s
            }
            Err(_) => String::new(),
        }
    };
    let version = parse_version(&text(&["--version"]));
    let token_help = text(&["auth", "token", "--help"]);
    let status_help = text(&["auth", "status", "--help"]);
    Caps {
        path,
        version,
        multi_account: token_help.contains("--user"),
        status_json: status_help.contains("--json"),
        no_refresh: status_help.contains("--no-refresh"),
    }
}

/// `gh version 2.106.0 (2026-11-25)` → `2.106.0`.
pub(crate) fn parse_version(out: &str) -> Option<String> {
    let rest = out.lines().next()?.trim().strip_prefix("gh version ")?;
    let v = rest.split_whitespace().next()?;
    (!v.is_empty()
        && v.chars()
            .all(|c| c.is_ascii_alphanumeric() || ".-+".contains(c)))
    .then(|| v.to_string())
}

/// A gh account name as GitDiff accepts it: GitHub logins (alphanumerics and `-`), plus `_`
/// for Enterprise Managed Users (`name_shortcode`). Never option-like.
pub fn valid_login(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 100
        && !s.starts_with('-')
        && s.chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

/// A host name as gh reports it (shown, and offered in a copyable `gh auth login --hostname`).
fn valid_host(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 253
        && !s.starts_with(['-', '.'])
        && s.chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '.' | ':'))
}

// ---- running gh ----

/// gh with GitDiff's environment: login-shell PATH and proxies, no inherited credentials,
/// no prompts, pager, colour or update checks; stdin closed, output captured.
fn base(gh: &Path) -> Command {
    let mut cmd = Command::new(gh);
    git::hide_window(&mut cmd);
    cmd.env("PATH", env::shell_path()).envs(
        env::imported_vars()
            .iter()
            .map(|(k, v)| (k.as_str(), v.as_str())),
    );
    for k in AUTH_VARS {
        cmd.env_remove(k);
    }
    cmd.env("GH_PROMPT_DISABLED", "1")
        .env("GH_NO_UPDATE_NOTIFIER", "1")
        .env("GH_SPINNER_DISABLED", "1")
        .env("GH_PAGER", "")
        .env("NO_COLOR", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    cmd
}

pub struct Output {
    pub status: ExitStatus,
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
}

/// Run `cmd`, killing it after `timeout`.
fn run(mut cmd: Command, timeout: Duration) -> Result<Output, GhError> {
    let mut child = cmd
        .spawn()
        .map_err(|e| GhError::new("other", format!("无法执行 gh：{e}")))?;
    let drain = |r: Option<Box<dyn Read + Send>>| {
        std::thread::spawn(move || {
            let mut buf = Vec::new();
            if let Some(mut r) = r {
                let _ = r.read_to_end(&mut buf);
            }
            buf
        })
    };
    let out = drain(
        child
            .stdout
            .take()
            .map(|s| Box::new(s) as Box<dyn Read + Send>),
    );
    let err = drain(
        child
            .stderr
            .take()
            .map(|s| Box::new(s) as Box<dyn Read + Send>),
    );
    let deadline = Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(s)) => break s,
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(20)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(GhError::new("network", "gh 响应超时".into()));
            }
        }
    };
    Ok(Output {
        status,
        stdout: out.join().unwrap_or_default(),
        stderr: err.join().unwrap_or_default(),
    })
}

/// A token read from gh for one child process. Deliberately not `Debug` / `Clone` /
/// `Serialize`, so it can't end up in a log line or a response.
struct Token(String);

fn token_for(gh: &Path, login: &str) -> Result<Token, GhError> {
    if !valid_login(login) {
        return Err(GhError::new("other", "无效的 gh 账号名".into()));
    }
    let mut cmd = base(gh);
    cmd.args(["auth", "token", "--hostname", HOST, "--user", login]);
    let out = run(cmd, TOKEN_TIMEOUT)?;
    let tok = String::from_utf8(out.stdout).unwrap_or_default();
    let tok = tok.trim();
    if !out.status.success()
        || tok.is_empty()
        || tok.len() > 1024
        || tok.chars().any(|c| c.is_whitespace() || c.is_control())
    {
        // Only "gh has no such account" means the account is gone; a refused keychain or
        // anything else is reported as what it is.
        let err = String::from_utf8_lossy(&out.stderr).to_lowercase();
        if !out.status.success()
            && !err.contains("no oauth token")
            && !err.contains("not logged in")
            && !err.contains("no accounts")
            && !err.trim().is_empty()
        {
            let msg = clean_message(&String::from_utf8_lossy(&out.stderr));
            let kind = match classify(&err) {
                "noAccess" | "notLoggedIn" => "other",
                k => k,
            };
            return Err(GhError::new(kind, msg));
        }
        return Err(GhError::new(
            "accountMissing",
            format!("gh 中没有已登录的账号 {login}"),
        ));
    }
    Ok(Token(tok.to_string()))
}

/// Run `gh <args>` as `account` (None: gh's active account) and return stdout, or the
/// classified failure.
pub fn run_as(
    caps: &Caps,
    account: Option<&str>,
    args: &[&str],
    timeout: Duration,
) -> Result<Vec<u8>, GhError> {
    let mut cmd = base(&caps.path);
    if let Some(login) = account {
        if !caps.multi_account {
            return Err(GhError::new(
                "unsupported",
                "当前 gh 版本不支持按账号执行".into(),
            ));
        }
        let Token(tok) = token_for(&caps.path, login)?;
        cmd.env("GH_TOKEN", tok);
    }
    cmd.args(args);
    let out = run(cmd, timeout)?;
    if out.status.success() {
        return Ok(out.stdout);
    }
    let text = String::from_utf8_lossy(&out.stderr);
    Err(GhError::new(classify(&text), clean_message(&text)))
}

// ---- errors ----

/// A gh failure as the frontend sees it: a kind it can act on and a short, scrubbed message.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GhError {
    /// ghMissing | notLoggedIn | accountMissing | unsupported | noAccess | sso | tokenInvalid |
    /// rateLimited | network | other
    pub kind: &'static str,
    pub message: String,
}

impl GhError {
    pub fn new(kind: &'static str, message: String) -> Self {
        Self { kind, message }
    }
}

/// What a failed gh command's stderr means. Only `noAccess` lets the automatic account
/// choice move on to another account; everything else keeps the account.
pub(crate) fn classify(stderr: &str) -> &'static str {
    let s = stderr.to_lowercase();
    if s.contains("saml") || s.contains("single sign-on") || s.contains(" sso") {
        "sso"
    } else if s.contains("rate limit") || s.contains("http 429") {
        "rateLimited"
    } else if s.contains("bad credentials")
        || s.contains("http 401")
        || s.contains("token is invalid")
        || s.contains("token has expired")
    {
        "tokenInvalid"
    } else if s.contains("gh auth login") || s.contains("not logged in") {
        "notLoggedIn"
    } else if s.contains("could not resolve to a repository")
        || s.contains("resource not accessible")
        || s.contains("http 404")
        || s.contains("not found")
        || (s.contains("http 403") && (s.contains("not accessible") || s.contains("must have")))
    {
        "noAccess"
    } else if s.contains("error connecting")
        || s.contains("dial tcp")
        || s.contains("no such host")
        || s.contains("connection refused")
        || s.contains("timeout")
        || s.contains("timed out")
        || s.contains("tls")
        || s.contains("proxyconnect")
    {
        "network"
    } else {
        "other"
    }
}

/// The first lines of gh's stderr, without URL credentials or anything that looks like a
/// GitHub token, capped.
pub(crate) fn clean_message(stderr: &str) -> String {
    let text: String = stderr
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .take(3)
        .collect::<Vec<_>>()
        .join(" ");
    let text = scrub_tokens(&crate::commands::redact_credentials(&text));
    if text.chars().count() > 300 {
        let mut s: String = text.chars().take(300).collect();
        s.push('…');
        s
    } else if text.is_empty() {
        "gh 执行失败".into()
    } else {
        text
    }
}

/// Replace GitHub token-shaped words (`ghp_…`, `gho_…`, `github_pat_…`, …) with `***`.
pub(crate) fn scrub_tokens(s: &str) -> String {
    const PREFIXES: &[&str] = &["github_pat_", "ghp_", "gho_", "ghu_", "ghs_", "ghr_"];
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    'outer: while !rest.is_empty() {
        for p in PREFIXES {
            if rest.starts_with(p) {
                let boundary = out
                    .chars()
                    .last()
                    .is_none_or(|c| !(c.is_ascii_alphanumeric() || c == '_'));
                if boundary {
                    let len = rest
                        .find(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
                        .unwrap_or(rest.len());
                    out.push_str("***");
                    rest = &rest[len..];
                    continue 'outer;
                }
            }
        }
        let c = rest.chars().next().unwrap_or_default();
        out.push(c);
        rest = &rest[c.len_utf8()..];
    }
    out
}

// ---- accounts (Settings › GitHub CLI) ----

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GhAccount {
    pub host: String,
    pub login: String,
    /// gh's active account for its host (what plain `gh` commands use).
    pub active: bool,
    /// "success" when the token works; anything else is a failure gh reported.
    pub state: String,
    /// keyring | oauth_token (plain-text config) | GH_TOKEN | …
    pub token_source: String,
    pub git_protocol: String,
    pub scopes: Vec<String>,
    pub error: Option<String>,
    /// What the failure means (classify), when state isn't "success". "network": gh couldn't
    /// reach GitHub to check, so the token may well be fine.
    pub error_kind: Option<&'static str>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GhStatus {
    pub installed: bool,
    pub path: Option<String>,
    pub version: Option<String>,
    pub multi_account: bool,
    pub status_json: bool,
    pub accounts: Vec<GhAccount>,
    /// Token variables GitDiff was started with (names only). GitDiff doesn't use them.
    pub env_tokens: Vec<String>,
    pub error: Option<GhError>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawAccount {
    #[serde(default)]
    host: String,
    #[serde(default)]
    login: String,
    #[serde(default)]
    active: bool,
    #[serde(default)]
    state: String,
    #[serde(default)]
    token_source: String,
    #[serde(default)]
    git_protocol: String,
    #[serde(default)]
    scopes: Option<String>,
    #[serde(default)]
    error: Option<String>,
}

/// Fields picked out by `gh auth status --json hosts --jq`; never the token.
const STATUS_JQ: &str =
    "[.hosts[][] | {host, login, active, state, tokenSource, gitProtocol, scopes, error}]";

/// gh's per-account state "timeout", or an error that is about the connection, is "network";
/// other failures are classified from gh's message.
fn account_error_kind(state: &str, error: Option<&str>) -> Option<&'static str> {
    match state {
        "success" => None,
        "timeout" => Some("network"),
        _ => Some(match classify(error.unwrap_or("")) {
            "other" => "tokenInvalid",
            k => k,
        }),
    }
}

pub(crate) fn parse_status_json(out: &str) -> Option<Vec<GhAccount>> {
    let raw: Vec<RawAccount> = serde_json::from_str(out.trim()).ok()?;
    Some(
        raw.into_iter()
            .filter(|a| valid_login(&a.login) && valid_host(&a.host))
            .map(|a| GhAccount {
                error_kind: account_error_kind(&a.state, a.error.as_deref()),
                host: a.host,
                login: a.login,
                active: a.active,
                state: if a.state.is_empty() {
                    "error".into()
                } else {
                    a.state
                },
                token_source: a.token_source,
                git_protocol: a.git_protocol,
                scopes: a
                    .scopes
                    .unwrap_or_default()
                    .split(',')
                    .map(|s| s.trim().trim_matches('\'').to_string())
                    .filter(|s| !s.is_empty())
                    .collect(),
                error: a.error.map(|e| clean_message(&e)).filter(|e| !e.is_empty()),
            })
            .collect(),
    )
}

/// Plain `gh auth status` output (gh without `--json`):
/// `✓ Logged in to github.com account octo (keyring)` (or `… as octo (…)` before multi-account
/// gh), followed by `- Active account: true`; failures read `X Failed to log in to github.com
/// account octo (keyring)`.
pub(crate) fn parse_status_text(out: &str) -> Vec<GhAccount> {
    let mut accounts: Vec<GhAccount> = Vec::new();
    for line in out.lines().map(str::trim) {
        let (ok, rest) = if let Some(i) = line.find("Logged in to ") {
            (true, &line[i + "Logged in to ".len()..])
        } else if let Some(i) = line.find("Failed to log in to ") {
            (false, &line[i + "Failed to log in to ".len()..])
        } else {
            if let Some(v) = line.strip_prefix("- Active account:") {
                if let Some(a) = accounts.last_mut() {
                    a.active = v.trim() == "true";
                }
            } else if let Some(v) = line.strip_prefix("- Git operations protocol:") {
                if let Some(a) = accounts.last_mut() {
                    a.git_protocol = v.trim().to_string();
                }
            } else if let Some(v) = line.strip_prefix("- Token scopes:") {
                if let Some(a) = accounts.last_mut() {
                    a.scopes = v
                        .split(',')
                        .map(|s| s.trim().trim_matches('\'').to_string())
                        .filter(|s| !s.is_empty())
                        .collect();
                }
            }
            continue;
        };
        let mut words = rest.split_whitespace();
        let Some(host) = words.next() else { continue };
        let Some(sep) = words.next() else { continue };
        if sep != "account" && sep != "as" {
            continue;
        }
        let Some(login) = words.next() else { continue };
        let login = login.trim_end_matches(',');
        if !valid_login(login) {
            continue;
        }
        let source = words
            .next()
            .map(|s| s.trim_matches(|c| c == '(' || c == ')').to_string())
            .unwrap_or_default();
        accounts.push(GhAccount {
            host: host.to_string(),
            login: login.to_string(),
            // Single-account gh prints no "Active account" line: its one account is active.
            active: true,
            state: if ok { "success" } else { "error" }.into(),
            token_source: source,
            git_protocol: String::new(),
            scopes: Vec::new(),
            error: None,
            error_kind: if ok { None } else { Some("tokenInvalid") },
        });
    }
    // Multi-account output has explicit Active lines; keep only the ones gh marked.
    if out.contains("- Active account:") {
        let marked: Vec<bool> = {
            let mut v = Vec::new();
            let mut cur: Option<bool> = None;
            for line in out.lines().map(str::trim) {
                if line.contains("Logged in to ") || line.contains("Failed to log in to ") {
                    if let Some(c) = cur.take() {
                        v.push(c);
                    }
                    cur = Some(false);
                } else if let Some(x) = line.strip_prefix("- Active account:") {
                    cur = Some(x.trim() == "true");
                }
            }
            if let Some(c) = cur {
                v.push(c);
            }
            v
        };
        for (a, m) in accounts.iter_mut().zip(marked) {
            a.active = m;
        }
    }
    accounts
}

fn read_status(caps: &Caps) -> Result<Vec<GhAccount>, GhError> {
    let mut cmd = base(&caps.path);
    if caps.status_json {
        cmd.args(["auth", "status", "--json", "hosts", "--jq", STATUS_JQ]);
        if caps.no_refresh {
            cmd.arg("--no-refresh");
        }
        let out = run(cmd, PROBE_TIMEOUT)?;
        let text = String::from_utf8_lossy(&out.stdout);
        if let Some(list) = parse_status_json(&text) {
            return Ok(list);
        }
        let err = String::from_utf8_lossy(&out.stderr);
        return Err(GhError::new(classify(&err), clean_message(&err)));
    }
    cmd.args(["auth", "status"]);
    let out = run(cmd, PROBE_TIMEOUT)?;
    // Old gh writes the report to stderr (and exits 1 when anything failed).
    let mut text = String::from_utf8_lossy(&out.stdout).into_owned();
    text.push('\n');
    text.push_str(&String::from_utf8_lossy(&out.stderr));
    Ok(parse_status_text(&text))
}

static STATUS: Mutex<Option<(Instant, GhStatus)>> = Mutex::new(None);

pub fn status(refresh: bool) -> GhStatus {
    if !refresh {
        if let Ok(c) = STATUS.lock() {
            if let Some((at, s)) = c.as_ref() {
                if at.elapsed() < STATUS_TTL {
                    return s.clone();
                }
            }
        }
    }
    let env_tokens = ENV_TOKEN_VARS
        .iter()
        .filter(|k| std::env::var_os(k).is_some_and(|v| !v.is_empty()))
        .map(|k| k.to_string())
        .collect();
    let s = match caps(refresh) {
        None => GhStatus {
            installed: false,
            path: None,
            version: None,
            multi_account: false,
            status_json: false,
            accounts: Vec::new(),
            env_tokens,
            error: None,
        },
        Some(c) => {
            let (accounts, error) = match read_status(&c) {
                Ok(a) => (a, None),
                Err(e) => (Vec::new(), Some(e)),
            };
            GhStatus {
                installed: true,
                path: Some(c.path.to_string_lossy().into_owned()),
                version: c.version.clone(),
                multi_account: c.multi_account,
                status_json: c.status_json,
                accounts,
                env_tokens,
                error,
            }
        }
    };
    // A failed read (offline, slow keychain) is not remembered: the next call asks gh again.
    if let Ok(mut c) = STATUS.lock() {
        let offline = s.accounts.iter().any(|a| a.error_kind == Some("network"));
        *c = if s.error.is_none() && !offline {
            Some((Instant::now(), s.clone()))
        } else {
            None
        };
    }
    s
}

#[tauri::command]
pub async fn gh_status(refresh: bool) -> Result<GhStatus, String> {
    tauri::async_runtime::spawn_blocking(move || status(refresh))
        .await
        .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn version_and_login() {
        assert_eq!(
            parse_version("gh version 2.106.0 (2026-11-25)\nhttps://github.com/cli/cli/releases/tag/v2.106.0\n"),
            Some("2.106.0".into())
        );
        assert_eq!(parse_version("gh version 2.40.1\n"), Some("2.40.1".into()));
        assert_eq!(parse_version("something else"), None);
        assert!(valid_login("hodge1997"));
        assert!(valid_login("octo-cat"));
        assert!(valid_login("jane_acme"));
        assert!(!valid_login("-x"));
        assert!(!valid_login(""));
        assert!(!valid_login("a b"));
        assert!(!valid_login("a/b"));
    }

    #[test]
    fn classifies_gh_errors() {
        assert_eq!(
            classify("GraphQL: Could not resolve to a Repository with the name 'AfterShip/x'. (repository)"),
            "noAccess"
        );
        assert_eq!(
            classify("HTTP 404: Not Found (https://api.github.com/repos/a/b)"),
            "noAccess"
        );
        assert_eq!(
            classify("GraphQL: Resource protected by organization SAML enforcement. You must grant your OAuth token access to this organization."),
            "sso"
        );
        assert_eq!(
            classify("HTTP 401: Bad credentials (https://api.github.com/graphql)"),
            "tokenInvalid"
        );
        assert_eq!(
            classify("HTTP 403: Resource not accessible by personal access token"),
            "noAccess"
        );
        // an IP allow list or similar refusal is not "try another account"
        assert_eq!(
            classify("HTTP 403: Although you appear to have the correct authorization credentials, the organization has an IP allow list enabled"),
            "other"
        );
        assert_eq!(
            classify("GraphQL: API rate limit exceeded for user ID 1."),
            "rateLimited"
        );
        assert_eq!(
            classify("To get started with GitHub CLI, please run:  gh auth login\nAlternatively, populate the GH_TOKEN environment variable"),
            "notLoggedIn"
        );
        assert_eq!(
            classify("error connecting to api.github.com\ncheck your internet connection or https://githubstatus.com"),
            "network"
        );
        assert_eq!(
            classify("GraphQL: Resource not accessible by personal access token (repository.pullRequests.nodes.0.statusCheckRollup)"),
            "noAccess"
        );
        assert_eq!(classify("something odd"), "other");
    }

    #[test]
    fn messages_never_carry_tokens() {
        assert_eq!(scrub_tokens("bad ghp_abcDEF123 here"), "bad *** here");
        assert_eq!(scrub_tokens("x=github_pat_11AA_bb"), "x=***");
        assert_eq!(scrub_tokens("myghp_notatoken"), "myghp_notatoken");
        assert_eq!(scrub_tokens("令牌 gho_x1 失效"), "令牌 *** 失效");
        let m = clean_message("fatal: https://user:secret@github.com/a/b\n\nline2\nline3\nline4");
        assert!(!m.contains("secret"));
        assert!(!m.contains("line4"));
        assert_eq!(clean_message(""), "gh 执行失败");
    }

    #[test]
    fn parses_status_json() {
        let out = r#"[{"active":true,"error":null,"gitProtocol":"https","host":"github.com","login":"hodgekou","scopes":"delete_repo, gist, read:org, repo, workflow","state":"success","tokenSource":"keyring"},
            {"active":false,"error":"The token in keyring is invalid.","gitProtocol":"ssh","host":"github.com","login":"hodge1997","scopes":null,"state":"error","tokenSource":"keyring"},
            {"active":true,"host":"","login":"x","state":"success"}]"#;
        let a = parse_status_json(out).unwrap();
        assert_eq!(a.len(), 2);
        assert_eq!(a[0].login, "hodgekou");
        assert!(a[0].active);
        assert_eq!(
            a[0].scopes,
            ["delete_repo", "gist", "read:org", "repo", "workflow"]
        );
        assert_eq!(a[1].state, "error");
        assert_eq!(
            a[1].error.as_deref(),
            Some("The token in keyring is invalid.")
        );
        assert!(a[1].scopes.is_empty());
        assert_eq!(a[0].error_kind, None);
        assert_eq!(a[1].error_kind, Some("tokenInvalid"));
        // offline: gh still exits 0 and marks each account failed with the connection error
        let off = r#"[{"active":true,"error":"proxyconnect tcp: dial tcp 127.0.0.1:9: connect: connection refused","host":"github.com","login":"hodgekou","state":"error","tokenSource":"keyring"},
            {"active":false,"host":"github.com","login":"hodge1997","state":"timeout","tokenSource":"keyring"}]"#;
        let a = parse_status_json(off).unwrap();
        assert_eq!(a[0].error_kind, Some("network"));
        assert_eq!(a[1].error_kind, Some("network"));
        assert!(parse_status_json("not json").is_none());
    }

    #[test]
    fn parses_status_text_old_and_multi_account() {
        let multi = "github.com\n  ✓ Logged in to github.com account hodgekou (keyring)\n  - Active account: true\n  - Git operations protocol: https\n  - Token: gho_************************************\n  - Token scopes: 'gist', 'read:org', 'repo'\n\n  X Failed to log in to github.com account hodge1997 (keyring)\n  - Active account: false\n  - The token in keyring is invalid.\n";
        let a = parse_status_text(multi);
        assert_eq!(a.len(), 2);
        assert_eq!(
            (a[0].login.as_str(), a[0].active, a[0].state.as_str()),
            ("hodgekou", true, "success")
        );
        assert_eq!(a[0].scopes, ["gist", "read:org", "repo"]);
        assert_eq!(a[0].git_protocol, "https");
        assert_eq!(a[0].token_source, "keyring");
        assert_eq!(
            (a[1].login.as_str(), a[1].active, a[1].state.as_str()),
            ("hodge1997", false, "error")
        );

        let old = "github.com\n  ✓ Logged in to github.com as octocat (/Users/me/.config/gh/hosts.yml)\n  ✓ Git operations for github.com configured to use https protocol.\n";
        let a = parse_status_text(old);
        assert_eq!(a.len(), 1);
        assert_eq!(a[0].login, "octocat");
        assert!(a[0].active);
        assert!(parse_status_text("You are not logged into any GitHub hosts.").is_empty());
    }
}
