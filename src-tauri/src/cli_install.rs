//! `install_cli`: put the `gd` launcher that ships inside the app bundle on the PATH.
//!
//! The launcher scripts are bundled as resources (`bundle.resources` in tauri.conf.json):
//!
//! - macOS: `GitDiff.app/Contents/Resources/bin/gd`
//! - Windows: `<install dir>\bin\gd.cmd` (+ `gd` for Git Bash)
//! - Linux: `<resource dir>/bin/gd`
//!
//! macOS / Linux: symlink the bundled `gd` into `/usr/local/bin` (macOS, when writable)
//! or `~/.local/bin`, like VS Code's "Install 'code' command in PATH". An existing `gd`
//! is only replaced when it is a symlink to a GitDiff launcher (or a dangling symlink);
//! regular files and foreign symlinks (e.g. a Homebrew `gd`) are never touched.
//!
//! Windows: add the bundled `bin` directory to the user PATH (`HKCU\Environment\Path`).
//! The NSIS installer already does this on install (src-tauri/windows/hooks.nsh), so
//! this mostly matters for MSI installs or after the user edited PATH.

use std::path::{Path, PathBuf};

use tauri::{AppHandle, Manager};

#[tauri::command]
pub async fn install_cli(app: AppHandle) -> Result<String, String> {
    let resources = app
        .path()
        .resource_dir()
        .map_err(|e| format!("无法确定应用资源目录：{e}"))?;
    let home = app.path().home_dir().ok();
    tauri::async_runtime::spawn_blocking(move || install(&resources.join("bin"), home.as_deref()))
        .await
        .map_err(|e| format!("安装命令行工具失败：{e}"))?
}

// ---------------------------------------------------------------------------------------
// macOS / Linux
// ---------------------------------------------------------------------------------------

/// Marker string that identifies our launcher script (see bin/gd).
#[cfg(unix)]
const GD_MARKER: &[u8] = b"GITDIFF_APP";

#[cfg(unix)]
fn install(bin_dir: &Path, home: Option<&Path>) -> Result<String, String> {
    use std::os::unix::fs::PermissionsExt;

    let src = bin_dir.join("gd");
    let meta =
        std::fs::metadata(&src).map_err(|_| format!("应用内未找到 gd 脚本：{}", src.display()))?;
    if !meta.is_file() || meta.permissions().mode() & 0o111 == 0 {
        return Err(format!("应用内的 gd 脚本不可执行：{}", src.display()));
    }
    #[cfg(target_os = "macos")]
    if let Some(problem) = macos_location_problem(&src) {
        return Err(problem);
    }

    let user_dir = home
        .map(|h| h.join(".local").join("bin"))
        .ok_or_else(|| "无法确定用户主目录".to_string())?;

    // macOS: prefer /usr/local/bin (on PATH by default) when it exists and is writable
    // without admin rights. We never create it or ask for sudo here.
    #[cfg(target_os = "macos")]
    {
        let system_dir = Path::new("/usr/local/bin");
        if system_dir.is_dir() {
            match link_into(system_dir, &src) {
                Ok(outcome) => {
                    return Ok(success_message(outcome, &system_dir.join("gd"), &src, true))
                }
                Err(LinkError::Io(e)) if e.kind() == std::io::ErrorKind::PermissionDenied => {}
                Err(e) => return Err(e.message(system_dir)),
            }
        }
    }

    std::fs::create_dir_all(&user_dir)
        .map_err(|e| format!("无法创建 {}：{e}", user_dir.display()))?;
    let outcome = link_into(&user_dir, &src).map_err(|e| e.message(&user_dir))?;
    let on_path = path_contains(crate::env::shell_path(), &user_dir);
    Ok(success_message(
        outcome,
        &user_dir.join("gd"),
        &src,
        on_path,
    ))
}

/// A quarantined app that was never moved runs from a random read-only location
/// (App Translocation) or straight from the mounted DMG; a symlink to either breaks.
#[cfg(target_os = "macos")]
fn macos_location_problem(src: &Path) -> Option<String> {
    let s = src.to_string_lossy();
    if s.contains("/AppTranslocation/") {
        return Some(
            "GitDiff 当前从系统隔离的临时位置运行（App Translocation）。请先把 GitDiff.app 移到「应用程序」文件夹并重新打开，再安装命令行工具。"
                .into(),
        );
    }
    // DMG layout: /Volumes/<name>/GitDiff.app/Contents/Resources/bin/gd. Apps installed
    // somewhere deeper on an external drive are fine.
    if s.starts_with("/Volumes/") && src.components().count() == 8 {
        return Some("GitDiff 当前从磁盘映像（DMG）运行。请先把 GitDiff.app 拖到「应用程序」文件夹并重新打开，再安装命令行工具。".into());
    }
    None
}

