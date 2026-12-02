//! The macOS app menu and its labels. Windows/Linux get no menu bar: shortcuts are
//! handled in the web UI, and the tab bar has an in-app menu with the same About and
//! project links (src/components/appMenu.tsx).
//!
//! Labels come from `src/i18n/locales/menu.json`, embedded at compile time and shared
//! with the frontend. The menu is built in English, and the frontend calls
//! `set_menu_locale` once it knows the language and again whenever it changes.

use std::collections::HashMap;
use std::sync::OnceLock;
use tauri::AppHandle;

type Table = HashMap<String, String>;

/// Locale → (label key → text).
fn tables() -> &'static HashMap<String, Table> {
    static TABLES: OnceLock<HashMap<String, Table>> = OnceLock::new();
    TABLES.get_or_init(|| {
        serde_json::from_str(include_str!("../../src/i18n/locales/menu.json")).unwrap_or_default()
    })
}

/// Relabel the app menu in `locale`, which must be one of the locales of menu.json.
/// Does nothing on platforms without a menu bar.
#[tauri::command]
pub fn set_menu_locale(app: AppHandle, locale: String) -> Result<(), String> {
    let table = tables()
        .get(&locale)
        .ok_or_else(|| format!("unsupported locale: {locale}"))?;
    #[cfg(target_os = "macos")]
    mac::relabel(&app, table).map_err(|e| e.to_string())?;
    #[cfg(not(target_os = "macos"))]
    let _ = (app, table);
    Ok(())
}

#[cfg(target_os = "macos")]
pub use mac::{build, on_event};

#[cfg(target_os = "macos")]
mod mac {
    use super::{tables, Table};
    use crate::links;
    use tauri::menu::{Menu, MenuEvent, MenuItem, PredefinedMenuItem, Submenu};
    use tauri::{AppHandle, Emitter, Manager, Runtime};

    const UNDO: &str = "app-undo";
    const REDO: &str = "app-redo";
    const SELECT_ALL: &str = "app-select-all";
    const CHECK_UPDATE: &str = "app-check-update";
    const ABOUT: &str = "app-about";
    const STAR_REPO: &str = "app-star-repo";
    /// Menu ids of browser links are this prefix plus a catalog id (see links.rs).
    const LINK_PREFIX: &str = "link:";

    /// Language the menu is built in, before the frontend reports the one in use.
    const INITIAL_LOCALE: &str = "en";

    /// A menu entry whose label follows the app language.
    enum Entry<R: Runtime> {
        Item(MenuItem<R>),
        Predefined(PredefinedMenuItem<R>),
        Submenu(Submenu<R>),
    }

    impl<R: Runtime> Entry<R> {
        fn set_text(&self, text: &str) -> tauri::Result<()> {
            match self {
                Entry::Item(i) => i.set_text(text),
                Entry::Predefined(i) => i.set_text(text),
                Entry::Submenu(i) => i.set_text(text),
            }
        }
    }

