// "Star GitDiff on GitHub" flow (pure, unit-tested), shared by Settings → About and the app menus.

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

/** Already starred: open the repo page. In flight: ignore. Otherwise try `gh` star; on success persist
 *  `starredSelf` and thank the user, on any failure silently open the browser instead. */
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
