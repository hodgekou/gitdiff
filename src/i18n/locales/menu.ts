// Strings of the app menu: the native macOS menu bar (src-tauri/src/menu.rs embeds menu.json and
// relabels the menu when the language changes) and the in-app menu of the tab bar on other
// platforms (src/components/appMenu.tsx). JSON, unlike the other tables, so both sides share it.
import tables from "./menu.json" with { type: "json" };
import { defineMessages } from "../index.ts";

export const m = defineMessages(tables);
