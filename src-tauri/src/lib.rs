mod accounts;
#[cfg(feature = "bridge")]
pub mod bridge;
mod cli_install;
mod commands;
mod editors;
mod env;
mod git;
#[cfg(test)]
mod integration_tests;
mod pty;
mod updater;
mod validate;
mod watcher;

use tauri::{Emitter, Manager};

/// Window background before the frontend paints (matches `--bg` in src/styles/app.css),
/// so a dark-mode launch doesn't flash white.
const BG_LIGHT: tauri::window::Color = tauri::window::Color(0xff, 0xff, 0xff, 0xff);
const BG_DARK: tauri::window::Color = tauri::window::Color(0x0e, 0x10, 0x14, 0xff);

pub fn run() {
    let builder = tauri::Builder::default()
        // Must be registered first: a second launch (`gd .`) forwards its path here and
        // exits before anything below (including `setup`) runs.
        .plugin(tauri_plugin_single_instance::init(|app, argv, cwd| {
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.unminimize();
                let _ = w.set_focus();
            }
            if let Some(p) = commands::cli_path(&argv, &cwd) {
                let _ = app.emit("open-path", p);
            }
        }))
        // Size / position / maximized / fullscreen only: visibility and decorations stay
        // under the control of tauri.conf.json.
        .plugin(
            tauri_plugin_window_state::Builder::default()
                .with_state_flags(
                    tauri_plugin_window_state::StateFlags::SIZE
                        | tauri_plugin_window_state::StateFlags::POSITION
                        | tauri_plugin_window_state::StateFlags::MAXIMIZED
                        | tauri_plugin_window_state::StateFlags::FULLSCREEN,
                )
                .build(),
        )
        .setup(|app| {
            // Only the primary instance gets here, so a forwarded `gd` launch doesn't
            // spawn a login shell just to exit.
            env::warm_up();
            if let Some(w) = app.get_webview_window("main") {
                let bg = match w.theme() {
                    Ok(tauri::Theme::Dark) => BG_DARK,
                    _ => BG_LIGHT,
                };
                let _ = w.set_background_color(Some(bg));
            }
            Ok(())
        });

    // macOS only: Windows/Linux get no menu bar (shortcuts are handled in the web UI).
    #[cfg(target_os = "macos")]
    let builder = builder.menu(build_menu).on_menu_event(|app, event| {
        // Custom Undo/Redo items: the frontend decides between text undo in a focused
        // input and git undo/redo. "Check for Updates…" opens Settings and checks there.
        let action = match event.id().as_ref() {
            MENU_UNDO => "undo",
            MENU_REDO => "redo",
            MENU_CHECK_UPDATE => "check-update",
            _ => return,
        };
        let _ = app.emit("menu-action", action);
    });

    builder
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(pty::PtyState::default())
        .manage(watcher::WatchState::default())
        .invoke_handler(tauri::generate_handler![
            commands::resolve_repo,
            commands::init_repo,
            commands::clone_repo,
            commands::repo_state,
            commands::remote_urls,
            commands::log,
            commands::commit_detail,
            commands::status,
            commands::diff,
            commands::file_content,
            commands::blame,
            commands::file_history,
            commands::head_message,
            commands::stage,
            commands::unstage,
            commands::discard,
            commands::discard_all,
            commands::apply_patch,
            commands::commit,
            commands::ignore_path,
            commands::action,
            commands::open_file,
            commands::reveal_file,
            commands::initial_path,
            editors::editors_list,
            editors::editors_recommend,
            editors::editors_open,
            editors::editors_open_custom,
            cli_install::install_cli,
            pty::pty_spawn,
            pty::pty_write,
            pty::pty_resize,
            pty::pty_kill,
            watcher::watch_repo,
            watcher::unwatch_repo,
            commands::trust_check,
            git::cancel_network,
            git::system_info,
            pty::pty_kill_all,
            accounts::accounts_list,
            accounts::accounts_binding,
            accounts::accounts_bind,
            accounts::accounts_apply_default,
            accounts::accounts_unbind,
            accounts::accounts_suggest,
            updater::update_check,
            updater::update_install,
        ])
        .run(tauri::generate_context!())
        .expect("error while running GitDiff");
}

#[cfg(target_os = "macos")]
const MENU_UNDO: &str = "app-undo";
#[cfg(target_os = "macos")]
const MENU_REDO: &str = "app-redo";
#[cfg(target_os = "macos")]
const MENU_CHECK_UPDATE: &str = "app-check-update";

/// Custom app menu (macOS). The default macOS menu binds ⌘W to "Close Window", which
/// would close the app instead of the current repo tab, and ⌘Z/⌘⇧Z to the native text
/// undo, which would swallow our git undo/redo shortcuts. Instead ⌘Z/⌘⇧Z are custom
/// items that emit `menu-action` ("undo" / "redo") to the frontend, which routes them to
/// the focused text field or to git. Clipboard items stay so copy/paste keep working in
/// inputs and the terminal.
#[cfg(target_os = "macos")]
fn build_menu<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> tauri::Result<tauri::menu::Menu<R>> {
    use tauri::menu::{Menu, MenuItem, PredefinedMenuItem, Submenu};
    let app_menu = Submenu::with_items(
        app,
        "GitDiff",
        true,
        &[
            &PredefinedMenuItem::about(app, None, None)?,
            &MenuItem::with_id(
                app,
                MENU_CHECK_UPDATE,
                "Check for Updates…",
                true,
                None::<&str>,
            )?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::hide(app, None)?,
            &PredefinedMenuItem::hide_others(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::quit(app, None)?,
        ],
    )?;
    let edit = Submenu::with_items(
        app,
        "Edit",
        true,
        &[
            &MenuItem::with_id(app, MENU_UNDO, "Undo", true, Some("CmdOrCtrl+Z"))?,
            &MenuItem::with_id(app, MENU_REDO, "Redo", true, Some("CmdOrCtrl+Shift+Z"))?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::cut(app, None)?,
            &PredefinedMenuItem::copy(app, None)?,
            &PredefinedMenuItem::paste(app, None)?,
            &PredefinedMenuItem::select_all(app, None)?,
        ],
    )?;
    let window = Submenu::with_items(
        app,
        "Window",
        true,
        &[
            &PredefinedMenuItem::minimize(app, None)?,
            &PredefinedMenuItem::fullscreen(app, None)?,
        ],
    )?;
    Menu::with_items(app, &[&app_menu, &edit, &window])
}
