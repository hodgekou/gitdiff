//! Links to this project's GitHub repository, its sibling projects and the author profile
//! (macOS app menu, and Settings ▸ About and the in-app menu through the `open_link`
//! command), plus one-click starring of this app's own repository via local `gh` CLI
//! (`star_self_repo`).
//!
//! The catalog is `src/lib/products.json`, embedded at compile time and shared with the
//! frontend (`src/lib/products.ts`), so names and addresses exist in one place. The
//! frontend passes a catalog id, never a URL, so only catalog addresses can be opened;
//! `star_self_repo` takes no repository argument at all and only targets `catalog.own()`.

use crate::{env, git};
use serde::Deserialize;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::OnceLock;
use std::time::{Duration, Instant};
use tauri::AppHandle;
use tauri_plugin_opener::OpenerExt;

/// Maximum time to wait for `gh api` before killing it and letting the frontend fall back
/// to opening the repository in the default browser.
const STAR_TIMEOUT: Duration = Duration::from_secs(5);

/// Id of the author profile link ("All projects by hodgekou").
pub const PROFILE: &str = "profile";

#[derive(Deserialize)]
pub struct Product {
    pub id: String,
    /// Shown in the macOS app menu only; other platforms have no menu bar.
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    pub name: String,
    pub url: String,
}

#[derive(Deserialize)]
pub struct Catalog {
    /// Id of this app's own entry in `products`.
    #[serde(rename = "self")]
    own: String,
    profile: String,
    products: Vec<Product>,
}

impl Catalog {
    /// This app's own entry.
    pub fn own(&self) -> Option<&Product> {
        self.products.iter().find(|p| p.id == self.own)
    }

    /// `owner/repo` slug of this app's own GitHub repository.
    pub fn own_github_slug(&self) -> Option<&str> {
        self.own().and_then(|p| github_slug(&p.url))
    }

    /// Every other project, in catalog order.
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    pub fn siblings(&self) -> impl Iterator<Item = &Product> {
        self.products.iter().filter(|p| p.id != self.own)
    }

    /// Address for a product id or [`PROFILE`].
    pub fn url(&self, id: &str) -> Option<&str> {
        if id == PROFILE {
            return Some(&self.profile);
        }
        self.products
            .iter()
            .find(|p| p.id == id)
            .map(|p| p.url.as_str())
    }
}

fn parse(json: &str) -> Result<Catalog, String> {
    let catalog: Catalog = serde_json::from_str(json).map_err(|e| e.to_string())?;
    if catalog.own().is_none() {
        return Err(format!("no product with id \"{}\"", catalog.own));
    }
    Ok(catalog)
}

/// The embedded catalog. `None` only if `products.json` is malformed, which the tests
/// below rule out; callers then simply offer no links.
pub fn catalog() -> Option<&'static Catalog> {
    static CATALOG: OnceLock<Option<Catalog>> = OnceLock::new();
    CATALOG
        .get_or_init(|| parse(include_str!("../../src/lib/products.json")).ok())
        .as_ref()
}

/// Open a catalog link in the default browser.
pub fn open<R: tauri::Runtime>(app: &AppHandle<R>, id: &str) -> Result<(), String> {
    let url = catalog()
        .and_then(|c| c.url(id))
        .ok_or_else(|| format!("unknown link: {id}"))?;
    app.opener()
        .open_url(url, None::<&str>)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn open_link(app: AppHandle, id: String) -> Result<(), String> {
    open(&app, &id)
}

/// Extract `<owner>/<repo>` from `https://github.com/<owner>/<repo>`, rejecting any extra
/// path segments, query/fragment, or unsafe characters.
pub fn github_slug(url: &str) -> Option<&str> {
    let rest = url.strip_prefix("https://github.com/")?;
    let (owner, repo) = rest.split_once('/')?;
    if owner.is_empty() || repo.is_empty() || repo.contains('/') {
        return None;
    }
    let valid = |s: &str| {
        !s.starts_with('-')
            && s != "."
            && s != ".."
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
    };
    (valid(owner) && valid(repo)).then_some(rest)
}

fn find_gh() -> Option<PathBuf> {
    if let Some(p) = env::find_executable("gh") {
        return Some(p);
    }
    #[cfg(unix)]
    {
        for candidate in ["/opt/homebrew/bin/gh", "/usr/local/bin/gh"] {
            let p = Path::new(candidate);
            if env::is_executable(p) {
                return Some(p.to_path_buf());
            }
        }
    }
    #[cfg(windows)]
    {
        let candidates = [
            ("ProgramFiles", r"GitHub CLI\gh.exe"),
            ("ProgramFiles(x86)", r"GitHub CLI\gh.exe"),
            ("ProgramW6432", r"GitHub CLI\gh.exe"),
            ("LOCALAPPDATA", r"Programs\GitHub CLI\gh.exe"),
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

fn star_args(slug: &str) -> [String; 7] {
    [
        "api".into(),
        "--hostname".into(),
        "github.com".into(),
        "-X".into(),
        "PUT".into(),
        format!("user/starred/{slug}"),
        "--silent".into(),
    ]
}

fn run_with_timeout(mut cmd: Command, timeout: Duration) -> bool {
    let Ok(mut child) = cmd.spawn() else {
        return false;
    };
    let deadline = Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return status.success(),
            Ok(None) if Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(25));
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return false;
            }
        }
    }
}

