// The in-app "About" menu of the tab bar, for platforms without a native menu bar (Windows).
// Same entries, labels and actions as the macOS app menu (src-tauri/src/menu.rs).
import { ExternalLink, Info } from "lucide-react";
import { errMsg } from "../api/git";
import { openLink } from "../api/links";
import { PROFILE_LINK, SELF, SIBLINGS } from "../lib/products";
import { m } from "../i18n/locales/menu";
import { m as settings } from "../i18n/locales/settings";
import { openSettings } from "./shortcuts";
import { toast, type MenuItem } from "./ui";

/** Open a catalog link (src/lib/products.ts) in the default browser; a failure is reported as a toast. */
export const openCatalogLink = (id: string) =>
  void openLink(id).catch((e) => toast.error(settings.t("aboutOpenFailed", { error: errMsg(e) })));

/** About GitDiff, GitHub Repository, and the "More from hodgekou" submenu. */
export function appMenuItems(): MenuItem[] {
  const link = <ExternalLink size={16} />;
  return [
    { label: m.t("about"), icon: <Info size={16} />, onClick: () => openSettings("about") },
    { label: m.t("repo"), icon: link, onClick: () => openCatalogLink(SELF.id) },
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
