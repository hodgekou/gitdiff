//! In-app updates (background auto-check & pre-download, Settings ▸ General, and app menus).
//!
//! The update manifest is the `latest.json` asset of the latest GitHub release (endpoint
//! and public key: `plugins.updater` in tauri.conf.json). Because `latest.json` always
//! points to the latest full target artifact for each platform (`.app.tar.gz` on macOS,
//! `*-setup.exe` on Windows), older versions (e.g. v1) jump directly to the latest
//! compatible full release (e.g. v4) without intermediate hops.
//!
//! Download and install are strictly separated:
//! 1. `update_check` / `update_download` fetch the manifest, download the full package via
//!    `tauri-plugin-updater` (which verifies the minisign signature before returning bytes),
//!    and atomically store the verified package in the app cache directory.
//! 2. `update_install` runs only after explicit user confirmation: it refuses while any
//!    mutating/network Git operation is running, re-checks the remote manifest before
//!    installing, preserves the cache on offline/network errors, rejects and clears stale or
//!    corrupted caches, re-verifies the minisign signature, installs via
//!    `tauri-plugin-updater`, and restarts cleanly on macOS and Windows.

#[cfg(any(target_os = "macos", test))]
use std::ffi::OsStr;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::ipc::Channel;
use tauri::{AppHandle, Manager, State};
use tauri_plugin_updater::{Error as UpdaterError, Update, Updater, UpdaterExt};

const CACHE_SCHEMA: u32 = 1;
const CACHE_SUBDIR: &str = "updates";
const META_FILE: &str = "ready.json";
const CHECK_TIMEOUT: Duration = Duration::from_secs(30);

static TMP_SEQ: AtomicU64 = AtomicU64::new(1);

