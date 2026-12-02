// Select All (⌘A / Ctrl+A) scoped to the part of the window the user last clicked, instead of the webview
// default that selects the whole page. The router lives in shortcuts.ts (routeSelectAll); this module holds
// the targets it dispatches to:
//  - useSelectAllTarget: any element (e.g. a file list) with its own select-all action,
//  - useCodeSelectAll: a virtualized code pane. Only the visible rows exist in the DOM, so a DOM selection
//    can't hold the whole file. Like CodeMirror / Monaco, the pane's full text goes into a hidden, focused,
//    read-only textarea and is selected there: native copy (⌘C / Ctrl+C / Edit ▸ Copy) then copies all of
//    it, and the pane draws the selection itself. Any click, Esc or focus change drops the selection.
import { useCallback, useEffect, useRef, useState, type MutableRefObject } from "react";

type Action = (() => void) | undefined;

/** element → its current select-all action (undefined: a scope that swallows Select All and does nothing) */
const targets = new Map<HTMLElement, () => Action>();
let lastPointer: Element | null = null;

/** the code pane whose text is in the copy buffer */
let holder: { text: () => string; clear: () => void } | null = null;
let buffer: HTMLTextAreaElement | null = null;

if (typeof window !== "undefined") {
  window.addEventListener(
    "pointerdown",
    (e) => {
      const el = e.target instanceof Element ? e.target : null;
      // the scroller itself is only hit on its scrollbar: scrolling keeps the selection
      if (el?.classList.contains("vs-scroll") || el?.classList.contains("dv-pane")) return;
      lastPointer = el;
      // a click anywhere drops a code select-all (even where mousedown is prevented and focus would stay)
      if (holder && buffer && e.target !== buffer) buffer.blur();
    },
    true,
  );
}

/** The hidden textarea holding a code pane's full text (it must not count as a text field for shortcuts). */
export function isCopyBuffer(el: Element | null): boolean {
  return !!el && el === buffer;
}

function release() {
  const h = holder;
  holder = null;
  if (buffer) buffer.value = "";
  h?.clear();
}

function copyBuffer(): HTMLTextAreaElement {
  if (buffer) return buffer;
  const ta = document.createElement("textarea");
  ta.className = "copy-buffer";
  ta.readOnly = true;
  ta.tabIndex = -1;
  ta.spellcheck = false;
  ta.setAttribute("aria-hidden", "true");
  // switching to another app blurs it too: keep the selection for when the window comes back
  ta.addEventListener("blur", () => {
    if (document.hasFocus()) release();
  });
  // copy the pane's current text (it may have been refreshed since the select-all)
  ta.addEventListener("copy", (e) => {
    if (!holder || !e.clipboardData) return;
    e.clipboardData.setData("text/plain", holder.text());
    e.preventDefault();
  });
  // Esc drops the selection first (and doesn't reach the diff view, which would close)
  ta.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    e.preventDefault();
    e.stopPropagation();
    ta.blur();
  });
  document.body.appendChild(ta);
  buffer = ta;
  return ta;
}

/**
 * Run the select-all target under the last click. Returns false when there is none (the caller still
 * suppresses the page-wide select-all).
 */
export function selectAllAtPointer(): boolean {
  for (let n = lastPointer; n; n = n.parentElement) {
    const get = n instanceof HTMLElement ? targets.get(n) : undefined;
    if (!get) continue;
    if (!n.isConnected) return false;
    get()?.();
    return true;
  }
  return false;
}

/**
 * Callback ref that makes the element a select-all target. `action` may change every render; undefined
 * still claims the area (Select All does nothing there). `ref` also receives the element.
 */
export function useSelectAllTarget<E extends HTMLElement>(action: Action, ref?: MutableRefObject<E | null>) {
  const latest = useRef(action);
  latest.current = action;
  const el = useRef<E | null>(null);
  return useCallback(
    (node: E | null) => {
      if (el.current) targets.delete(el.current);
      el.current = node;
      if (ref) ref.current = node;
      if (node) targets.set(node, () => latest.current);
    },
    [ref],
  );
}

/**
 * Select-all for a virtualized code pane. `text` returns the pane's full text (as copied).
 * Returns whether the pane is selected (draw it with the `dv-allsel` class) and the pane's callback ref.
 */
export function useCodeSelectAll<E extends HTMLElement>(text: () => string, ref?: MutableRefObject<E | null>) {
  const [selected, setSelected] = useState(false);
  const latest = useRef(text);
  latest.current = text;
  const self = useRef<{ text: () => string; clear: () => void } | null>(null);
  if (!self.current) self.current = { text: () => latest.current(), clear: () => setSelected(false) };

  const select = useCallback(() => {
    const me = self.current!;
    const ta = copyBuffer();
    if (holder && holder !== me) holder.clear();
    holder = me;
    ta.value = me.text();
    ta.focus({ preventScroll: true });
    ta.select();
    setSelected(true);
  }, []);

  // the pane left the DOM (layout switch) or the view unmounted (file switch): drop the selection with it
  const drop = useCallback(() => {
    if (holder === self.current) {
      holder = null;
      if (buffer) buffer.value = "";
      buffer?.blur();
    }
    setSelected(false);
  }, []);
  useEffect(() => drop, [drop]);

  const target = useSelectAllTarget(select, ref);
  const paneRef = useCallback(
    (node: E | null) => {
      target(node);
      if (!node) drop();
    },
    [target, drop],
  );
  return [selected, paneRef] as const;
}
