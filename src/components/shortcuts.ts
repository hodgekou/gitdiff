// Global keyboard shortcuts + small shared helpers for the chrome (tab bar, toolbar, sidebar, status bar).
import { useEffect } from "react";
import { create } from "zustand";
import { open } from "@tauri-apps/plugin-dialog";
import { errMsg } from "../api/git";
import { useRepos } from "../store/repo";
import { useSettings } from "../store/settings";
import * as ops from "../store/ops";
import { openInEditor } from "../store/editors";
import { isModalOpen, toast } from "./ui";
import { isImeKey } from "../lib/keys";
import { isCopyBuffer, selectAllAtPointer } from "./selectAll";
import { m } from "../i18n/locales/shortcuts";

// ---------------------------------------------------------------- platform
export const isMac =
  typeof navigator !== "undefined" && /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);

/** Custom DOM events other components listen to. */
export const FOCUS_SEARCH_EVENT = "gitdiff:focus-search";
export const FOCUS_FILTER_EVENT = "gitdiff:focus-filter";
/** Dispatched (bubbling) on the focused terminal element: select the whole terminal buffer. */
export const TERMINAL_SELECT_ALL_EVENT = "gitdiff:terminal-select-all";

/** Format a key combo: ["mod","shift","P"] -> "⌘⇧P" on macOS, "Ctrl+Shift+P" elsewhere. */
export function formatKeys(keys: string[]): string {
  const mac: Record<string, string> = { mod: "⌘", shift: "⇧", alt: "⌥", ctrl: "⌃" };
  const win: Record<string, string> = { mod: "Ctrl", shift: "Shift", alt: "Alt", ctrl: "Ctrl" };
  const map = isMac ? mac : win;
  const parts = keys.map((k) => map[k] ?? k);
  return isMac ? parts.join("") : parts.join("+");
}

export interface ShortcutDef { keys: string[]; desc: string; group: string }

type ShortcutKey = Parameters<typeof m.t>[0];
type Group = "groupTabs" | "groupRepo" | "groupView" | "groupApp";
/** `group` / `desc` are getters: they are translated with the current locale whenever they are read. */
const def = (group: Group, keys: string[], desc: ShortcutKey): ShortcutDef => ({
  keys,
  get group() {
    return m.t(group);
  },
  get desc() {
    return m.t(desc);
  },
});

/** Everything listed in the shortcut help dialog (global ones are implemented below). */
export const SHORTCUTS: ShortcutDef[] = [
  def("groupTabs", ["mod", "T"], "newTab"),
  def("groupTabs", ["mod", "W"], "closeTab"),
  def("groupTabs", ["mod", "1…9"], "switchTab"),
  def("groupTabs", ["ctrl", "Tab"], "nextTab"),
  def("groupTabs", ["mod", "O"], "openRepo"),
  def("groupRepo", ["mod", "R"], "refresh"),
  ...(isMac ? [] : [def("groupRepo", ["F5"], "refresh")]),
  def("groupRepo", ["mod", "Z"], "undo"),
  def("groupRepo", isMac ? ["mod", "shift", "Z"] : ["mod", "Y"], "redo"),
  def("groupRepo", ["mod", "shift", "P"], "pull"),
  def("groupRepo", ["mod", "shift", "K"], "push"),
  def("groupRepo", ["mod", "shift", "B"], "newBranch"),
  def("groupRepo", ["mod", "shift", "S"], "stash"),
  def("groupRepo", ["mod", "shift", "O"], "openInEditor"),
  def("groupRepo", ["mod", "Enter"], "commit"),
  def("groupView", ["mod", "F"], "searchCommits"),
  def("groupView", ["mod", "alt", "F"], "filterBranches"),
  def("groupView", ["ctrl", "`"], "toggleTerminal"),
  ...(isMac ? [def("groupView", ["mod", "K"], "clearTerminal")] : []),
  def("groupView", ["mod", "="], "zoomIn"),
  def("groupView", ["mod", "-"], "zoomOut"),
  def("groupView", ["mod", "0"], "zoomReset"),
  def("groupView", ["Esc"], "escape"),
  def("groupApp", ["mod", ","], "settings"),
  def("groupApp", ["mod", "/"], "shortcutHelp"),
];

// ---------------------------------------------------------------- overlays (settings / shortcut help)
export type Overlay = "settings" | "shortcuts" | null;
/** Settings page to show when the dialog opens, or to switch to when it is already open. */
export type SettingsSection = "general" | "editors" | "accounts" | "about";
interface OverlayStore {
  overlay: Overlay;
  section: SettingsSection | null;
  /** Counts `set` calls, so asking for the section that was asked for last time is still a new request. */
  request: number;
  set: (o: Overlay, section?: SettingsSection | null) => void;
}
export const useOverlay = create<OverlayStore>((set) => ({
  overlay: null,
  section: null,
  request: 0,
  set: (overlay, section = null) => set((s) => ({ overlay, section, request: s.request + 1 })),
}));
export const openSettings = (section: SettingsSection | null = null) => useOverlay.getState().set("settings", section);
export const openShortcutHelp = () => useOverlay.getState().set("shortcuts");