// ---------------------------------------------------------------------------------
// Public IPC DTOs

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInfo {
    pub version: String,
    pub current_version: String,
    pub notes: Option<String>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateProgress {
    pub downloaded: u64,
    /// `None` when the server sent no Content-Length.
    pub total: Option<u64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateStatusSnapshot {
    pub current_version: String,
    pub cached: Option<UpdateInfo>,
    pub busy: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum UpdateCheckResult {
    Latest,
    Available {
        update: UpdateInfo,
    },
    Ready {
        update: UpdateInfo,
    },
    Offline {
        cached: Option<UpdateInfo>,
        error: String,
    },
    Busy,
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum UpdateDownloadResult {
    Ready {
        update: UpdateInfo,
    },
    Latest,
    Offline {
        cached: Option<UpdateInfo>,
        error: String,
    },
    SignatureInvalid {
        error: String,
    },
    Busy,
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum UpdateInstallResult {
    #[cfg(target_os = "macos")]
    Installed,
    GitBusy {
        #[serde(rename = "activeOps")]
        active_ops: usize,
    },
    Offline {
        cached: UpdateInfo,
        error: String,
    },
    Stale {
        update: UpdateInfo,
    },
    UpToDate,
    CacheInvalid {
        update: UpdateInfo,
        error: String,
    },
    NoCache,
    Busy,
}

// ---------------------------------------------------------------------------------
// Concurrency state (single-flight guard across check / download / install)

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum OpKind {
    Idle,
    Checking,
    Downloading,
    Installing,
}

pub struct UpdaterState {
    op: Mutex<OpKind>,
}

impl Default for UpdaterState {
    fn default() -> Self {
        Self {
            op: Mutex::new(OpKind::Idle),
        }
    }
}

struct OpGuard<'a> {
    state: &'a UpdaterState,
}

impl Drop for OpGuard<'_> {
    fn drop(&mut self) {
        let mut op = self.state.op.lock().unwrap_or_else(|e| e.into_inner());
        *op = OpKind::Idle;
    }
}

impl UpdaterState {
    fn try_enter(&self, kind: OpKind) -> Option<OpGuard<'_>> {
        let mut op = self.op.lock().unwrap_or_else(|e| e.into_inner());
        if *op != OpKind::Idle {
            return None;
        }
        *op = kind;
        Some(OpGuard { state: self })
    }

    #[cfg(test)]
    fn is_busy(&self) -> bool {
        let op = self.op.lock().unwrap_or_else(|e| e.into_inner());
        *op != OpKind::Idle
    }
}

// ---------------------------------------------------------------------------------
// Persistent disk cache (atomic writes, SHA-256 integrity, orphan & version cleanup)

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct CachedUpdateMeta {
    schema: u32,
    version: String,
    target: String,
    download_url: String,
    signature: String,
    notes: Option<String>,
    size: u64,
    sha256: String,
    file_name: String,
}

impl CachedUpdateMeta {
    fn to_info(&self, current_version: &str) -> UpdateInfo {
        UpdateInfo {
            version: self.version.clone(),
            current_version: current_version.to_string(),
            notes: self.notes.clone(),
        }
    }

    fn matches_target(&self, version: &str, target: &str, url: &str, signature: &str) -> bool {
        versions_equal(&self.version, version)
            && self.target == target
            && self.download_url == url
            && self.signature == signature
    }

    fn matches_update(&self, update: &Update) -> bool {
        self.matches_target(
            &update.version,
            &update.target,
            update.download_url.as_str(),
            &update.signature,
        )
    }
}

struct UpdateCache {
    dir: PathBuf,
}

impl UpdateCache {
    fn new(dir: PathBuf) -> Self {
        Self { dir }
    }

    fn from_app(app: &AppHandle) -> Result<Self, String> {
        let base = app
            .path()
            .app_cache_dir()
            .map_err(|e| format!("failed to locate app cache dir: {e}"))?;
        Ok(Self::new(base.join(CACHE_SUBDIR)))
    }

    fn meta_path(&self) -> PathBuf {
        self.dir.join(META_FILE)
    }

    /// Clean leftover temporary files, orphan package binaries, corrupted entries, and
    /// cached packages whose version is no longer newer than `current_version`.
    fn cleanup(&self, current_version: &str) -> Option<CachedUpdateMeta> {
        if !self.dir.exists() {
            return None;
        }
        let valid = self.load_valid(current_version);
        let keep_pkg = valid.as_ref().map(|m| m.file_name.as_str());
        if let Ok(entries) = fs::read_dir(&self.dir) {
            for entry in entries.flatten() {
                let name = entry.file_name();
                let Some(name_str) = name.to_str() else {
                    let _ = remove_path(&entry.path());
                    continue;
                };
                if valid.is_some() && name_str == META_FILE {
                    continue;
                }
                if keep_pkg == Some(name_str) {
                    continue;
                }
                let _ = remove_path(&entry.path());
            }
        }
        valid
    }

    /// Return metadata of the cached update if its JSON is well-formed, its version is
    /// strictly newer than `current_version`, and its package file exists with matching
    /// byte length (fast check; full SHA-256 + minisign verification happens on read/install).
    fn load_valid(&self, current_version: &str) -> Option<CachedUpdateMeta> {
        let raw = fs::read_to_string(self.meta_path()).ok()?;
        let meta: CachedUpdateMeta = serde_json::from_str(&raw).ok()?;
        if meta.schema != CACHE_SCHEMA || !is_safe_file_name(&meta.file_name) {
            return None;
        }
        if !version_is_newer(&meta.version, current_version) {
            return None;
        }
        let pkg_path = self.dir.join(&meta.file_name);
        let stat = fs::metadata(&pkg_path).ok()?;
        if !stat.is_file() || stat.len() != meta.size {
            return None;
        }
        Some(meta)
    }

    /// Read the cached package bytes and verify both byte length and SHA-256 digest.
    fn read_verified_bytes(&self, meta: &CachedUpdateMeta) -> Result<Vec<u8>, String> {
        if !is_safe_file_name(&meta.file_name) {
            return Err("invalid cached package path".into());
        }
        let pkg_path = self.dir.join(&meta.file_name);
        let bytes =
            fs::read(&pkg_path).map_err(|e| format!("failed to read cached update: {e}"))?;
        if bytes.len() as u64 != meta.size {
            return Err("cached update size mismatch".into());
        }
        let actual = sha256_hex(&bytes);
        if actual != meta.sha256 {
            return Err("cached update checksum mismatch".into());
        }
        Ok(bytes)
    }

    /// Atomically write verified package bytes + metadata, then remove any previous
    /// cached versions or temp files.
    fn store(
        &self,
        version: &str,
        target: &str,
        download_url: &str,
        signature: &str,
        notes: Option<String>,
        bytes: &[u8],
    ) -> Result<CachedUpdateMeta, String> {
        fs::create_dir_all(&self.dir)
            .map_err(|e| format!("failed to create update cache dir: {e}"))?;

        let file_name = package_file_name(version);
        let pkg_path = self.dir.join(&file_name);
        let meta = CachedUpdateMeta {
            schema: CACHE_SCHEMA,
            version: version.to_string(),
            target: target.to_string(),
            download_url: download_url.to_string(),
            signature: signature.to_string(),
            notes,
            size: bytes.len() as u64,
            sha256: sha256_hex(bytes),
            file_name: file_name.clone(),
        };

        write_atomic(&pkg_path, bytes)?;
        let json = serde_json::to_vec_pretty(&meta).map_err(|e| e.to_string())?;
        if let Err(e) = write_atomic(&self.meta_path(), &json) {
            let _ = fs::remove_file(&pkg_path);
            return Err(e);
        }

        // Remove older cached package binaries and any stale temp files.
        if let Ok(entries) = fs::read_dir(&self.dir) {
            for entry in entries.flatten() {
                let name = entry.file_name();
                let keep = name
                    .to_str()
                    .is_some_and(|n| n == META_FILE || n == file_name);
                if !keep {
                    let _ = remove_path(&entry.path());
                }
            }
        }
        Ok(meta)
    }

    fn clear(&self) {
        if !self.dir.exists() {
            return;
        }
        if let Ok(entries) = fs::read_dir(&self.dir) {
            for entry in entries.flatten() {
                let _ = remove_path(&entry.path());
            }
        }
    }
}

fn remove_path(path: &Path) -> std::io::Result<()> {
    if path.is_dir() {
        fs::remove_dir_all(path)
    } else {
        fs::remove_file(path)
    }
}

fn package_file_name(version: &str) -> String {
    let clean: String = version
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_') {
                c
            } else {
                '_'
            }
        })
        .collect();
    let clean = clean.trim_matches('.');
    if clean.is_empty() {
        "package-latest.bin".into()
    } else {
        format!("package-{clean}.bin")
    }
}

