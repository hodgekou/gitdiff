// The in-app "About" menu of the tab bar, for platforms without a native menu bar (Windows).
// Same entries, labels and actions as the macOS app menu (src-tauri/src/menu.rs).
import { ExternalLink, Info, RefreshCw, Star } from "lucide-react";
import { create } from "zustand";
import { errMsg } from "../api/git";
import { openLink, starSelfRepo } from "../api/links";
import { PROFILE_LINK, SELF, SIBLINGS } from "../lib/products";
import { runStarSelfAction } from "../lib/starSelf";
import { useSettings } from "../store/settings";
import { checkForUpdates } from "../store/updates";
import { m } from "../i18n/locales/menu";
import { m as settings } from "../i18n/locales/settings";
import { openSettings } from "./shortcuts";
import { toast, type MenuItem } from "./ui";

const useStarState = create<{ starring: boolean; setStarring: (starring: boolean) => void }>((set) => ({
  starring: false,
  setStarring: (starring) => set({ starring }),
}));

export const useStarring = () => useStarState((s) => s.starring);

/** Open a catalog link (src/lib/products.ts) in the default browser; a failure is reported as a toast. */
export const openCatalogLink = (id: string) =>
  void openLink(id).catch((e) => toast.error(settings.t("aboutOpenFailed", { error: errMsg(e) })));

/**
 * Star this app's GitHub repository: if already starred, open it in the browser; otherwise try
 * one-click `gh` star and silently fall back to the browser on any unavailable / failure case.
 */
export function starSelf() {
  return runStarSelfAction({
    isStarred: () => useSettings.getState().starredSelf,
    isStarring: () => useStarState.getState().starring,
    setStarring: (v) => useStarState.getState().setStarring(v),
    markStarred: () => useSettings.getState().set({ starredSelf: true }),
    tryStar: () => starSelfRepo(),
    openBrowser: () => openCatalogLink(SELF.id),
    notifyStarred: () => toast.ok(settings.t("aboutStarSuccess")),
  });
}

/** About GitDiff, Star GitDiff on GitHub, and the "More from hodgekou" submenu. */
export function appMenuItems(): MenuItem[] {
  const link = <ExternalLink size={16} />;
  return [
    { label: m.t("about"), icon: <Info size={16} />, onClick: () => openSettings("about") },
    { label: m.t("repo"), icon: <Star size={16} />, onClick: () => void starSelf() },
    {
      label: m.t("checkUpdate"),
      icon: <RefreshCw size={16} />,
      onClick: () => {
        openSettings("general");
        void checkForUpdates({ manual: true });
      },
    },
    "sep",
    {
      label: m.t("more"),
      submenu: [
        ...SIBLINGS.map((p): MenuItem => ({ label: p.name, onClick: () => openCatalogLink(p.id) })),
        "sep",
        { label: m.t("allProjects"), icon: link, onClick: () => openCatalogLink(PROFILE_LINK) },
      ],
    },
  ];
}
