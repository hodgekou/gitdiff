// Core interaction flow for "Star GitDiff on GitHub" (pure: no React / Tauri, unit-tested).
// Shared by Settings → About primary button, macOS native menu, and Windows in-app menu.

export type StarActionOutcome = "opened-browser" | "busy" | "starred" | "fallback-browser";

export interface StarSelfDeps {
  isStarred: () => boolean;
  isStarring: () => boolean;
  setStarring: (starring: boolean) => void;
  markStarred: () => void;
  tryStar: () => Promise<boolean>;
  openBrowser: () => void;
  notifyStarred: () => void;
}

/**
 * Execute the Star interaction flow:
 * - Already starred: open the repository page directly in the default browser.
 * - Already in flight: ignore duplicate triggers.
 * - Otherwise: try one-click `gh` star. On success, persist `starredSelf = true` and show a
 *   thank-you toast; on any failure or rejection, silently fall back to opening the browser.
 */
export async function runStarSelfAction(deps: StarSelfDeps): Promise<StarActionOutcome> {
  if (deps.isStarred()) {
    deps.openBrowser();
    return "opened-browser";
  }
  if (deps.isStarring()) {
    return "busy";
  }
  deps.setStarring(true);
  let starred = false;
  try {
    starred = (await deps.tryStar()) === true;
  } catch {
    starred = false;
  } finally {
    deps.setStarring(false);
  }
  if (starred) {
    deps.markStarred();
    deps.notifyStarred();
    return "starred";
  }
  deps.openBrowser();
  return "fallback-browser";
}
