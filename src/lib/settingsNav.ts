// Settings dialog navigation + field parsing (pure: no React / Tauri, unit-tested).

/** Pages of the settings dialog, in nav order. */
export const SETTINGS_PAGES = ["general", "appearance", "terminal", "editors", "accounts", "security", "cli", "shortcuts", "about"] as const;
export type SettingsPage = (typeof SETTINGS_PAGES)[number];

const isPage = (v: string): v is SettingsPage => (SETTINGS_PAGES as readonly string[]).includes(v);

/**
 * Page to show for an `openSettings(section)` request. Sections ("general", "editors", "accounts", "about") share
 * their page's id; anything unknown or missing opens the first page.
 */
export function pageForSection(section: string | null | undefined): SettingsPage {
  return section && isPage(section) ? section : SETTINGS_PAGES[0];
}

/**
 * Roving focus in a vertical tablist: index to move to for a key, or null when the key is not a
 * navigation key. Arrows wrap around; Home / End jump to the ends.
 */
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
