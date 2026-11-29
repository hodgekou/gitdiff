//! Process environment helpers.
//!
//! On macOS an app launched from Finder/Dock gets a minimal environment: no Homebrew
//! PATH (hooks need node, husky, gpg, ...), no proxy variables, no `SSH_AUTH_SOCK` of a
//! custom agent (1Password, ...), no `GIT_SSH_COMMAND`. Like VS Code's `shellEnv.ts`, we
//! run the user's shell once (interactive + login), dump its whole environment
//! NUL-separated between unique markers, and pass an allowlisted subset to git.
//!
//! PATH is always sanitized to absolute entries only: git runs with the opened repo as
//! its working directory, so an entry like `.`, `bin` or `./node_modules/.bin` would let
//! a cloned repository ship its own `bin/git` (or `ssh`, ...) and have us run it.

use std::path::{Path, PathBuf};
use std::sync::OnceLock;

struct ShellEnv {
    /// Sanitized PATH (absolute entries only, de-duplicated).
    path: String,
    /// Allowlisted variables imported from the login shell (never PATH).
    vars: Vec<(String, String)>,
}

static SHELL_ENV: OnceLock<ShellEnv> = OnceLock::new();

fn shell_env() -> &'static ShellEnv {
    SHELL_ENV.get_or_init(resolve)
}

/// PATH to use for spawned processes (absolute entries only). The first call may take
/// up to ~10s on Unix (hard timeout; a misbehaving shell only costs us its environment,
/// it never blocks git forever).
pub fn shell_path() -> &'static str {
    &shell_env().path
}

/// Allowlisted variables from the user's login shell (proxies, ssh agent, locale, ...)
/// to set on git children. Empty on Windows, where GUI apps inherit the user env.
pub fn imported_vars() -> &'static [(String, String)] {
    &shell_env().vars
}

/// A variable as git will see it: the login-shell value if imported, else our own.
pub fn effective_var(name: &str) -> Option<String> {
    imported_vars()
        .iter()
        .find(|(k, _)| k == name)
        .map(|(_, v)| v.clone())
        .or_else(|| std::env::var(name).ok())
        .filter(|v| !v.is_empty())
}

/// Kick off environment resolution in the background so the first git call doesn't wait.
pub fn warm_up() {
    std::thread::spawn(|| {
        let _ = shell_env();
    });
}

/// Keep only absolute PATH entries (de-duplicated, order preserved). `windows` selects
/// the Windows rules: `C:\x`, `C:/x` and UNC `\\srv\share` are absolute; `C:x`
/// (drive-relative), `\x` (root of the current drive) and `x` are not. Surrounding
/// quotes, which Windows tolerates in PATH, are removed.
pub fn sanitize_path_entries<'a>(
    entries: impl IntoIterator<Item = &'a str>,
    windows: bool,
) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for raw in entries {
        let e = if windows {
            raw.trim().trim_matches('"')
        } else {
            raw
        };
        if e.is_empty() || e.contains('\0') {
            continue;
        }
        let ok = if windows {
            is_windows_absolute(e)
        } else {
            e.starts_with('/')
        };
        let dup = out.iter().any(|x| {
            if windows {
                x.eq_ignore_ascii_case(e)
            } else {
                x == e
            }
        });
        if ok && !dup {
            out.push(e.to_string());
        }
    }
    out
}

fn is_windows_absolute(e: &str) -> bool {
    let b = e.as_bytes();
    let drive = b.len() >= 3
        && b[0].is_ascii_alphabetic()
        && b[1] == b':'
        && (b[2] == b'\\' || b[2] == b'/');
    let unc = b.len() > 2
        && (e.starts_with(r"\\") || e.starts_with("//"))
        && b[2] != b'\\'
        && b[2] != b'/';
    drive || unc
}

#[cfg(windows)]
const PATH_SEP: char = ';';
#[cfg(not(windows))]
const PATH_SEP: char = ':';

/// Locate an executable by searching the sanitized PATH. `name` must be a bare file
/// name; on Windows `.exe` is appended when it has no extension.
pub fn find_executable(name: &str) -> Option<PathBuf> {
    if name.is_empty() || name.contains(['/', '\\']) {
        return None;
    }
    #[cfg(windows)]
    let with_ext = if Path::new(name).extension().is_none() {
        format!("{name}.exe")
    } else {
        name.to_string()
    };
    #[cfg(windows)]
    let name = with_ext.as_str();
    shell_path()
        .split(PATH_SEP)
        .filter(|d| !d.is_empty())
        .map(|d| Path::new(d).join(name))
        .find(|p| is_executable(p))
}

/// Existing, non-directory, executable file. On Windows app execution aliases
/// (WindowsApps `pwsh.exe`, ...) are reparse points that cannot always be followed, so
/// the link's own metadata counts too.
pub fn is_executable(p: &Path) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::metadata(p).is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
    }
    #[cfg(not(unix))]
    {
        std::fs::metadata(p)
            .or_else(|_| std::fs::symlink_metadata(p))
            .is_ok_and(|m| !m.is_dir())
    }
}

