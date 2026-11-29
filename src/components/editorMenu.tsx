// Menu items for "open in editor / IDE" shared by the toolbar, tab bar, diff view and file menus.
import { Check, RefreshCw, Settings2, SquareCode } from "lucide-react";
import type { OpenTarget } from "../api/editors";
import { allEditorOptions, chosenEditor, detectEditors, openInEditor, useEditors } from "../store/editors";
import { openSettings } from "./shortcuts";
import type { MenuItem } from "./ui";

export const editorIcon = (size = 14) => <SquareCode size={size} />;

/** One item per available editor (detected + custom); picking one opens with it and remembers it for the repo. */
export function editorPickItems(root: string, target: OpenTarget = {}): MenuItem[] {
  const cur = chosenEditor(root)?.editor.id ?? null;
  return allEditorOptions().map((o) => ({
    label: o.name,
    hint: o.custom ? "自定义" : undefined,
    icon: o.id === cur ? <Check size={14} /> : undefined,
    onClick: () => void openInEditor(root, { ...target, editorId: o.id }),
  }));
}

/** Toolbar ▾ menu: editors, then "刷新列表" / "设置…". */
export function editorMenuItems(root: string): MenuItem[] {
  const picks = editorPickItems(root);
  const { error, detecting, installed } = useEditors.getState();
  const items: MenuItem[] = [];
  if (picks.length) items.push(...picks);
  else
    items.push({
      label: detecting || installed === null ? "正在检测编辑器…" : error ? `检测失败：${error}` : "没有检测到编辑器 / IDE",
      disabled: true,
    });
  items.push(
    "sep",
    {
      label: "刷新列表",
      icon: <RefreshCw size={14} />,
      onClick: () => void detectEditors(true),
    },
    picks.length
      ? { label: "设置…", icon: <Settings2 size={14} />, onClick: () => openSettings("editors") }
      : { label: "设置自定义编辑器…", icon: <Settings2 size={14} />, onClick: () => openSettings("editors") },
  );
  return items;
}

/**
 * "在 <Editor> 中打开" for a file (or the repo) plus, when there is a choice, a "用其他编辑器打开" submenu.
 * `disabled`: e.g. the file doesn't exist in the working tree. `generic`: label "在 IDE 中打开" (editor as hint).
 */
export function openInEditorItems(root: string, target: OpenTarget = {}, opts: { disabled?: boolean; generic?: boolean } = {}): MenuItem[] {
  const { disabled = false, generic = false } = opts;
  const cur = chosenEditor(root)?.editor ?? null;
  const items: MenuItem[] = [
    {
      label: cur && !generic ? `在 ${cur.name} 中打开` : "在 IDE 中打开",
      hint: generic ? cur?.name : undefined,
      icon: editorIcon(),
      disabled: disabled || !cur,
      onClick: () => void openInEditor(root, target),
    },
  ];
  const picks = editorPickItems(root, target);
  if (picks.length > 1) items.push({ label: "用其他编辑器打开", disabled, submenu: picks });
  return items;
}
