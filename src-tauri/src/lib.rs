#[cfg(feature = "bridge")]
pub mod bridge;
mod cleanup;
mod cleanup_content;
mod cli_install;
mod commands;
mod compare;
mod editors;
mod env;
mod gh;
mod git;
#[cfg(test)]
mod integration_tests;
mod links;
mod menu;
mod pr;
mod pty;
mod ssh;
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
            // spawn a login shell or touch the updater cache just to exit.
            env::warm_up();
            let app_for_cache = app.handle().clone();
            std::thread::spawn(move || {
                updater::cleanup_startup_cache(&app_for_cache);
            });
            if let Some(w) = app.get_webview_window("main") {
                let bg = match w.theme() {
                    Ok(tauri::Theme::Dark) => BG_DARK,
                    _ => BG_LIGHT,
                };
                let _ = w.set_background_color(Some(bg));
            }
            Ok(())
        });

    // macOS only: Windows/Linux get no menu bar (see menu.rs).
    #[cfg(target_os = "macos")]
    let builder = builder.menu(menu::build).on_menu_event(menu::on_event);

    builder
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(pty::PtyState::default())
        .manage(watcher::WatchState::default())
        .manage(updater::UpdaterState::default())
        .invoke_handler(tauri::generate_handler![
            commands::resolve_repo,
            commands::init_repo,
            commands::clone_repo,
            commands::repo_state,
            commands::remote_urls,
            cleanup::cleanup_scan,
            cleanup::delete_remote_branches,
            cleanup::cleanup_worktrees,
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
            ssh::ssh_list,
            ssh::ssh_verify,
            ssh::ssh_add,
            ssh::ssh_remove,
            ssh::ssh_public_key,
            ssh::ssh_fix_key_permissions,
            ssh::ssh_use_port_443,
            ssh::ssh_trust_github_host,
            ssh::ssh_start_agent,
            ssh::ssh_open_github,
            ssh::ssh_repo_remotes,
            ssh::ssh_set_remote_host,
            updater::update_status,
            updater::update_check,
            updater::update_download,
            updater::update_install,
            updater::update_clear_cache,
            links::open_link,
            links::star_self_repo,
            menu::set_menu_locale,
            pr::pr_context,
            pr::pr_repo_meta,
            pr::pr_list,
            pr::pr_probe,
            pr::pr_add_remote,
            gh::gh_status,
            pr::pr_fetch,
            pr::pr_commit_files,
            compare::compare_tags,
        ])
        .run(tauri::generate_context!())
        .expect("error while running GitDiff");
}