fn is_safe_file_name(name: &str) -> bool {
    !name.is_empty()
        && name != "."
        && name != ".."
        && !name.contains(['/', '\\', '\0'])
        && name.starts_with("package-")
        && name.ends_with(".bin")
}

/// Write `data` to a sibling temp file, sync it, and replace `dst` atomically.
fn write_atomic(dst: &Path, data: &[u8]) -> Result<(), String> {
    let parent = dst
        .parent()
        .ok_or_else(|| "invalid cache target path".to_string())?;
    let name = dst
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| "invalid cache file name".to_string())?;
    let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp = parent.join(format!("{name}.part.{}.{seq}", std::process::id()));

    let write_res = (|| -> std::io::Result<()> {
        let mut f = fs::File::create(&tmp)?;
        f.write_all(data)?;
        f.sync_all()?;
        Ok(())
    })();
    if let Err(e) = write_res {
        let _ = fs::remove_file(&tmp);
        return Err(format!("failed to write update cache file: {e}"));
    }

    if let Err(e) = replace_file(&tmp, dst) {
        let _ = fs::remove_file(&tmp);
        return Err(format!("failed to commit update cache file: {e}"));
    }
    Ok(())
}

/// Replace `dst` with `src`, working cleanly on both Unix (atomic rename over existing
/// target) and Windows (where `rename` fails when `dst` already exists).
fn replace_file(src: &Path, dst: &Path) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        fs::rename(src, dst)
    }
    #[cfg(windows)]
    {
        if !dst.exists() {
            return fs::rename(src, dst);
        }
        let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
        let bak = dst.with_extension(format!("bak.{}.{seq}", std::process::id()));
        let _ = fs::remove_file(&bak);
        fs::rename(dst, &bak)?;
        match fs::rename(src, dst) {
            Ok(()) => {
                let _ = fs::remove_file(&bak);
                Ok(())
            }
            Err(e) => {
                let _ = fs::rename(&bak, dst);
                Err(e)
            }
        }
    }
}