#[cfg(unix)]
#[derive(Debug, PartialEq, Eq)]
enum LinkOutcome {
    Created,
    AlreadyInstalled,
    Replaced,
}

#[cfg(unix)]
#[derive(Debug)]
enum LinkError {
    /// `dir/gd` exists and is not ours: a regular file, a directory, or a symlink to
    /// something that is not a GitDiff launcher.
    Foreign(PathBuf),
    Io(std::io::Error),
}

#[cfg(unix)]
impl LinkError {
    fn message(&self, dir: &Path) -> String {
        match self {
            LinkError::Foreign(p) => format!(
                "{} 已存在且不是 GitDiff 的 gd，未做修改。可以先自行移除它，或用仓库里的 scripts/install-cli.sh --name <其他名字> 安装成别的命令名。",
                p.display()
            ),
            LinkError::Io(e) => format!("无法在 {} 中创建 gd：{e}", dir.display()),
        }
    }
}

/// Symlink `dir/gd` -> `src`. Never overwrites a regular file or a foreign symlink.
#[cfg(unix)]
fn link_into(dir: &Path, src: &Path) -> Result<LinkOutcome, LinkError> {
    let dest = dir.join("gd");
    match std::fs::symlink_metadata(&dest) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            std::os::unix::fs::symlink(src, &dest).map_err(LinkError::Io)?;
            Ok(LinkOutcome::Created)
        }
        Err(e) => Err(LinkError::Io(e)),
        Ok(m) if !m.file_type().is_symlink() => Err(LinkError::Foreign(dest)),
        Ok(_) => {
            let target = std::fs::read_link(&dest).map_err(LinkError::Io)?;
            if target == src {
                return Ok(LinkOutcome::AlreadyInstalled);
            }
            let resolved = if target.is_absolute() {
                target
            } else {
                dir.join(target)
            };
            if !is_replaceable_target(&resolved) {
                return Err(LinkError::Foreign(dest));
            }
            // Atomic replace: create the new link next to it, then rename over the old one.
            let tmp = dir.join(format!(".gd.gitdiff-{}", std::process::id()));
            let _ = std::fs::remove_file(&tmp);
            std::os::unix::fs::symlink(src, &tmp).map_err(LinkError::Io)?;
            if let Err(e) = std::fs::rename(&tmp, &dest) {
                let _ = std::fs::remove_file(&tmp);
                return Err(LinkError::Io(e));
            }
            Ok(LinkOutcome::Replaced)
        }
    }
}

/// A symlink may be replaced when it is dangling (e.g. GitDiff.app was moved) or points
/// to a GitDiff launcher (an older bundle, or the repo's bin/gd from scripts/install-cli.sh).
#[cfg(unix)]
fn is_replaceable_target(target: &Path) -> bool {
    use std::io::Read;
    let Ok(file) = std::fs::File::open(target) else {
        // Dangling (or unreadable but present: then keep our hands off).
        return std::fs::metadata(target).is_err();
    };
    let mut head = Vec::with_capacity(4096);
    if file.take(4096).read_to_end(&mut head).is_err() {
        return false;
    }
    head.windows(GD_MARKER.len()).any(|w| w == GD_MARKER)
}

#[cfg(unix)]
fn path_contains(path_var: &str, dir: &Path) -> bool {
    std::env::split_paths(path_var).any(|p| p == dir)
}

#[cfg(unix)]
fn success_message(outcome: LinkOutcome, dest: &Path, src: &Path, on_path: bool) -> String {
    let mut msg = match outcome {
        LinkOutcome::AlreadyInstalled => {
            format!("命令行工具已安装：{} → {}", dest.display(), src.display())
        }
        LinkOutcome::Created | LinkOutcome::Replaced => {
            format!("已安装命令行工具：{} → {}", dest.display(), src.display())
        }
    };
    msg.push_str("。在终端执行 gd 即可用 GitDiff 打开当前目录。");
    if !on_path {
        if let Some(dir) = dest.parent() {
            msg.push_str(&format!(
                "\n注意：{} 不在 PATH 中，请在 ~/.zshrc（或 ~/.bashrc）中加入 export PATH=\"$HOME/.local/bin:$PATH\"，然后重新打开终端。",
                dir.display()
            ));
        }
    }
    msg
}

// ---------------------------------------------------------------------------------------
// Windows
// ---------------------------------------------------------------------------------------