export const openSettingsAt = (section: SettingsSection) => openSettings(section);

// ---------------------------------------------------------------- helpers
export const ZOOM_MIN = 0.7;
export const ZOOM_MAX = 1.6;
export function setZoom(z: number) {
  const v = Math.round(Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, z)) * 10) / 10;
  useSettings.getState().set({ zoom: v });
}

/** Native folder picker. Resolves to the chosen absolute path or null. */
export async function pickFolder(title?: string): Promise<string | null> {
  try {
    const r = await open({ directory: true, multiple: false, title });
    return typeof r === "string" ? r : null;
  } catch (e) {
    toast.error(errMsg(e));
    return null;
  }
}

export async function openRepoDialog() {
  const p = await pickFolder(m.t("openRepoTitle"));
  if (p) await useRepos.getState().openRepo(p);
}

// ---------------------------------------------------------------- global keydown
/** A text field / contenteditable has the keys (not the hidden copy buffer of a code select-all). */
export function isTyping(t: EventTarget | null): boolean {
  if (!(t instanceof HTMLElement) || isCopyBuffer(t)) return false;
  return t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable;
}
/** The integrated terminal has focus (xterm's hidden textarea, or anything inside the xterm element). */
function inTerminal(t: EventTarget | null): boolean {
  if (!(t instanceof HTMLElement)) return false;
  return t.classList.contains("xterm-helper-textarea") || !!t.closest(".xterm");
}

function cycleTab(dir: number) {
  const { tabs, active, setActive } = useRepos.getState();
  if (tabs.length === 0) return;
  const i = active ? tabs.indexOf(active) : -1;
  const next = i < 0 ? (dir > 0 ? 0 : tabs.length - 1) : (i + dir + tabs.length) % tabs.length;
  setActive(tabs[next]);
}

// ---------------------------------------------------------------- undo / redo routing
let lastUndo = { action: "", at: 0 };
/**
 * Route undo/redo from the keyboard (Windows/Linux, or macOS without the native menu) or from the
 * native macOS Edit menu ("menu-action" event):
 *  - focus in a text field / contenteditable → native text undo,
 *  - focus in the terminal → ignored (the shell owns the keys),
 *  - otherwise → git undo/redo of the active repo.
 * `fromMenu`: the menu swallowed the key, so text undo has to be triggered by hand.
 */
export function routeUndo(action: "undo" | "redo", fromMenu: boolean): void {
  const el = document.activeElement;
  if (inTerminal(el)) return;
  if (isTyping(el)) {
    if (fromMenu) document.execCommand(action);
    return;
  }
  if (isModalOpen()) return; // never run git undo behind a dialog
  // If both the keydown and the menu item fire for the same keystroke, act once.
  const now = Date.now();
  if (lastUndo.action === action && now - lastUndo.at < 250) return;
  lastUndo = { action, at: now };
  const { active } = useRepos.getState();
  if (!active) return;
  void (action === "undo" ? ops.undo(active) : ops.redo(active));
}

// ---------------------------------------------------------------- select all
let lastSelectAll = 0;
/**
 * Route Select All from the keyboard (⌘A / Ctrl+A keydown) or the native macOS Edit menu ("menu-action"),
 * scoped to where the user is working instead of the whole page:
 *  - text field → its own text (native),
 *  - terminal → the terminal buffer (Windows/Linux: Ctrl+A stays the shell's start-of-line),
 *  - a select-all target under the last click (file list, code pane) → that target (see selectAll.ts),
 *  - anywhere else → nothing.
 * `fromMenu`: the menu swallowed the key, so text select-all has to be triggered by hand.
 * Returns false when the keydown should keep its default action.
 */
export function routeSelectAll(fromMenu: boolean): boolean {
  const el = document.activeElement;
  if (inTerminal(el)) {
    if (!isMac) return false;
    el!.dispatchEvent(new CustomEvent(TERMINAL_SELECT_ALL_EVENT, { bubbles: true }));
    return true;
  }
  if (isTyping(el)) {
    if (fromMenu) document.execCommand("selectAll");
    return fromMenu;
  }
  // If both the keydown and the menu item fire for the same keystroke, act once.
  const now = Date.now();
  if (now - lastSelectAll < 250) return true;
  lastSelectAll = now;
  if (!isModalOpen()) selectAllAtPointer();
  return true;
}

/** Ctrl-based keys that must work even while xterm has focus (it would otherwise swallow them). */
function onKeyCapture(e: KeyboardEvent) {
  if (isImeKey(e) || !e.ctrlKey || e.metaKey || e.altKey) return;
  if (isModalOpen()) return;
  if (e.code === "Backquote" && !e.shiftKey) {
    e.preventDefault();
    e.stopPropagation();
    const { active, toggleTerminal } = useRepos.getState();
    if (active) toggleTerminal(active);
  } else if (e.key === "Tab") {
    e.preventDefault();
    e.stopPropagation();
    cycleTab(e.shiftKey ? -1 : 1);
  }
}