// ---------------------------------------------------------------------------------
// Error classification

fn is_network_error(err: &UpdaterError) -> bool {
    matches!(
        err,
        UpdaterError::Reqwest(_) | UpdaterError::Network(_) | UpdaterError::ReleaseNotFound
    )
}

fn is_signature_error(err: &UpdaterError) -> bool {
    matches!(
        err,
        UpdaterError::Minisign(_)
            | UpdaterError::Base64(_)
            | UpdaterError::SignatureUtf8(_)
            | UpdaterError::SignedVersionMismatch { .. }
            | UpdaterError::MissingSignedVersion
    )
}

// ---------------------------------------------------------------------------------
// Helpers around tauri-plugin-updater

fn current_app_version(app: &AppHandle) -> String {
    app.package_info().version.to_string()
}

fn info_from_update(u: &Update) -> UpdateInfo {
    UpdateInfo {
        version: u.version.clone(),
        current_version: u.current_version.clone(),
        notes: u.body.clone(),
    }
}

fn build_updater(
    app: &AppHandle,
    timeout: Option<Duration>,
    hook_pty_exit: bool,
) -> Result<Updater, String> {
    let mut builder = app.updater_builder();
    if let Some(t) = timeout {
        builder = builder.timeout(t);
    }
    if hook_pty_exit {
        let app_for_exit = app.clone();
        builder = builder.on_before_exit(move || {
            if let Some(pty) = app_for_exit.try_state::<crate::pty::PtyState>() {
                let _ = pty.kill_all();
            }
        });
    }
    builder.build().map_err(|e| e.to_string())
}

/// Called once at primary-instance startup (non-blocking) to clean leftover temp files,
/// corrupted entries, and caches from already-installed versions.
pub fn cleanup_startup_cache(app: &AppHandle) {
    let Some(state) = app.try_state::<UpdaterState>() else {
        return;
    };
    let Some(_guard) = state.try_enter(OpKind::Checking) else {
        return;
    };
    let current = current_app_version(app);
    if let Ok(cache) = UpdateCache::from_app(app) {
        let _ = cache.cleanup(&current);
    }
}

// ---------------------------------------------------------------------------------
// Tauri commands

fn status_snapshot(
    cache: &UpdateCache,
    state: &UpdaterState,
    current: &str,
) -> UpdateStatusSnapshot {
    // Acquire the same single-flight lock before cleaning temp/stale files. When another
    // updater op is active, stay strictly read-only so we never delete a `.part` file that
    // `update_download` just started writing.
    let (cached, busy) = match state.try_enter(OpKind::Checking) {
        Some(_guard) => (cache.cleanup(current), false),
        None => (cache.load_valid(current), true),
    };
    UpdateStatusSnapshot {
        current_version: current.to_string(),
        cached: cached.map(|m| m.to_info(current)),
        busy,
    }
}

/// Clean stale/obsolete cache entries (when idle) and return the current cached update.
#[tauri::command]
pub async fn update_status(
    app: AppHandle,
    state: State<'_, UpdaterState>,
) -> Result<UpdateStatusSnapshot, String> {
    let current = current_app_version(&app);
    let cache = UpdateCache::from_app(&app)?;
    Ok(status_snapshot(&cache, &state, &current))
}