/// Adds `$env:GITDIFF_BIN_DIR` to the user PATH unless already present. Reads and writes
/// the raw registry value (REG_EXPAND_SZ, `%VAR%` entries kept unexpanded) instead of
/// `[Environment]::SetEnvironmentVariable`, which would store the expanded value as
/// REG_SZ. The directory is passed through the environment, never spliced into the
/// script. The last two calls only exist to broadcast WM_SETTINGCHANGE so new terminals
/// started from Explorer pick up the change. Keep in sync with windows/hooks.nsh.
#[cfg(windows)]
const ADD_TO_USER_PATH_PS1: &str = r#"$ErrorActionPreference = 'Stop'
$d = $env:GITDIFF_BIN_DIR.TrimEnd('\')
$k = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment')
try {
  $p = [string]$k.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
  $a = @($p.Split(';') | Where-Object { $_ -ne '' })
  if (@($a | Where-Object { $_.TrimEnd('\') -ieq $d }).Count -gt 0) { 'present' } else {
    $k.SetValue('Path', (($a + $d) -join ';'), [Microsoft.Win32.RegistryValueKind]::ExpandString)
    [Environment]::SetEnvironmentVariable('GITDIFF_ENV_REFRESH', '1', 'User')
    [Environment]::SetEnvironmentVariable('GITDIFF_ENV_REFRESH', $null, 'User')
    'added'
  }
} finally { $k.Close() }
"#;

#[cfg(windows)]
fn install(bin_dir: &Path, _home: Option<&Path>) -> Result<String, String> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    let dir = strip_verbatim(bin_dir);
    if !dir.join("gd.cmd").is_file() {
        return Err(format!("应用内未找到 gd.cmd：{}", dir.display()));
    }
    let manual = format!(
        "也可以手动把 {} 加入用户环境变量 PATH（设置 → 系统 → 系统信息 → 高级系统设置 → 环境变量）。",
        dir.display()
    );
    let root = std::env::var_os("SystemRoot").unwrap_or_else(|| "C:\\Windows".into());
    let powershell = PathBuf::from(root).join(r"System32\WindowsPowerShell\v1.0\powershell.exe");
    // -EncodedCommand (base64 of UTF-16LE) instead of piping into `-Command -`, which
    // runs stdin line by line and mishandles multi-line blocks.
    let out = std::process::Command::new(powershell)
        .args([
            "-NoLogo",
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-EncodedCommand",
        ])
        .arg(encode_ps_command(ADD_TO_USER_PATH_PS1))
        .env("GITDIFF_BIN_DIR", &dir)
        .stdin(std::process::Stdio::null())
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .map_err(|e| format!("无法运行 PowerShell：{e}。{manual}"))?;
    let stdout = String::from_utf8_lossy(&out.stdout);
    if !out.status.success() || !(stdout.contains("added") || stdout.contains("present")) {
        let stderr = String::from_utf8_lossy(&out.stderr);
        return Err(format!("修改用户 PATH 失败：{}。{manual}", stderr.trim()));
    }
    if stdout.contains("present") {
        Ok(format!(
            "命令行工具已安装：{} 已在用户 PATH 中。在新的终端窗口中执行 gd 即可用 GitDiff 打开当前目录。",
            dir.display()
        ))
    } else {
        Ok(format!(
            "已把 {} 加入用户 PATH。请重新打开终端，然后执行 gd 即可用 GitDiff 打开当前目录。",
            dir.display()
        ))
    }
}

/// PowerShell `-EncodedCommand` argument: base64 of the UTF-16LE script.
#[cfg(any(windows, test))]
fn encode_ps_command(script: &str) -> String {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let bytes: Vec<u8> = script.encode_utf16().flat_map(u16::to_le_bytes).collect();
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let n = (u32::from(chunk[0]) << 16)
            | (u32::from(*chunk.get(1).unwrap_or(&0)) << 8)
            | u32::from(*chunk.get(2).unwrap_or(&0));
        for i in 0..4 {
            if i <= chunk.len() {
                out.push(ALPHABET[(n >> (18 - 6 * i)) as usize & 63] as char);
            } else {
                out.push('=');
            }
        }
    }
    out
}

/// `\\?\C:\x` -> `C:\x` (cmd.exe and PATH lookups don't understand verbatim paths).
#[cfg(windows)]
fn strip_verbatim(p: &Path) -> PathBuf {
    let s = p.to_string_lossy();
    match s.strip_prefix(r"\\?\") {
        Some(rest) if !rest.starts_with("UNC\\") => PathBuf::from(rest),
        _ => p.to_path_buf(),
    }
}

#[cfg(not(any(unix, windows)))]
fn install(_bin_dir: &Path, _home: Option<&Path>) -> Result<String, String> {
    Err("当前平台不支持自动安装命令行工具".into())
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::fs::{symlink, PermissionsExt};

    struct TempDir(PathBuf);
    impl TempDir {
        fn new(name: &str) -> Self {
            let p = std::env::temp_dir()
                .join(format!("gitdiff-cli-test-{name}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&p);
            std::fs::create_dir_all(&p).unwrap();
            // Canonical, so read_link comparisons aren't fooled by /var -> /private/var.
            TempDir(p.canonicalize().unwrap())
        }
    }
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn launcher(dir: &Path, name: &str, body: &str) -> PathBuf {
        let p = dir.join(name);
        std::fs::write(&p, body).unwrap();
        std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).unwrap();
        p
    }

    #[test]
    fn creates_then_reports_installed() {
        let t = TempDir::new("create");
        let src = launcher(&t.0, "src-gd", "#!/bin/sh\n# GITDIFF_APP\n");
        let bin = t.0.join("bin");
        std::fs::create_dir(&bin).unwrap();
        assert_eq!(link_into(&bin, &src).unwrap(), LinkOutcome::Created);
        assert_eq!(std::fs::read_link(bin.join("gd")).unwrap(), src);
        assert_eq!(
            link_into(&bin, &src).unwrap(),
            LinkOutcome::AlreadyInstalled
        );
    }

    #[test]
    fn never_overwrites_regular_file() {
        let t = TempDir::new("regular");
        let src = launcher(&t.0, "src-gd", "#!/bin/sh\n# GITDIFF_APP\n");
        let existing = launcher(&t.0, "gd", "#!/bin/sh\necho mine\n");
        assert!(matches!(link_into(&t.0, &src), Err(LinkError::Foreign(_))));
        assert_eq!(
            std::fs::read_to_string(existing).unwrap(),
            "#!/bin/sh\necho mine\n"
        );
    }

    #[test]
    fn never_overwrites_foreign_symlink() {
        let t = TempDir::new("foreign");
        let src = launcher(&t.0, "src-gd", "#!/bin/sh\n# GITDIFF_APP\n");
        let other = launcher(&t.0, "other-gd", "#!/bin/sh\necho brew\n");
        let bin = t.0.join("bin");
        std::fs::create_dir(&bin).unwrap();
        symlink(&other, bin.join("gd")).unwrap();
        assert!(matches!(link_into(&bin, &src), Err(LinkError::Foreign(_))));
        assert_eq!(std::fs::read_link(bin.join("gd")).unwrap(), other);
    }

    #[test]
    fn replaces_old_gitdiff_or_dangling_symlink() {
        let t = TempDir::new("replace");
        let src = launcher(&t.0, "src-gd", "#!/bin/sh\n# GITDIFF_APP\n");
        let old = launcher(&t.0, "old-gd", "#!/bin/sh\n# GITDIFF_APP old\n");
        let bin = t.0.join("bin");
        std::fs::create_dir(&bin).unwrap();
        symlink(&old, bin.join("gd")).unwrap();
        assert_eq!(link_into(&bin, &src).unwrap(), LinkOutcome::Replaced);
        assert_eq!(std::fs::read_link(bin.join("gd")).unwrap(), src);

        std::fs::remove_file(bin.join("gd")).unwrap();
        symlink(t.0.join("missing"), bin.join("gd")).unwrap();
        assert_eq!(link_into(&bin, &src).unwrap(), LinkOutcome::Replaced);
        assert_eq!(std::fs::read_link(bin.join("gd")).unwrap(), src);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn rejects_translocated_or_dmg_locations() {
        let gd = "Contents/Resources/bin/gd";
        assert!(macos_location_problem(&Path::new("/Applications/GitDiff.app").join(gd)).is_none());
        assert!(
            macos_location_problem(&Path::new("/Volumes/GitDiff/GitDiff.app").join(gd)).is_some()
        );
        assert!(
            macos_location_problem(&Path::new("/Volumes/Ext/Apps/GitDiff.app").join(gd)).is_none()
        );
        assert!(macos_location_problem(
            &Path::new("/private/var/folders/x/T/AppTranslocation/ABC/d/GitDiff.app").join(gd)
        )
        .is_some());
    }

    #[test]
    fn encodes_powershell_command() {
        // [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes('ab'))  -> YQBiAA==
        assert_eq!(encode_ps_command("ab"), "YQBiAA==");
        assert_eq!(encode_ps_command("abc"), "YQBiAGMA");
        assert_eq!(encode_ps_command(""), "");
    }

    #[test]
    fn path_lookup() {
        assert!(path_contains(
            "/usr/bin:/home/u/.local/bin",
            Path::new("/home/u/.local/bin")
        ));
        assert!(!path_contains(
            "/usr/bin:/home/u/.local/bin2",
            Path::new("/home/u/.local/bin")
        ));
    }
}