/// Variables copied from the login shell to git children.
#[cfg_attr(not(any(unix, test)), allow(dead_code))]
fn allowed_var(k: &str) -> bool {
    const EXACT: &[&str] = &[
        "HOME",
        "LANG",
        "LC_ALL",
        "LC_CTYPE",
        "http_proxy",
        "https_proxy",
        "all_proxy",
        "no_proxy",
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "ALL_PROXY",
        "NO_PROXY",
        "SSH_AUTH_SOCK",
        "SSH_AGENT_PID",
        "GIT_SSH_COMMAND",
        "GIT_SSH",
        "GIT_SSH_VARIANT",
        "GNUPGHOME",
        "XDG_CONFIG_HOME",
    ];
    EXACT.contains(&k)
}

/// Parse `<start>K=V\0K=V\0...<end>` (output of `env -0` between markers); anything a
/// noisy rc file prints before/after the markers is ignored. None if a marker is missing.
#[cfg_attr(not(any(unix, test)), allow(dead_code))]
fn parse_env_dump(out: &[u8], start: &str, end: &str) -> Option<Vec<(String, String)>> {
    let text = String::from_utf8_lossy(out);
    let s = text.find(start)? + start.len();
    let e = s + text[s..].find(end)?;
    let vars = text[s..e]
        .split('\0')
        .filter_map(|kv| {
            let (k, v) = kv.split_once('=')?;
            let k = k.trim_start_matches(['\n', '\r']);
            (!k.is_empty()).then(|| (k.to_string(), v.to_string()))
        })
        .collect();
    Some(vars)
}