fn star_with_gh(gh: &Path, slug: &str, timeout: Duration) -> bool {
    let mut cmd = Command::new(gh);
    git::hide_window(&mut cmd);
    cmd.args(star_args(slug))
        .env("PATH", env::shell_path())
        .envs(
            env::imported_vars()
                .iter()
                .map(|(k, v)| (k.as_str(), v.as_str())),
        )
        .env("GH_PROMPT_DISABLED", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    run_with_timeout(cmd, timeout)
}

fn star_self_sync() -> bool {
    let Some(slug) = catalog().and_then(|c| c.own_github_slug()) else {
        return false;
    };
    let Some(gh) = find_gh() else {
        return false;
    };
    star_with_gh(&gh, slug, STAR_TIMEOUT)
}

/// Try to star this app's own repository via the local `gh` CLI. Takes no repository
/// parameter (the target comes strictly from the embedded catalog) and never exposes
/// output or credentials. Returns `false` on any unavailable/failure/timeout condition so
/// the frontend can silently fall back to opening the repository in the default browser.
#[tauri::command]
pub async fn star_self_repo() -> bool {
    tauri::async_runtime::spawn_blocking(star_self_sync)
        .await
        .unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn embedded_catalog_is_valid() {
        let c = catalog().expect("src/lib/products.json parses and names its own product");
        let own = c.own().unwrap();
        assert_eq!(own.name, "GitDiff");
        assert_eq!(own.url, "https://github.com/hodgekou/gitdiff");
        assert_eq!(c.url(PROFILE), Some("https://github.com/hodgekou"));
    }

    #[test]
    fn siblings_are_the_other_projects_with_their_exact_addresses() {
        let c = catalog().unwrap();
        let siblings: Vec<(&str, &str)> = c
            .siblings()
            .map(|p| (p.name.as_str(), p.url.as_str()))
            .collect();
        assert_eq!(
            siblings,
            [
                ("Doorman", "https://github.com/hodgekou/doorman"),
                ("Keyfari", "https://github.com/hodgekou/keyfari"),
                (
                    "weread2notion-AI",
                    "https://github.com/hodgekou/weread2notion-AI"
                ),
            ]
        );
    }

    #[test]
    fn only_catalog_links_resolve() {
        let c = catalog().unwrap();
        for p in &c.products {
            assert_ne!(p.id, PROFILE);
            assert_eq!(c.url(&p.id), Some(p.url.as_str()));
            assert!(
                p.url.starts_with("https://github.com/hodgekou/"),
                "{}",
                p.url
            );
        }
        assert_eq!(c.url("https://example.com"), None);
        assert_eq!(c.url(""), None);
    }

    #[test]
    fn a_catalog_without_its_own_product_is_rejected() {
        let json = r#"{"self":"x","profile":"https://github.com/hodgekou","products":[]}"#;
        assert!(parse(json).is_err());
    }

    #[test]
    fn own_github_slug_matches_whitelist_and_rejects_malformed_urls() {
        let c = catalog().unwrap();
        assert_eq!(c.own_github_slug(), Some("hodgekou/gitdiff"));
        assert_eq!(
            github_slug("https://github.com/hodgekou/gitdiff"),
            Some("hodgekou/gitdiff")
        );
        assert_eq!(
            github_slug("https://github.com/hodgekou/weread2notion-AI"),
            Some("hodgekou/weread2notion-AI")
        );
        for bad in [
            "http://github.com/hodgekou/gitdiff",
            "https://example.com/hodgekou/gitdiff",
            "https://github.com/hodgekou",
            "https://github.com/hodgekou/",
            "https://github.com/hodgekou/gitdiff/issues",
            "https://github.com/hodgekou/gitdiff?foo=bar",
            "https://github.com/hodgekou/..",
            "https://github.com/-bad/gitdiff",
            "https://github.com/hodgekou/gitdiff;rm",
        ] {
            assert_eq!(github_slug(bad), None, "{bad}");
        }
    }

    #[test]
    fn star_args_are_pure_argv_for_github_api() {
        assert_eq!(
            star_args("hodgekou/gitdiff"),
            [
                "api",
                "--hostname",
                "github.com",
                "-X",
                "PUT",
                "user/starred/hodgekou/gitdiff",
                "--silent",
            ]
        );
    }

    #[cfg(unix)]
    #[test]
    fn star_with_gh_invokes_expected_argv_and_enforces_timeout() {
        use std::os::unix::fs::PermissionsExt;

        let dir = std::env::temp_dir().join(format!(
            "gitdiff-star-test-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();

        let make_script = |name: &str, body: &str| {
            let p = dir.join(name);
            std::fs::write(&p, format!("#!/bin/sh\n{body}\n")).unwrap();
            let mut perm = std::fs::metadata(&p).unwrap().permissions();
            perm.set_mode(0o755);
            std::fs::set_permissions(&p, perm).unwrap();
            p
        };

        let log_path = dir.join("args.txt");
        let ok_script = make_script(
            "gh-ok",
            &format!("printf '%s\\n' \"$@\" > \"{}\"\nexit 0", log_path.display()),
        );
        assert!(star_with_gh(
            &ok_script,
            "hodgekou/gitdiff",
            Duration::from_secs(2)
        ));
        let recorded = std::fs::read_to_string(&log_path).unwrap();
        let lines: Vec<&str> = recorded.lines().collect();
        assert_eq!(
            lines,
            vec![
                "api",
                "--hostname",
                "github.com",
                "-X",
                "PUT",
                "user/starred/hodgekou/gitdiff",
                "--silent",
            ]
        );

        let fail_script = make_script("gh-fail", "exit 1");
        assert!(!star_with_gh(
            &fail_script,
            "hodgekou/gitdiff",
            Duration::from_secs(2)
        ));

        let slow_script = make_script("gh-slow", "sleep 5");
        let started = Instant::now();
        assert!(!star_with_gh(
            &slow_script,
            "hodgekou/gitdiff",
            Duration::from_millis(150)
        ));
        assert!(started.elapsed() < Duration::from_secs(2));

        let _ = std::fs::remove_dir_all(&dir);
    }
}
