//! Input validation for everything that reaches a git argv.

use std::path::{Component, Path, PathBuf};

use crate::git;

/// Canonical absolute directory for a repository (or any folder we run git in).
pub fn dir(p: &str) -> Result<PathBuf, String> {
    if p.is_empty() || p.contains('\0') || p.len() > 4096 {
        return Err("无效的路径".into());
    }
    let pb = PathBuf::from(p);
    if !pb.is_absolute() {
        return Err(format!("需要绝对路径：{p}"));
    }
    let canon = std::fs::canonicalize(&pb).map_err(|e| format!("{p}: {e}"))?;
    if !canon.is_dir() {
        return Err(format!("不是目录：{p}"));
    }
    Ok(simplify(canon))
}

/// An absolute path that need not exist (a worktree git still lists although its
/// directory is gone, or one about to be created). Being absolute it can never be
/// parsed as an option. No `..`; the part that exists is canonicalized (so `/tmp/x`
/// and `/private/tmp/x` compare equal), the rest is kept as given.
pub fn abs_path(p: &str) -> Result<PathBuf, String> {
    if p.is_empty() || p.contains('\0') || p.len() > 4096 {
        return Err("无效的路径".into());
    }
    let pb = PathBuf::from(p);
    if !pb.is_absolute() {
        return Err(format!("需要绝对路径：{p}"));
    }
    if pb.components().any(|c| matches!(c, Component::ParentDir)) {
        return Err(format!("非法的路径：{p}"));
    }
    // Drops `.` components and repeated separators.
    let pb: PathBuf = pb.components().collect();
    let mut missing = Vec::new();
    let mut cur = pb.as_path();
    loop {
        if let Ok(canon) = std::fs::canonicalize(cur) {
            let mut out = simplify(canon);
            out.extend(missing.iter().rev());
            return Ok(out);
        }
        match (cur.parent(), cur.file_name()) {
            (Some(parent), Some(name)) => {
                missing.push(name);
                cur = parent;
            }
            _ => return Ok(pb.clone()),
        }
    }
}

/// Target of a directory git is about to create (`git worktree add <path>`): an
/// `abs_path` without control characters that is not a file and not a non-empty
/// directory.
pub fn new_dir(p: &str) -> Result<PathBuf, String> {
    if p.chars().any(|c| c.is_control()) {
        return Err("无效的路径".into());
    }
    let path = abs_path(p)?;
    if path.file_name().is_none() {
        return Err(format!("非法的路径：{p}"));
    }
    match std::fs::symlink_metadata(&path) {
        Err(_) => Ok(path),
        Ok(m) if m.is_dir() => {
            let empty = std::fs::read_dir(&path)
                .map_err(|e| format!("{p}: {e}"))?
                .next()
                .is_none();
            if empty {
                Ok(path)
            } else {
                Err(format!("目标目录已存在且不为空：{}", path.display()))
            }
        }
        Ok(_) => Err(format!("目标路径已存在且不是目录：{}", path.display())),
    }
}

/// Strip the Windows verbatim prefix that canonicalize produces: `\\?\C:\x` becomes
/// `C:\x` and `\\?\UNC\server\share\x` (network shares, mapped drives) becomes
/// `\\server\share\x`, so paths compare equal to what git and the user see.
pub fn simplify(p: PathBuf) -> PathBuf {
    #[cfg(windows)]
    {
        if let Some(s) = simplify_verbatim(&p.to_string_lossy()) {
            return PathBuf::from(s);
        }
    }
    p
}