/// Check the release server for a newer compatible target without installing anything.
///
/// - If offline / network fails, any valid local cache is retained and returned.
/// - If the remote target matches an intact, signature-verified local cache, returns `Ready`.
/// - If the remote target is newer than an older cached package, clears the stale cache
///   and returns `Available`.
#[tauri::command]
pub async fn update_check(
    app: AppHandle,
    state: State<'_, UpdaterState>,
) -> Result<UpdateCheckResult, String> {
    let Some(_guard) = state.try_enter(OpKind::Checking) else {
        return Ok(UpdateCheckResult::Busy);
    };
    let current = current_app_version(&app);
    let cache = UpdateCache::from_app(&app)?;
    let existing = cache.cleanup(&current);

    let updater = build_updater(&app, Some(CHECK_TIMEOUT), false)?;
    let remote = match updater.check().await {
        Ok(Some(u)) => u,
        Ok(None) => {
            cache.clear();
            return Ok(UpdateCheckResult::Latest);
        }
        Err(e) if is_network_error(&e) => {
            return Ok(UpdateCheckResult::Offline {
                cached: existing.map(|m| m.to_info(&current)),
                error: e.to_string(),
            });
        }
        Err(e) => return Err(e.to_string()),
    };

    if let Some(meta) = existing {
        if meta.matches_update(&remote) {
            if let Ok(bytes) = cache.read_verified_bytes(&meta) {
                if remote.verify(&bytes).is_ok() {
                    return Ok(UpdateCheckResult::Ready {
                        update: info_from_update(&remote),
                    });
                }
            }
        }
        // Cache is stale, corrupted, or fails signature verification against the latest release.
        cache.clear();
    }

    Ok(UpdateCheckResult::Available {
        update: info_from_update(&remote),
    })
}

