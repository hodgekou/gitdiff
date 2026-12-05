// Settings dialog navigation + field parsing (pure: no React / Tauri, unit-tested).

/** Pages of the settings dialog, in nav order. */
export const SETTINGS_PAGES = ["general", "appearance", "terminal", "editors", "fileTypes", "ssh", "github", "security", "cli", "shortcuts", "about"] as const;
export type SettingsPage = (typeof SETTINGS_PAGES)[number];

const isPage = (v: string): v is SettingsPage => (SETTINGS_PAGES as readonly string[]).includes(v);

/** Page for an `openSettings(section)` request (sections share their page's id); unknown → first page. */
export function pageForSection(section: string | null | undefined): SettingsPage {
  return section && isPage(section) ? section : SETTINGS_PAGES[0];
}

/** Roving focus in a vertical tablist: index to move to for `key`, or null when it isn't a navigation key. */
export function tabKeyTarget(index: number, key: string, count: number): number | null {
  if (count <= 0) return null;
  switch (key) {
    case "ArrowDown":
      return (index + 1) % count;
    case "ArrowUp":
      return (index - 1 + count) % count;
    case "Home":
      return 0;
    case "End":
      return count - 1;
    default:
      return null;
  }
}

/** A whole number typed in a settings field, or null when it is not an integer within [min, max]. */
export function parseBoundedInt(text: string, min: number, max: number): number | null {
  const s = text.trim();
  if (!/^\d{1,9}$/.test(s)) return null;
  const n = Number(s);
  return n >= min && n <= max ? n : null;
}
