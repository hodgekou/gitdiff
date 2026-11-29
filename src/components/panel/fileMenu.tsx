// Context-menu items shared by the WIP panel and commit details.
import { Copy, ExternalLink, FolderOpen, EyeOff } from "lucide-react";
import { git, errMsg } from "../../api/git";
import { copy, run } from "../../store/ops";
import { toast, type MenuItem } from "../ui";
import { isMac } from "../shortcuts";
import { openInEditorItems } from "../editorMenu";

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
  await run(root, "忽略", () => git.ignorePath(root, pattern), { success: `已添加到 .gitignore：${pattern}` });
}

/** "忽略" submenu for an (untracked or modified) working-tree file. */
export function ignoreMenu(root: string, path: string): MenuItem {
  const ext = extOf(path);
  const dir = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : null;
  const items: MenuItem[] = [{ label: `忽略此文件`, hint: path, onClick: () => ignore(root, "/" + escapeIgnore(path)) }];
  if (ext) items.push({ label: `忽略所有 *.${ext} 文件`, onClick: () => ignore(root, `*.${ext}`) });
  if (dir) items.push({ label: `忽略目录 ${dir}/`, onClick: () => ignore(root, "/" + escapeIgnore(dir) + "/") });
  return { label: "忽略", icon: <EyeOff size={14} />, submenu: items };
}

const revealLabel = isMac ? "在 Finder 中显示" : "在资源管理器中显示";

/** Open / reveal / copy-path items for a file in the working tree. */
export function fileItems(root: string, path: string, opts: { existsOnDisk?: boolean } = {}): MenuItem[] {
  const exists = opts.existsOnDisk ?? true;
  return [
    {
      label: "用默认程序打开",
      icon: <ExternalLink size={14} />,
      disabled: !exists,
      onClick: () => git.openFile(root, path).catch((e) => toast.error(errMsg(e))),
    },
    ...openInEditorItems(root, { path }, { disabled: !exists }),
    {
      label: revealLabel,
      icon: <FolderOpen size={14} />,
      disabled: !exists,
      onClick: () => git.revealFile(root, path).catch((e) => toast.error(errMsg(e))),
    },
    "sep",
    { label: "复制路径", icon: <Copy size={14} />, onClick: () => copy(path, "路径") },
    { label: "复制完整路径", onClick: () => copy(joinPath(root, path), "完整路径") },
  ];
}

function joinPath(root: string, rel: string): string {
  const winStyle = /^[A-Za-z]:[\\/]/.test(root) || root.includes("\\");
  const sep = winStyle ? "\\" : "/";
  const r = root.replace(/[\\/]+$/, "");
  return r + sep + (winStyle ? rel.replace(/\//g, "\\") : rel);
}
