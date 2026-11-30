//! In-app updates (Settings ▸ General, and "Check for Updates…" in the macOS app menu).
//!
//! The update manifest is the `latest.json` asset of the latest GitHub release (endpoint
//! and public key: `plugins.updater` in tauri.conf.json). Every download is verified
//! against that public key by tauri-plugin-updater before it is installed.

use serde::Serialize;
use tauri::ipc::Channel;
use tauri::AppHandle;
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
    app.restart()
}
