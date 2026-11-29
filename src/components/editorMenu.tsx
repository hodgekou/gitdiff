// Menu items for "open in editor / IDE" shared by the toolbar, tab bar, diff view and file menus.
import { Check, RefreshCw, Settings2, SquareCode } from "lucide-react";
import type { OpenTarget } from "../api/editors";
import { allEditorOptions, chosenEditor, detectEditors, openInEditor, useEditors } from "../store/editors";
import { openSettings } from "./shortcuts";
import type { MenuItem } from "./ui";
import { m } from "../i18n/locales/chrome";

export const editorIcon = (size = 14) => <SquareCode size={size} />;

/** One item per available editor (detected + custom); picking one opens with it and remembers it for the repo. */
export function editorPickItems(root: string, target: OpenTarget = {}): MenuItem[] {
  const cur = chosenEditor(root)?.editor.id ?? null;
  return allEditorOptions().map((o) => ({
    label: o.name,
    hint: o.custom ? m.t("editorCustom") : undefined,
    icon: o.id === cur ? <Check size={16} /> : undefined,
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
      label: detecting || installed === null ? m.t("editorDetecting") : error ? m.t("editorDetectFailed", { error }) : m.t("editorNone"),
      disabled: true,
    });
  items.push(
    "sep",
    {
      label: m.t("editorRefresh"),
      icon: <RefreshCw size={16} />,
      onClick: () => void detectEditors(true),
    },
    picks.length
      ? { label: m.t("editorSettings"), icon: <Settings2 size={16} />, onClick: () => openSettings("editors") }
      : { label: m.t("editorSetupCustom"), icon: <Settings2 size={16} />, onClick: () => openSettings("editors") },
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
      label: cur && !generic ? m.t("editorOpenIn", { editor: cur.name }) : m.t("editorOpenInIde"),
      hint: generic ? cur?.name : undefined,
      icon: editorIcon(),
      disabled: disabled || !cur,
      onClick: () => void openInEditor(root, target),
    },
  ];
  const picks = editorPickItems(root, target);
  if (picks.length > 1) items.push({ label: m.t("editorOpenWith"), disabled, submenu: picks });
  return items;
}
