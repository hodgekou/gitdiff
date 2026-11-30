// Typed wrapper around the Rust command in src-tauri/src/menu.rs.
import { invoke } from "@tauri-apps/api/core";
import type { Locale } from "../i18n";

/** Relabel the native app menu (macOS) in this language. Does nothing on other platforms. */
export const setMenuLocale = (locale: Locale) => invoke<void>("set_menu_locale", { locale });
