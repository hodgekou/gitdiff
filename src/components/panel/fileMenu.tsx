// Context-menu items shared by the WIP panel and commit details.
import { Copy, ExternalLink, FolderOpen, EyeOff } from "lucide-react";
import { git, errMsg } from "../../api/git";
import { copy, run } from "../../store/ops";
import { toast, type MenuItem } from "../ui";
import { isMac } from "../shortcuts";
import { openInEditorItems } from "../editorMenu";
import { m } from "../../i18n/locales/panel";

/** Escape gitignore glob metacharacters so a literal path matches only itself. */
export function escapeIgnore(p: string): string {
  let s = p.replace(/[\\*?[\]!#]/g, (c) => "\\" + c);
  // Trailing spaces are stripped by git unless escaped.
  s = s.replace(/ +$/, (m) => m.replace(/ /g, "\\ "));
  return s;
}

function extOf(path: string): string | null {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const i = name.lastIndexOf(".");
  if (i <= 0 || i === name.length - 1) return null;
  const ext = name.slice(i + 1);
  return /^[A-Za-z0-9_+-]{1,32}$/.test(ext) ? ext : null;
}

async function ignore(root: string, pattern: string) {
  await run(root, m.t("ignore"), () => git.ignorePath(root, pattern), { success: m.t("ignoreAdded", { pattern }) });
}

/** "忽略" submenu for an (untracked or modified) working-tree file. */
export function ignoreMenu(root: string, path: string): MenuItem {
  const ext = extOf(path);
  const dir = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : null;
  const items: MenuItem[] = [{ label: m.t("ignoreThisFile"), hint: path, onClick: () => ignore(root, "/" + escapeIgnore(path)) }];
  if (ext) items.push({ label: m.t("ignoreAllExt", { ext }), onClick: () => ignore(root, `*.${ext}`) });
  if (dir) items.push({ label: m.t("ignoreDir", { dir }), onClick: () => ignore(root, "/" + escapeIgnore(dir) + "/") });
  return { label: m.t("ignore"), icon: <EyeOff size={16} />, submenu: items };
}

const revealLabel = () => m.t(isMac ? "revealInFinder" : "revealInExplorer");

/** Open / reveal / copy-path items for a file in the working tree. */
export function fileItems(root: string, path: string, opts: { existsOnDisk?: boolean } = {}): MenuItem[] {
  const exists = opts.existsOnDisk ?? true;
  return [
    {
      label: m.t("openWithDefault"),
      icon: <ExternalLink size={16} />,
      disabled: !exists,
      onClick: () => git.openFile(root, path).catch((e) => toast.error(errMsg(e))),
    },
    ...openInEditorItems(root, { path }, { disabled: !exists }),
    {
      label: revealLabel(),
      icon: <FolderOpen size={16} />,
      disabled: !exists,
      onClick: () => git.revealFile(root, path).catch((e) => toast.error(errMsg(e))),
    },
    "sep",
    { label: m.t("copyPath"), icon: <Copy size={16} />, onClick: () => copy(path, m.t("copiedPath")) },
    { label: m.t("copyFullPath"), onClick: () => copy(joinPath(root, path), m.t("copiedFullPath")) },
  ];
}

function joinPath(root: string, rel: string): string {
  const winStyle = /^[A-Za-z]:[\\/]/.test(root) || root.includes("\\");
  const sep = winStyle ? "\\" : "/";
  const r = root.replace(/[\\/]+$/, "");
  return r + sep + (winStyle ? rel.replace(/\//g, "\\") : rel);
}