#[cfg_attr(not(any(windows, test)), allow(dead_code))]
fn simplify_verbatim(s: &str) -> Option<String> {
    let rest = s.strip_prefix(r"\\?\")?;
    if let Some(unc) = rest.strip_prefix(r"UNC\") {
        return (!unc.is_empty()).then(|| format!(r"\\{unc}"));
    }
    if rest.len() >= 2 && rest.as_bytes()[1] == b':' {
        return Some(rest.to_string());
    }
    None
}

/// A path relative to the repository root that cannot escape it.
pub fn rel_path(p: &str) -> Result<String, String> {
    if p.is_empty() || p.contains('\0') || p.len() > 4096 {
        return Err("无效的文件路径".into());
    }
    if p.starts_with('/') || p.starts_with('\\') {
        return Err(format!("文件路径必须是相对路径：{p}"));
    }
    for comp in Path::new(p).components() {
        match comp {
            Component::Normal(_) | Component::CurDir => {}
            _ => return Err(format!("非法的文件路径：{p}")),
        }
    }
    Ok(p.to_string())
}

pub fn rel_paths(ps: &[String]) -> Result<Vec<String>, String> {
    ps.iter().map(|p| rel_path(p)).collect()
}

/// Like `rel_path`, but also rejects paths that denote the repository root itself
/// (`.`, `./`, `./.`), for destructive commands that must never act on everything.
pub fn rel_file_path(p: &str) -> Result<String, String> {
    let p = rel_path(p)?;
    if Path::new(&p)
        .components()
        .all(|c| matches!(c, Component::CurDir))
    {
        return Err(format!("非法的文件路径：{p}"));
    }
    Ok(p)
}

pub fn rel_file_paths(ps: &[String]) -> Result<Vec<String>, String> {
    ps.iter().map(|p| rel_file_path(p)).collect()
}

/// A revision expression (sha, ref name, `HEAD~1`, ...). Must not look like an option.
pub fn rev(s: &str) -> Result<String, String> {
    let ok = !s.is_empty()
        && s.len() <= 1024
        && !s.starts_with('-')
        && !s
            .chars()
            .any(|c| c.is_control() || c.is_whitespace() || c == ':');
    if ok {
        Ok(s.to_string())
    } else {
        Err(format!("非法的引用：{s}"))
    }
}

/// Hex object id.
pub fn sha(s: &str) -> Result<String, String> {
    let ok = (4..=64).contains(&s.len()) && s.chars().all(|c| c.is_ascii_hexdigit());
    if ok {
        Ok(s.to_string())
    } else {
        Err(format!("非法的提交 SHA：{s}"))
    }
}

/// Remote name (`origin`, `upstream`, `team/fork`, `上游`, ...). Never `.` (`push .
/// --delete x` would delete a local branch), never option-like, and only names git can
/// map to `refs/remotes/<name>/...`.
pub fn remote(s: &str) -> Result<String, String> {
    let ok = !s.is_empty()
        && s.len() <= 256
        && !s.starts_with('-')
        && !s.starts_with('/')
        && !s.ends_with('/')
        && !s.ends_with('.')
        && !s.ends_with(".lock")
        && !s.contains("..")
        && !s.contains("//")
        && !s.contains("@{")
        && s != "@"
        && !s.split('/').any(|c| c.starts_with('.'))
        && !s
            .chars()
            .any(|c| c.is_control() || c.is_whitespace() || ":~^?*[\\".contains(c));
    if ok {
        Ok(s.to_string())
    } else {
        Err(format!("非法的 remote 名称：{s}"))
    }
}

/// One side of a push refspec (`<src>` / `<dst>` branch or tag name, or the name in
/// `push --delete <name>`). Stricter than `rev`: no glob characters (`*` would push or
/// delete every matching ref), no `^`/`~` revision syntax, no `:` (refspec separator),
/// no leading `+` (force) or `-` (option), no `..`, `@{`, `\\` or whitespace.
pub fn refspec_part(s: &str) -> Result<String, String> {
    let ok = !s.is_empty()
        && s.len() <= 1024
        && !s.starts_with('-')
        && !s.starts_with('+')
        && !s.starts_with('/')
        && !s.ends_with('/')
        && !s.ends_with('.')
        && !s.ends_with(".lock")
        && !s.contains("..")
        && !s.contains("//")
        && !s.contains("@{")
        && s != "@"
        && !s.split('/').any(|c| c.starts_with('.'))
        && !s
            .chars()
            .any(|c| c.is_control() || c.is_whitespace() || "*?[^~:\\".contains(c));
    if ok {
        Ok(s.to_string())
    } else {
        Err(format!("非法的引用名：{s}"))
    }
}

/// A branch/tag name that git itself accepts (`git check-ref-format --branch`).
pub fn ref_name(repo: &Path, s: &str) -> Result<String, String> {
    rev(s)?;
    git::run(repo, &["check-ref-format", "--branch", s])
        .map(|_| s.to_string())
        .map_err(|_| format!("非法的分支/标签名：{s}"))
}

/// Free-form text for commit / tag / stash messages.
pub fn message(s: &str) -> Result<String, String> {
    if s.contains('\0') || s.len() > 1_000_000 {
        return Err("消息包含非法字符或过长".into());
    }
    Ok(s.to_string())
}

/// Clone URL: https/http/ssh/git/file URL or scp-like `user@host:path`. Never
/// option-like, and never git's `<helper>::<address>` transport syntax (`ext::` runs
/// arbitrary commands; other helpers are not needed).
pub fn clone_url(s: &str) -> Result<String, String> {
    let s = s.trim();
    let err = || format!("不支持的仓库地址：{s}");
    if s.is_empty()
        || s.len() > 2048
        || s.starts_with('-')
        || s.contains("::")
        || s.chars().any(|c| c.is_control() || c.is_whitespace())
    {
        return Err(err());
    }
    let url_scheme = ["https://", "http://", "ssh://", "git://", "file://"];
    if url_scheme.iter().any(|p| {
        s.len() > p.len() && s.is_char_boundary(p.len()) && s[..p.len()].eq_ignore_ascii_case(p)
    }) {
        return Ok(s.to_string());
    }
    // scp-like: `user@host:path`; git only treats it as such when no '/' precedes the
    // first ':'.
    let (user_host, path) = s.split_once(':').ok_or_else(err)?;
    let (user, host) = user_host.split_once('@').ok_or_else(err)?;
    let ok = !user.is_empty()
        && !host.is_empty()
        && !path.is_empty()
        && !user_host.contains('/')
        && !host.contains('@')
        && !user.starts_with('-')
        && !host.starts_with('-');
    if ok {
        Ok(s.to_string())
    } else {
        Err(err())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rel_paths_cannot_escape() {
        assert!(rel_path("src/main.rs").is_ok());
        assert!(rel_path("中文/文件.go").is_ok());
        assert!(rel_path("../etc/passwd").is_err());
        assert!(rel_path("a/../../b").is_err());
        assert!(rel_path("/etc/passwd").is_err());
        assert!(rel_path("").is_err());
    }

    #[test]
    fn absolute_paths_and_new_directories() {
        let base = std::env::temp_dir().join(format!("gitdiff-validate-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(base.join("full")).unwrap();
        std::fs::create_dir_all(base.join("empty")).unwrap();
        std::fs::write(base.join("full/f"), "x").unwrap();
        let canon = dir(&base.to_string_lossy()).unwrap();
        let at = |rel: &str| base.join(rel).to_string_lossy().into_owned();

        for bad in ["", "rel/path", "-b", "--force", "./x", "a\0b"] {
            assert!(abs_path(bad).is_err(), "{bad:?}");
            assert!(new_dir(bad).is_err(), "{bad:?}");
        }
        assert!(abs_path(&at("a/../b")).is_err());
        // Existing part canonicalized, missing part kept; `.` dropped.
        assert_eq!(abs_path(&at("full")).unwrap(), canon.join("full"));
        assert_eq!(
            abs_path(&at("no/such dir")).unwrap(),
            canon.join("no/such dir")
        );
        assert_eq!(abs_path(&at("./no/./x")).unwrap(), canon.join("no/x"));

        assert_eq!(new_dir(&at("new wt")).unwrap(), canon.join("new wt"));
        assert_eq!(
            new_dir(&at("deep/er/wt")).unwrap(),
            canon.join("deep/er/wt")
        );
        assert_eq!(new_dir(&at("empty")).unwrap(), canon.join("empty"));
        assert!(new_dir(&at("full")).is_err());
        assert!(new_dir(&at("full/f")).is_err());
        assert!(new_dir(&at("a\nb")).is_err());
        assert!(new_dir(&at("../x")).is_err());
        #[cfg(unix)]
        assert!(new_dir("/").is_err());
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn revs_cannot_be_options() {
        assert!(rev("HEAD~1").is_ok());
        assert!(rev("origin/feature/x").is_ok());
        assert!(rev("--upload-pack=evil").is_err());
        assert!(rev("a b").is_err());
        assert!(rev("HEAD:path").is_err());
    }

    #[test]
    fn urls() {
        assert!(clone_url("https://github.com/a/b.git").is_ok());
        assert!(clone_url("git@github.com:a/b.git").is_ok());
        assert!(clone_url("ext::sh -c evil").is_err());
        assert!(clone_url("--upload-pack=x").is_err());
        assert!(clone_url("ssh://git@host:22/a/b.git").is_ok());
        assert!(clone_url("file:///tmp/repo").is_ok());
        assert!(clone_url("fd::17").is_err());
        assert!(clone_url("persistent-https::https://x/y").is_err());
        assert!(clone_url("https://x/y::z").is_err());
        assert!(clone_url("a/b@host:path").is_err());
        assert!(clone_url("user@host:").is_err());
        assert!(clone_url("@host:path").is_err());
        assert!(clone_url("host:path").is_err());
        assert!(clone_url("/local/path").is_err());
    }

    #[test]
    fn root_paths_rejected_for_destructive_ops() {
        assert!(rel_file_path("a.txt").is_ok());
        assert!(rel_file_path("./a.txt").is_ok());
        assert!(rel_file_path(".").is_err());
        assert!(rel_file_path("./").is_err());
        assert!(rel_file_path("./.").is_err());
        assert!(rel_file_path("").is_err());
    }

    #[test]
    fn simplifies_verbatim_paths() {
        assert_eq!(
            simplify_verbatim(r"\\?\C:\repo").as_deref(),
            Some(r"C:\repo")
        );
        assert_eq!(
            simplify_verbatim(r"\\?\UNC\srv\share\x").as_deref(),
            Some(r"\\srv\share\x")
        );
        assert_eq!(simplify_verbatim(r"C:\repo"), None);
        assert_eq!(simplify_verbatim(r"\\?\Volume{abc}\x"), None);
    }

    #[test]
    fn remotes() {
        for ok in [
            "origin",
            "up-stream_2",
            "team/fork",
            "上游",
            "my.remote",
            "o",
        ] {
            assert!(remote(ok).is_ok(), "{ok}");
        }
        for bad in [
            ".", "..", "-x", "--delete", "a b", "a\tb", "a:b", "a..b", "/a", "a/", "a//b",
            "a.lock", "a.", ".hidden", "a/.b", "a*", "a?", "a[b", "a^", "a~1", "a\\b", "@",
            "a@{1}", "", "a\nb",
        ] {
            assert!(remote(bad).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn refspec_parts() {
        for ok in ["main", "feat/x", "v1.0.0", "release/2024-01", "分支", "a@b"] {
            assert!(refspec_part(ok).is_ok(), "{ok}");
        }
        for bad in [
            "*", "feat/*", "a?", "a[1]", "HEAD^", "HEAD~1", "a:b", "+main", "-d", "--delete",
            "a b", "a\\b", "a..b", "a@{1}", "@", "", "/a", "a/", "a//b", "a.lock", ".a", "a/.b",
            "a.", "a\u{7f}",
        ] {
            assert!(refspec_part(bad).is_err(), "{bad:?}");
        }
    }
}