    /// Every localized entry with its key in menu.json (managed state).
    struct Localized<R: Runtime>(Vec<(&'static str, Entry<R>)>);

    pub fn relabel<R: Runtime>(app: &AppHandle<R>, table: &Table) -> tauri::Result<()> {
        let Some(entries) = app.try_state::<Localized<R>>() else {
            return Ok(());
        };
        for (key, entry) in &entries.0 {
            if let Some(text) = table.get(*key) {
                entry.set_text(text)?;
            }
        }
        Ok(())
    }

    pub fn on_event<R: Runtime>(app: &AppHandle<R>, event: MenuEvent) {
        let id = event.id().as_ref();
        // The "More from hodgekou" items open in the browser.
        if let Some(link) = id.strip_prefix(LINK_PREFIX) {
            let _ = links::open(app, link);
            return;
        }
        // Custom Undo/Redo items: the frontend decides between text undo in a focused
        // input and git undo/redo; Select All is scoped the same way. "Check for Updates…" opens Settings and checks there,
        // "About GitDiff" opens Settings ▸ About, and "Star GitDiff on GitHub" runs the
        // shared star-or-open-browser flow in the frontend.
        let action = match id {
            UNDO => "undo",
            REDO => "redo",
            SELECT_ALL => "select-all",
            CHECK_UPDATE => "check-update",
            ABOUT => "about",
            STAR_REPO => "star-repo",
            _ => return,
        };
        // These two show something in the window, so bring it back if it is minimized
        // (⌘M) or hidden. A window that is already on screen is left as it is.
        if matches!(id, ABOUT | CHECK_UPDATE) {
            if let Some(w) = app.get_webview_window("main") {
                let minimized = w.is_minimized().unwrap_or(false);
                let hidden = !w.is_visible().unwrap_or(true);
                if minimized || hidden {
                    let _ = w.unminimize();
                    let _ = w.show();
                    let _ = w.set_focus();
                }
            }
        }
        let _ = app.emit("menu-action", action);
    }

    /// Custom app menu. The default macOS menu binds ⌘W to "Close Window", which would
    /// close the app instead of the current repo tab, and ⌘Z/⌘⇧Z to the native text undo,
    /// which would swallow our git undo/redo shortcuts. Instead ⌘Z/⌘⇧Z are custom items
    /// that emit `menu-action` ("undo" / "redo") to the frontend, which routes them to
    /// the focused text field or to git. ⌘A is a custom item too: the native Select All
    /// selects the whole page, so the frontend scopes it (text field, terminal, file list or
    /// code pane under the last click). Clipboard items stay so copy/paste keep working
    /// in inputs and the terminal.
    ///
    /// "About GitDiff" is a custom item too: the native About panel cannot show a
    /// clickable link, so it opens Settings ▸ About, which has the Star / repository row.
    /// "Star GitDiff on GitHub" emits a `menu-action` so the frontend runs the shared
    /// `gh` star-or-browser flow, and "More from hodgekou" opens catalog links (links.rs).
    pub fn build<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<Menu<R>> {
        let table = tables().get(INITIAL_LOCALE);
        let text = |key: &'static str| -> &str {
            table
                .and_then(|t| t.get(key))
                .map(String::as_str)
                .unwrap_or(key)
        };
        let mut localized: Vec<(&'static str, Entry<R>)> = Vec::new();
        // The three constructors below build an entry with its menu.json label and
        // remember it, so `relabel` can change the label later.
        let mut item = |id: String, key: &'static str, accelerator: Option<&str>| {
            let i = MenuItem::with_id(app, id, text(key), true, accelerator)?;
            localized.push((key, Entry::Item(i.clone())));
            tauri::Result::Ok(i)
        };
        let about = item(ABOUT.into(), "about", None)?;
        let check_update = item(CHECK_UPDATE.into(), "checkUpdate", None)?;
        let undo = item(UNDO.into(), "undo", Some("CmdOrCtrl+Z"))?;
        let redo = item(REDO.into(), "redo", Some("CmdOrCtrl+Shift+Z"))?;
        let select_all = item(SELECT_ALL.into(), "selectAll", Some("CmdOrCtrl+A"))?;
        let catalog = links::catalog();
        let repo = catalog
            .and_then(|c| c.own())
            .map(|_| item(STAR_REPO.into(), "repo", None))
            .transpose()?;
        let all_projects = item(
            format!("{LINK_PREFIX}{}", links::PROFILE),
            "allProjects",
            None,
        )?;

        let mut predefined = |key: &'static str,
                              make: fn(
            &AppHandle<R>,
            Option<&str>,
        ) -> tauri::Result<PredefinedMenuItem<R>>| {
            let i = make(app, Some(text(key)))?;
            localized.push((key, Entry::Predefined(i.clone())));
            tauri::Result::Ok(i)
        };
        let hide = predefined("hide", PredefinedMenuItem::hide)?;
        let hide_others = predefined("hideOthers", PredefinedMenuItem::hide_others)?;
        let quit = predefined("quit", PredefinedMenuItem::quit)?;
        let cut = predefined("cut", PredefinedMenuItem::cut)?;
        let copy = predefined("copy", PredefinedMenuItem::copy)?;
        let paste = predefined("paste", PredefinedMenuItem::paste)?;
        let minimize = predefined("minimize", PredefinedMenuItem::minimize)?;
        let fullscreen = predefined("fullscreen", PredefinedMenuItem::fullscreen)?;

        let mut submenu = |key: &'static str| {
            let s = Submenu::new(app, text(key), true)?;
            localized.push((key, Entry::Submenu(s.clone())));
            tauri::Result::Ok(s)
        };
        let more = submenu("more")?;
        let edit = submenu("edit")?;
        let window = submenu("window")?;

        // The app menu's own title is the app name whatever it is given.
        let app_menu = Submenu::new(app, "GitDiff", true)?;
        app_menu.append(&about)?;
        if let Some(repo) = &repo {
            app_menu.append(repo)?;
        }
        app_menu.append(&check_update)?;
        app_menu.append(&PredefinedMenuItem::separator(app)?)?;
        if let Some(catalog) = catalog {
            for p in catalog.siblings() {
                more.append(&MenuItem::with_id(
                    app,
                    format!("{LINK_PREFIX}{}", p.id),
                    &p.name,
                    true,
                    None::<&str>,
                )?)?;
            }
            more.append(&PredefinedMenuItem::separator(app)?)?;
            more.append(&all_projects)?;
            app_menu.append(&more)?;
            app_menu.append(&PredefinedMenuItem::separator(app)?)?;
        }
        app_menu.append_items(&[
            &hide,
            &hide_others,
            &PredefinedMenuItem::separator(app)?,
            &quit,
        ])?;
        edit.append_items(&[
            &undo,
            &redo,
            &PredefinedMenuItem::separator(app)?,
            &cut,
            &copy,
            &paste,
            &select_all,
        ])?;
        window.append_items(&[&minimize, &fullscreen])?;

        app.manage(Localized(localized));
        Menu::with_items(app, &[&app_menu, &edit, &window])
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Keys the menu is built from (see `mac::build`).
    const KEYS: [&str; 18] = [
        "about",
        "repo",
        "checkUpdate",
        "more",
        "allProjects",
        "hide",
        "hideOthers",
        "quit",
        "edit",
        "undo",
        "redo",
        "cut",
        "copy",
        "paste",
        "selectAll",
        "window",
        "minimize",
        "fullscreen",
    ];

    #[test]
    fn every_locale_has_every_menu_label() {
        let tables = tables();
        assert!(tables.contains_key("en") && tables.contains_key("zh-CN"));
        for (locale, table) in tables {
            assert_eq!(table.len(), KEYS.len(), "{locale}");
            for key in KEYS {
                let text = table.get(key).map(String::as_str).unwrap_or("");
                assert!(!text.trim().is_empty(), "{locale} has no {key}");
            }
        }
    }

    #[test]
    fn the_labels_differ_between_locales() {
        let tables = tables();
        assert_eq!(tables["en"]["about"], "About GitDiff");
        assert_eq!(tables["zh-CN"]["about"], "关于 GitDiff");
        assert_eq!(tables["en"]["repo"], "Star GitDiff on GitHub");
        assert_eq!(tables["zh-CN"]["repo"], "给 GitDiff 点个 Star");
        assert_eq!(tables["en"]["more"], "More from hodgekou");
        assert_eq!(tables["zh-CN"]["more"], "hodgekou 的更多作品");
    }
}