/**
 * Webview reload keys: F5, Ctrl/⌘+F5, Ctrl/⌘+R, Ctrl/⌘+Shift+R. A reload orphans running git ops,
 * terminals and undo history, so they never reach the webview. Plain F5 / mod+R refresh the repo instead.
 */
function reloadKey(e: KeyboardEvent): "refresh" | "block" | null {
  const mod = isMac ? e.metaKey : e.ctrlKey;
  if (e.key === "F5" || e.code === "F5") return !mod && !e.shiftKey && !e.altKey ? "refresh" : "block";
  if (mod && e.code === "KeyR") return !e.shiftKey && !e.altKey ? "refresh" : "block";
  return null;
}

function onKey(e: KeyboardEvent) {
  if (e.defaultPrevented || isImeKey(e)) return;
  const reload = reloadKey(e);
  if (reload) {
    // (inside the terminal the shell gets Ctrl+R / F5: xterm handles them and marks them defaultPrevented)
    e.preventDefault();
    e.stopPropagation();
    if (reload === "refresh" && !isModalOpen()) {
      const { active, refreshAll } = useRepos.getState();
      // explicit refresh: re-read the log even if no ref moved
      if (active) void refreshAll(active, true);
    }
    return;
  }
  const mod = isMac ? e.metaKey : e.ctrlKey;
  if (!mod) return;
  if (isMac && e.ctrlKey) return; // ⌘⌃ combos are not ours
  // Select All: never the whole page (also behind a dialog)
  if (e.code === "KeyA" && !e.shiftKey && !e.altKey) {
    if (routeSelectAll(false)) {
      e.preventDefault();
      e.stopPropagation();
    }
    return;
  }
  // A dialog owns the keyboard: no tab switching / closing / repo actions behind it.
  if (isModalOpen()) return;
  const target = e.target as HTMLElement | null;
  const terminal = inTerminal(target);
  // On Windows/Linux Ctrl+W/R/F/... are shell keys inside the terminal — let them through.
  if (!isMac && terminal) return;
  const typing = isTyping(target);
  const { active, tabs, setActive } = useRepos.getState();
  const code = e.code;
  const k = e.key;
  const plain = !e.shiftKey && !e.altKey;
  const stop = () => {
    e.preventDefault();
    e.stopPropagation();
  };

  // zoom
  if (!e.altKey && (k === "=" || k === "+" || code === "NumpadAdd")) {
    stop();
    return setZoom(useSettings.getState().zoom + 0.1);
  }
  if (!e.altKey && (k === "-" || k === "_" || code === "NumpadSubtract")) {
    stop();
    return setZoom(useSettings.getState().zoom - 0.1);
  }
  if (plain && (code === "Digit0" || code === "Numpad0")) {
    stop();
    return setZoom(1);
  }
  // tabs
  const digit = /^Digit([1-9])$/.exec(code);
  if (plain && digit) {
    stop();
    const n = Number(digit[1]);
    const idx = n === 9 ? tabs.length - 1 : n - 1;
    if (tabs[idx]) setActive(tabs[idx]);
    return;
  }
  if (plain && code === "KeyT") {
    stop();
    return setActive(null);
  }
  if (plain && code === "KeyW") {
    stop();
    if (active) void ops.closeTab(active);
    return;
  }
  if (plain && code === "KeyO") {
    stop();
    void openRepoDialog();
    return;
  }
  if (plain && code === "Comma") {
    stop();
    return openSettings();
  }
  if (!e.altKey && code === "Slash") {
    stop();
    return openShortcutHelp();
  }
  // focus search / filter
  if (e.altKey && !e.shiftKey && code === "KeyF") {
    stop();
    window.dispatchEvent(new CustomEvent(FOCUS_FILTER_EVENT));
    return;
  }
  if (plain && code === "KeyF") {
    if (!active) return;
    stop();
    window.dispatchEvent(new CustomEvent(FOCUS_SEARCH_EVENT));
    return;
  }

  // repo operations — need an active repo, and never while typing or in the terminal
  // (⌘⇧K etc. would otherwise fire on top of what the user is typing).
  if (!active || typing || terminal) return;
  if (!e.altKey && code === "KeyZ") {
    stop();
    return routeUndo(e.shiftKey ? "redo" : "undo", false);
  }
  if (!isMac && plain && code === "KeyY") {
    stop();
    return routeUndo("redo", false);
  }
  if (e.shiftKey && !e.altKey) {
    if (code === "KeyP") {
      stop();
      void ops.pull(active);
    } else if (code === "KeyK") {
      stop();
      void ops.push(active);
    } else if (code === "KeyB") {
      stop();
      void ops.createBranch(active);
    } else if (code === "KeyS") {
      stop();
      void ops.stash(active);
    } else if (code === "KeyO") {
      // not a git op: works while one is running
      stop();
      void openInEditor(active);
    }
  }
}

export function useShortcuts() {
  useEffect(() => {
    window.addEventListener("keydown", onKeyCapture, true);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKeyCapture, true);
      window.removeEventListener("keydown", onKey);
    };
  }, []);
}
