//! In-app updates (Settings ▸ General, and "Check for Updates…" in the macOS app menu).
//!
//! The update manifest is the `latest.json` asset of the latest GitHub release (endpoint
//! and public key: `plugins.updater` in tauri.conf.json). Every download is verified
//! against that public key by tauri-plugin-updater before it is installed.

#[cfg(any(target_os = "macos", test))]
use std::ffi::OsStr;
#[cfg(any(target_os = "macos", test))]
use std::path::{Path, PathBuf};

use serde::Serialize;
use tauri::ipc::Channel;
use tauri::AppHandle;
#[cfg(target_os = "macos")]
use tauri::Manager;
use tauri_plugin_updater::UpdaterExt;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInfo {
    version: String,
    current_version: String,
    notes: Option<String>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateProgress {
    downloaded: u64,
    /// `None` when the server sent no Content-Length.
    total: Option<u64>,
}

async fn find_update(app: &AppHandle) -> Result<Option<tauri_plugin_updater::Update>, String> {
    let updater = app.updater().map_err(|e| e.to_string())?;
    updater.check().await.map_err(|e| e.to_string())
}

/// The newer release, or `None` when this is the latest version.
#[tauri::command]
pub async fn update_check(app: AppHandle) -> Result<Option<UpdateInfo>, String> {
    Ok(find_update(&app).await?.map(|u| UpdateInfo {
        version: u.version.clone(),
        current_version: u.current_version.clone(),
        notes: u.body.clone(),
    }))
}

/// Download and install the newer release, then restart into it. Progress is reported
/// once per whole percent (or per MiB when the size is unknown), not per network chunk.
#[tauri::command]
pub async fn update_install(
    app: AppHandle,
    on_progress: Channel<UpdateProgress>,
) -> Result<(), String> {
    let Some(update) = find_update(&app).await? else {
        return Err("no update available".into());
    };
    #[cfg(target_os = "macos")]
    let bundle_root = tauri::process::current_binary(&app.env())
        .ok()
        .and_then(|p| bundle_root_from_binary(&p));

    let mut downloaded: u64 = 0;
    let mut last_step: u64 = u64::MAX;
    update
        .download_and_install(
            |chunk, total| {
                downloaded += chunk as u64;
                let step = match total {
                    Some(t) if t > 0 => downloaded * 100 / t,
                    _ => downloaded >> 20,
                };
                if step != last_step {
                    last_step = step;
                    let _ = on_progress.send(UpdateProgress { downloaded, total });
                }
            },
            || {},
        )
        .await
        .map_err(|e| e.to_string())?;

    #[cfg(target_os = "macos")]
    if let Some(bundle_root) = bundle_root {
        if relaunch_macos_bundle(&app, &bundle_root).is_ok() {
            return Ok(());
        }
    }

    app.restart()
}

/// Extract the enclosing `.app` bundle directory from a macOS executable path
/// (`…/GitDiff.app/Contents/MacOS/gitdiff` -> `…/GitDiff.app`).
#[cfg(any(target_os = "macos", test))]
fn bundle_root_from_binary(binary: &Path) -> Option<PathBuf> {
    let macos_dir = binary.parent()?;
    if macos_dir.file_name() != Some(OsStr::new("MacOS")) {
        return None;
    }
    let contents_dir = macos_dir.parent()?;
    if contents_dir.file_name() != Some(OsStr::new("Contents")) {
        return None;
    }
    let bundle_root = contents_dir.parent()?;
    if bundle_root.extension() != Some(OsStr::new("app")) {
        return None;
    }
    Some(bundle_root.to_path_buf())
}

/// Relaunch a macOS `.app` bundle *after* the current process has exited.
///
/// Tauri's built-in `app.restart()` runs `/usr/bin/open -n -g <bundle>` synchronously
/// before calling `exit(0)`. Launching a second concurrent instance with `-n` while the
/// old process still owns the pinned Dock tile causes macOS to create a duplicate Dock
/// icon (and launches the updated app in the background). Waiting for the old PID to
/// exit first and then calling `/usr/bin/open <bundle>` without `-n` lets LaunchServices
/// reuse the existing Dock icon cleanly in the foreground.
#[cfg(target_os = "macos")]
fn relaunch_macos_bundle(app: &AppHandle, bundle_root: &Path) -> std::io::Result<()> {
    use std::os::unix::process::CommandExt;
    use std::process::{Command, Stdio};

    const SCRIPT: &str = "\
pid=$1
bundle=$2
i=0
while kill -0 \"$pid\" 2>/dev/null; do
  [ \"$i\" -ge 200 ] && exit 0
  /bin/sleep 0.05
  i=$((i + 1))
done
/bin/sleep 0.2
exec /usr/bin/open \"$bundle\"
";

    Command::new("/bin/sh")
        .arg("-c")
        .arg(SCRIPT)
        .arg("gitdiff-relaunch")
        .arg(std::process::id().to_string())
        .arg(bundle_root)
        .env("LC_ALL", "C")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .process_group(0)
        .spawn()?;

    app.exit(0);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bundle_root_recognises_macos_app_layout() {
        let exe = Path::new("/Applications/GitDiff.app/Contents/MacOS/gitdiff");
        assert_eq!(
            bundle_root_from_binary(exe),
            Some(PathBuf::from("/Applications/GitDiff.app"))
        );

        let spaced = Path::new("/Users/me/My Apps/GitDiff.app/Contents/MacOS/gitdiff");
        assert_eq!(
            bundle_root_from_binary(spaced),
            Some(PathBuf::from("/Users/me/My Apps/GitDiff.app"))
        );
    }

    #[test]
    fn bundle_root_rejects_non_bundle_paths() {
        assert_eq!(
            bundle_root_from_binary(Path::new("/Users/me/repo/target/debug/gitdiff")),
            None
        );
        assert_eq!(
            bundle_root_from_binary(Path::new("/Applications/GitDiff/Contents/MacOS/gitdiff")),
            None
        );
        assert_eq!(
            bundle_root_from_binary(Path::new("/Applications/GitDiff.app/MacOS/gitdiff")),
            None
        );
        assert_eq!(
            bundle_root_from_binary(Path::new("/Contents/MacOS/gitdiff")),
            None
        );
    }
}