/// Download and signature-verify the latest compatible full target into the local cache
/// without installing or restarting. Progress is reported per whole percent (or per MiB
/// when Content-Length is absent).
#[tauri::command]
pub async fn update_download(
    app: AppHandle,
    state: State<'_, UpdaterState>,
    on_progress: Channel<UpdateProgress>,
) -> Result<UpdateDownloadResult, String> {
    let Some(_guard) = state.try_enter(OpKind::Downloading) else {
        return Ok(UpdateDownloadResult::Busy);
    };
    let current = current_app_version(&app);
    let cache = UpdateCache::from_app(&app)?;
    let existing = cache.cleanup(&current);

    let updater = build_updater(&app, None, false)?;
    let remote = match updater.check().await {
        Ok(Some(u)) => u,
        Ok(None) => {
            cache.clear();
            return Ok(UpdateDownloadResult::Latest);
        }
        Err(e) if is_network_error(&e) => {
            return Ok(UpdateDownloadResult::Offline {
                cached: existing.map(|m| m.to_info(&current)),
                error: e.to_string(),
            });
        }
        Err(e) => return Err(e.to_string()),
    };

    // Cache hit: already downloaded, intact, and passes minisign verification.
    if let Some(meta) = &existing {
        if meta.matches_update(&remote) {
            if let Ok(bytes) = cache.read_verified_bytes(meta) {
                if remote.verify(&bytes).is_ok() {
                    return Ok(UpdateDownloadResult::Ready {
                        update: info_from_update(&remote),
                    });
                }
            }
        }
        // Existing cache is stale, corrupted, or fails signature verification against remote.
        cache.clear();
    }

    let mut downloaded: u64 = 0;
    let mut last_step: u64 = u64::MAX;
    let bytes = match remote
        .download(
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
    {
        Ok(bytes) => bytes,
        Err(e) if is_network_error(&e) => {
            // Preserve any valid cache already on disk when offline/network fails.
            let retained = cache.load_valid(&current).map(|m| m.to_info(&current));
            return Ok(UpdateDownloadResult::Offline {
                cached: retained,
                error: e.to_string(),
            });
        }
        Err(e) if is_signature_error(&e) => {
            return Ok(UpdateDownloadResult::SignatureInvalid {
                error: e.to_string(),
            });
        }
        Err(e) => return Err(e.to_string()),
    };

    // `remote.download` already verified the minisign signature; store atomically and
    // clean up any previously cached older version.
    cache.store(
        &remote.version,
        &remote.target,
        remote.download_url.as_str(),
        &remote.signature,
        remote.body.clone(),
        &bytes,
    )?;

    Ok(UpdateDownloadResult::Ready {
        update: info_from_update(&remote),
    })
}

/// Re-check the remote manifest, verify the cached package's integrity and minisign
/// signature, ensure no Git operation is running, install the cached package, and restart.
///
/// - Never downloads inside install: if the cache is stale or invalid, clears it and
///   returns `Stale` / `CacheInvalid` so the caller prepares the newer version in the
///   background and re-prompts the user.
/// - On offline / network errors or active Git operations, retains the cache intact.
#[tauri::command]
pub async fn update_install(
    app: AppHandle,
    state: State<'_, UpdaterState>,
) -> Result<UpdateInstallResult, String> {
    let Some(_guard) = state.try_enter(OpKind::Installing) else {
        return Ok(UpdateInstallResult::Busy);
    };

    let active_ops = crate::git::active_ops_count();
    if active_ops > 0 {
        return Ok(UpdateInstallResult::GitBusy { active_ops });
    }

    let current = current_app_version(&app);
    let cache = UpdateCache::from_app(&app)?;
    let Some(meta) = cache.load_valid(&current) else {
        cache.clear();
        return Ok(UpdateInstallResult::NoCache);
    };

    // Pre-install re-check against the remote manifest.
    let updater = build_updater(&app, Some(CHECK_TIMEOUT), true)?;
    let remote = match updater.check().await {
        Ok(Some(u)) => u,
        Ok(None) => {
            cache.clear();
            return Ok(UpdateInstallResult::UpToDate);
        }
        Err(e) if is_network_error(&e) => {
            // Retain cache when offline and ask the user to retry later.
            return Ok(UpdateInstallResult::Offline {
                cached: meta.to_info(&current),
                error: e.to_string(),
            });
        }
        Err(e) => return Err(e.to_string()),
    };

    // Cache expired: a newer version or refreshed artifact is now published.
    if !meta.matches_update(&remote) {
        cache.clear();
        return Ok(UpdateInstallResult::Stale {
            update: info_from_update(&remote),
        });
    }

    // Verify local integrity (size + SHA-256) and cryptographic minisign signature.
    let bytes = match cache.read_verified_bytes(&meta) {
        Ok(b) => b,
        Err(err) => {
            cache.clear();
            return Ok(UpdateInstallResult::CacheInvalid {
                update: info_from_update(&remote),
                error: err,
            });
        }
    };
    if let Err(e) = remote.verify(&bytes) {
        cache.clear();
        return Ok(UpdateInstallResult::CacheInvalid {
            update: info_from_update(&remote),
            error: e.to_string(),
        });
    }

    // Atomically enter the shared Git/update admission gate: refuses if any mutating/network
    // Git op started during the network re-check, and rejects all new mutating/network Git
    // ops until either `install` fails (guard drops uncommitted) or the process exits after
    // `commit()`.
    let mut install_gate = match crate::git::try_enter_update_install() {
        Ok(gate) => gate,
        Err(active_ops) => return Ok(UpdateInstallResult::GitBusy { active_ops }),
    };

    #[cfg(target_os = "macos")]
    let bundle_root = tauri::process::current_binary(&app.env())
        .ok()
        .and_then(|p| bundle_root_from_binary(&p));

    // `install` verifies the signature again, then swaps the macOS bundle or launches the
    // Windows NSIS/MSI installer (which calls `on_before_exit` and exits the process).
    remote.install(&bytes).map_err(|e| e.to_string())?;

    // macOS reaches here after the bundle swap succeeds (Windows exits inside `install`).
    // Commit the gate so new mutating/network Git ops remain blocked through process exit.
    install_gate.commit();
    cache.clear();
    if let Some(pty) = app.try_state::<crate::pty::PtyState>() {
        let _ = pty.kill_all();
    }

    #[cfg(target_os = "macos")]
    if let Some(bundle_root) = bundle_root {
        if relaunch_macos_bundle(&app, &bundle_root).is_ok() {
            return Ok(UpdateInstallResult::Installed);
        }
    }

    app.restart()
}

/// Remove any cached update package from disk (no-op while an update operation is active).
#[tauri::command]
pub async fn update_clear_cache(
    app: AppHandle,
    state: State<'_, UpdaterState>,
) -> Result<bool, String> {
    let Some(_guard) = state.try_enter(OpKind::Checking) else {
        return Ok(false);
    };
    let cache = UpdateCache::from_app(&app)?;
    cache.clear();
    Ok(true)
}

// ---------------------------------------------------------------------------------
// SemVer comparison (`semver` crate, aligned with `tauri-plugin-updater`)

fn parse_semver(raw: &str) -> Option<semver::Version> {
    let trimmed = raw.trim();
    let s = trimmed.strip_prefix('v').unwrap_or(trimmed);
    semver::Version::parse(s).ok()
}

fn version_is_newer(candidate: &str, current: &str) -> bool {
    match (parse_semver(candidate), parse_semver(current)) {
        (Some(a), Some(b)) => a.cmp_precedence(&b).is_gt(),
        _ => false,
    }
}

fn versions_equal(a: &str, b: &str) -> bool {
    match (parse_semver(a), parse_semver(b)) {
        (Some(va), Some(vb)) => va.cmp_precedence(&vb).is_eq(),
        _ => a.trim() == b.trim(),
    }
}

// ---------------------------------------------------------------------------------
// SHA-256 digest (`sha2` crate) for cached artifact integrity verification

fn sha256_hex(data: &[u8]) -> String {
    let digest = Sha256::digest(data);
    let mut out = String::with_capacity(digest.len() * 2);
    for byte in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{byte:02x}");
    }
    out
}