/// Arguments that make `shell` run `script` as an interactive login shell.
#[cfg_attr(not(any(unix, test)), allow(dead_code))]
fn shell_args(shell: &str, script: &str) -> Vec<String> {
    let name = Path::new(shell)
        .file_name()
        .map(|n| n.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_default();
    if matches!(name.as_str(), "csh" | "tcsh") {
        // csh/tcsh reject `-l` combined with other flags (`-ilc` fails); `-i` alone still
        // reads ~/.cshrc / ~/.tcshrc, which is where csh users set their environment.
        vec!["-ic".into(), script.into()]
    } else {
        // bash, zsh, sh, ksh, fish, nu, xonsh all accept separate flags.
        vec!["-i".into(), "-l".into(), "-c".into(), script.into()]
    }
}

#[cfg(unix)]
fn resolve() -> ShellEnv {
    use std::io::Read;
    use std::process::{Command, Stdio};
    use std::sync::mpsc;
    use std::time::{Duration, SystemTime, UNIX_EPOCH};

    let current = std::env::var("PATH").unwrap_or_default();
    let shell = std::env::var("SHELL")
        .ok()
        .filter(|s| s.starts_with('/') && Path::new(s).is_file())
        .unwrap_or_else(|| "/bin/zsh".to_string());
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or_default();
    let start = format!("__GITDIFF_ENV_{}_{nonce}_S__", std::process::id());
    let end = format!("__GITDIFF_ENV_{}_{nonce}_E__", std::process::id());
    // The dump itself runs in /bin/sh so the same script works in every user shell
    // (POSIX shells, csh, fish and nushell all understand `/bin/sh -c '...'`); the
    // markers contain only [A-Z0-9_] so they need no quoting anywhere.
    let script = format!("/bin/sh -c 'printf %s {start}; /usr/bin/env -0; printf %s {end}'");

    let child = Command::new(&shell)
        .args(shell_args(&shell, &script))
        // Lets users skip slow rc sections, like VSCODE_RESOLVING_ENVIRONMENT.
        .env("GITDIFF_RESOLVING_ENVIRONMENT", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn();
    let mut imported: Vec<(String, String)> = Vec::new();
    if let Ok(mut child) = child {
        // Read on a separate thread: a hanging rc file (or a background process that
        // inherited stdout) must never block us. The reader reports as soon as the end
        // marker shows up, without waiting for EOF.
        let (tx, rx) = mpsc::channel::<Vec<u8>>();
        if let Some(mut stdout) = child.stdout.take() {
            let (start, end) = (start.clone(), end.clone());
            std::thread::spawn(move || {
                let mut out = Vec::new();
                let mut buf = [0u8; 8192];
                loop {
                    match stdout.read(&mut buf) {
                        Ok(0) | Err(_) => break,
                        Ok(n) => {
                            out.extend_from_slice(&buf[..n]);
                            if parse_env_dump(&out, &start, &end).is_some() {
                                break;
                            }
                        }
                    }
                }
                let _ = tx.send(out);
            });
        }
        // nvm / conda / oh-my-zsh can make an interactive shell take several seconds.
        let out = rx.recv_timeout(Duration::from_secs(10)).unwrap_or_default();
        // Done with the shell either way; don't leave it running (kill on an exited
        // child is harmless, and wait reaps it).
        let _ = child.kill();
        let _ = child.wait();
        if let Some(vars) = parse_env_dump(&out, &start, &end) {
            imported = vars;
        }
    }

    let shell_path = imported
        .iter()
        .find(|(k, _)| k == "PATH")
        .map(|(_, v)| v.clone())
        .unwrap_or_default();
    // Merge: login-shell PATH first, then anything else we inherited, then common dirs.
    let extra = [
        "/opt/homebrew/bin",
        "/usr/local/bin",
        "/usr/bin",
        "/bin",
        "/usr/sbin",
        "/sbin",
    ];
    let path = sanitize_path_entries(
        shell_path
            .split(':')
            .chain(current.split(':'))
            .chain(extra.iter().copied()),
        false,
    )
    .join(":");
    let vars = imported
        .into_iter()
        .filter(|(k, v)| allowed_var(k) && !v.is_empty())
        .collect();
    ShellEnv { path, vars }
}

#[cfg(not(unix))]
fn resolve() -> ShellEnv {
    let current = std::env::var("PATH").unwrap_or_default();
    ShellEnv {
        path: sanitize_path_entries(current.split(';'), true).join(";"),
        vars: Vec::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unix_path_keeps_only_absolute_entries() {
        let p = ".:bin:./node_modules/.bin::/usr/bin:~/bin:/opt/homebrew/bin:/usr/bin";
        assert_eq!(
            sanitize_path_entries(p.split(':'), false),
            vec!["/usr/bin", "/opt/homebrew/bin"]
        );
    }

    #[test]
    fn windows_path_keeps_only_absolute_entries() {
        let p = r#"C:\Windows\system32;.;bin;C:foo;\rooted;"C:\Program Files\Git\cmd";D:/tools;\\srv\share\bin;c:\windows\System32;;\\?\C:\x"#;
        assert_eq!(
            sanitize_path_entries(p.split(';'), true),
            vec![
                r"C:\Windows\system32",
                r"C:\Program Files\Git\cmd",
                "D:/tools",
                r"\\srv\share\bin",
                // Verbatim paths are absolute too.
                r"\\?\C:\x",
            ]
        );
    }

    #[test]
    fn parses_env_dump_between_markers() {
        let mut out = b"rc noise\nWelcome!\n__S__".to_vec();
        out.extend_from_slice(
            b"PATH=/usr/bin:/bin\0https_proxy=http://p:8080\0MULTI=a\nb=c\0EMPTY=\0",
        );
        out.extend_from_slice(b"__E__trailing");
        let vars = parse_env_dump(&out, "__S__", "__E__").unwrap();
        assert_eq!(
            vars,
            vec![
                ("PATH".to_string(), "/usr/bin:/bin".to_string()),
                ("https_proxy".to_string(), "http://p:8080".to_string()),
                ("MULTI".to_string(), "a\nb=c".to_string()),
                ("EMPTY".to_string(), String::new()),
            ]
        );
        assert!(parse_env_dump(b"__S__PATH=/x", "__S__", "__E__").is_none());
        assert!(parse_env_dump(b"PATH=/x__E__", "__S__", "__E__").is_none());
    }

    #[test]
    fn allowlist() {
        assert!(allowed_var("SSH_AUTH_SOCK"));
        assert!(allowed_var("https_proxy"));
        assert!(allowed_var("GIT_SSH_COMMAND"));
        assert!(!allowed_var("PATH"));
        assert!(!allowed_var("GIT_DIR"));
        assert!(!allowed_var("GIT_ASKPASS"));
        assert!(!allowed_var("DYLD_INSERT_LIBRARIES"));
    }

    #[test]
    fn shell_flags() {
        assert_eq!(shell_args("/bin/tcsh", "x"), vec!["-ic", "x"]);
        assert_eq!(shell_args("/bin/csh", "x"), vec!["-ic", "x"]);
        assert_eq!(shell_args("/bin/zsh", "x"), vec!["-i", "-l", "-c", "x"]);
        assert_eq!(
            shell_args("/opt/homebrew/bin/fish", "x"),
            vec!["-i", "-l", "-c", "x"]
        );
    }

    /// The real dump works with the shells available on this machine.
    #[cfg(unix)]
    #[test]
    fn dump_script_works_in_real_shells() {
        use std::process::Command;
        for sh in ["/bin/sh", "/bin/bash", "/bin/zsh", "/bin/tcsh", "/bin/csh"] {
            if !Path::new(sh).exists() {
                continue;
            }
            let script = "/bin/sh -c 'printf %s __S__; /usr/bin/env -0; printf %s __E__'";
            let out = Command::new(sh)
                .args(shell_args(sh, script))
                .env("GITDIFF_TEST_VAR", "a b\nc")
                .stdin(std::process::Stdio::null())
                .output()
                .unwrap();
            let vars = parse_env_dump(&out.stdout, "__S__", "__E__").unwrap_or_else(|| {
                panic!(
                    "{sh}: no dump in {:?}",
                    String::from_utf8_lossy(&out.stdout)
                )
            });
            assert!(
                vars.iter()
                    .any(|(k, v)| k == "GITDIFF_TEST_VAR" && v == "a b\nc"),
                "{sh}"
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn resolved_path_is_absolute_and_git_found() {
        assert!(shell_path().split(':').all(|e| e.starts_with('/')));
        let git = find_executable("git").expect("git on PATH");
        assert!(git.is_absolute());
        assert!(find_executable("../git").is_none());
    }
}