// ---------------------------------------------------------------------------------
// macOS relaunch helper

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

    fn temp_cache(tag: &str) -> (PathBuf, UpdateCache) {
        let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "gitdiff-updater-test-{tag}-{}-{seq}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        (dir.clone(), UpdateCache::new(dir))
    }

    #[test]
    fn sha256_matches_nist_vectors() {
        assert_eq!(
            sha256_hex(b""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            sha256_hex(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert_eq!(
            sha256_hex(b"abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"),
            "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1"
        );
    }

    #[test]
    fn semver_direct_jump_v1_to_v4_and_boundaries() {
        assert!(version_is_newer("4.0.0", "1.0.0"));
        assert!(version_is_newer("v4.0.0", "v1.0.0"));
        assert!(version_is_newer("0.4.0", "0.1.0"));
        assert!(version_is_newer("1.0.0", "1.0.0-rc.1"));
        assert!(version_is_newer("1.0.0-rc.2", "1.0.0-rc.1"));
        assert!(!version_is_newer("1.0.0", "1.0.0"));
        assert!(!version_is_newer("1.0.0+build.2", "1.0.0+build.1"));
        assert!(!version_is_newer("0.3.0", "0.3.1"));
        assert!(!version_is_newer("not-a-version", "0.3.1"));
        assert!(versions_equal("v0.4.0", "0.4.0+meta"));
        assert!(!versions_equal("0.4.0", "0.5.0"));
    }

    #[test]
    fn cache_stores_verifies_and_replaces_stale_version() {
        let (dir, cache) = temp_cache("store-replace");

        // Store v0.4.0 from v0.1.0 (direct jump)
        let v4 = cache
            .store(
                "0.4.0",
                "darwin-aarch64",
                "https://example.com/v0.4.0.app.tar.gz",
                "sig-v4",
                Some("notes v4".into()),
                b"payload-v4",
            )
            .unwrap();
        assert!(v4.matches_target(
            "0.4.0",
            "darwin-aarch64",
            "https://example.com/v0.4.0.app.tar.gz",
            "sig-v4"
        ));
        assert!(!v4.matches_target(
            "0.5.0",
            "darwin-aarch64",
            "https://example.com/v0.4.0.app.tar.gz",
            "sig-v4"
        ));
        assert_eq!(cache.read_verified_bytes(&v4).unwrap(), b"payload-v4");

        // Replacing with v0.5.0 cleans the old v0.4.0 binary automatically.
        let v5 = cache
            .store(
                "0.5.0",
                "darwin-aarch64",
                "https://example.com/v0.5.0.app.tar.gz",
                "sig-v5",
                None,
                b"payload-v5-longer",
            )
            .unwrap();
        assert!(!dir.join(&v4.file_name).exists());
        assert!(dir.join(&v5.file_name).exists());
        assert_eq!(
            cache.read_verified_bytes(&v5).unwrap(),
            b"payload-v5-longer"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn cache_detects_tampering_and_cleans_obsolete_or_orphan_files() {
        let (dir, cache) = temp_cache("tamper-cleanup");
        let meta = cache
            .store(
                "0.4.0",
                "windows-x86_64",
                "https://example.com/setup.exe",
                "sig-v4",
                None,
                b"authentic-bytes",
            )
            .unwrap();

        // Add leftover temp and orphan files.
        fs::write(dir.join("package-0.3.0.bin"), b"stale").unwrap();
        fs::write(dir.join("package-0.4.0.bin.part.123.1"), b"partial").unwrap();

        // Startup cleanup on v0.3.1 retains valid v0.4.0 and removes orphans/temps.
        let kept = cache.cleanup("0.3.1").unwrap();
        assert_eq!(kept.version, "0.4.0");
        assert!(!dir.join("package-0.3.0.bin").exists());
        assert!(!dir.join("package-0.4.0.bin.part.123.1").exists());
        assert!(dir.join(&meta.file_name).exists());

        // Tamper with cached bytes (same length): SHA-256 catches it.
        fs::write(dir.join(&meta.file_name), b"TAMPERED!-bytes").unwrap();
        assert!(cache.read_verified_bytes(&meta).is_err());

        // Startup cleanup once already running v0.4.0 wipes the obsolete cache.
        fs::write(dir.join(&meta.file_name), b"authentic-bytes").unwrap();
        assert!(cache.cleanup("0.4.0").is_none());
        assert!(!dir.join(META_FILE).exists());
        assert!(!dir.join(&meta.file_name).exists());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn cache_rejects_path_traversal_file_names() {
        let (dir, cache) = temp_cache("traversal");
        let bad_meta = CachedUpdateMeta {
            schema: CACHE_SCHEMA,
            version: "9.0.0".into(),
            target: "darwin-aarch64".into(),
            download_url: "https://example.com/a".into(),
            signature: "sig".into(),
            notes: None,
            size: 1,
            sha256: sha256_hex(b"a"),
            file_name: "../escape.bin".into(),
        };
        fs::write(dir.join(META_FILE), serde_json::to_vec(&bad_meta).unwrap()).unwrap();
        assert!(cache.load_valid("0.3.1").is_none());
        assert!(cache.read_verified_bytes(&bad_meta).is_err());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn updater_state_enforces_single_flight_and_resets_on_drop() {
        let state = UpdaterState::default();
        assert!(!state.is_busy());
        {
            let _g = state.try_enter(OpKind::Downloading).expect("enter");
            assert!(state.is_busy());
            assert!(state.try_enter(OpKind::Checking).is_none());
            assert!(state.try_enter(OpKind::Installing).is_none());
        }
        assert!(!state.is_busy());
        assert!(state.try_enter(OpKind::Installing).is_some());
    }

    #[test]
    fn status_snapshot_is_read_only_while_busy_and_cleans_under_lock_when_idle() {
        let (dir, cache) = temp_cache("status-lock");
        let state = UpdaterState::default();
        let part = dir.join("package-0.4.0.bin.part.1.1");
        fs::write(&part, b"in-progress-download").unwrap();

        // While a download holds the op lock, status_snapshot stays read-only and never
        // deletes the active `.part` file.
        {
            let _dl = state.try_enter(OpKind::Downloading).unwrap();
            let snap = status_snapshot(&cache, &state, "0.3.1");
            assert!(snap.busy);
            assert!(snap.cached.is_none());
            assert!(part.exists(), "must not delete .part while downloading");
        }

        // Once idle, status_snapshot acquires the op lock and cleans leftover `.part` files.
        let snap = status_snapshot(&cache, &state, "0.3.1");
        assert!(!snap.busy);
        assert!(!part.exists(), "stale .part cleaned once idle under lock");
        let _ = fs::remove_dir_all(&dir);
    }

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
