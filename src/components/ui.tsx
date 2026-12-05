// Shared UI primitives: toasts, context menus, prompt/confirm dialogs.
// Imperative API (toast.*, showMenu, promptDialog, confirmDialog, chooseDialog) so any
// component or operation can use them without prop drilling.
import { create } from "zustand";
import { Fragment, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { ChevronRight, X } from "lucide-react";
import { isImeKey } from "../lib/keys";
import { useT } from "../i18n";
import { m } from "../i18n/locales/chrome";

// ---------------------------------------------------------------- toasts
export interface Toast { id: number; kind: "ok" | "error" | "info"; text: string; sticky?: boolean }
interface ToastStore { toasts: Toast[]; push: (t: Omit<Toast, "id">) => number; dismiss: (id: number) => void }
let toastId = 0;
const useToasts = create<ToastStore>((set, get) => ({
  toasts: [],
  push: (t) => {
    const id = ++toastId;
    // Sticky toasts (e.g. "git is missing") are never pushed out by newer ones.
    const list = get().toasts;
    const sticky = list.filter((x) => x.sticky);
    const rest = list.filter((x) => !x.sticky).slice(-4);
    set({ toasts: [...sticky, ...rest, { ...t, id }].sort((a, b) => a.id - b.id) });
    if (!t.sticky) window.setTimeout(() => get().dismiss(id), t.kind === "error" ? 9000 : 3500);
    return id;
  },
  dismiss: (id) => set({ toasts: get().toasts.filter((x) => x.id !== id) }),
}));
interface ToastOpts { sticky?: boolean }
export const toast = {
  ok: (text: string, o: ToastOpts = {}) => useToasts.getState().push({ kind: "ok", text, ...o }),
  info: (text: string, o: ToastOpts = {}) => useToasts.getState().push({ kind: "info", text, ...o }),
  error: (text: string, o: ToastOpts = {}) => useToasts.getState().push({ kind: "error", text, ...o }),
  dismiss: (id: number) => useToasts.getState().dismiss(id),
};

function Toasts() {
  const toasts = useToasts((s) => s.toasts);
  const dismiss = useToasts((s) => s.dismiss);
  const tr = useT(m);
  // Screen readers announce new toasts without moving focus.
  return (
    <div className="toasts" aria-live="polite" aria-relevant="additions" aria-label={tr("uiNotifications")}>
      {toasts.map((t) => (
        <div key={t.id} className={`toast toast-${t.kind}`} title={tr("uiClickToDismiss")} onClick={() => dismiss(t.id)}>
          <pre>{t.text}</pre>
          <X size={16} aria-hidden />
        </div>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------- context menu
export type MenuItem =
  | "sep"
  | {
      label: string;
      icon?: ReactNode;
      onClick?: () => void;
      danger?: boolean;
      disabled?: boolean;
      hint?: string;
      submenu?: MenuItem[];
    };
interface MenuState {
  x: number;
  y: number;
  items: MenuItem[];
  /** Element that had focus when the menu was asked for; focus returns to it when the menu closes. */
  from: HTMLElement | null;
}
const useMenu = create<{ menu: MenuState | null; set: (m: MenuState | null) => void }>((set) => ({
  menu: null,
  set: (menu) => set({ menu }),
}));

/** Open a context menu at the mouse position. */
export function showMenu(e: { clientX: number; clientY: number; preventDefault?: () => void; stopPropagation?: () => void }, items: MenuItem[]) {
  e.preventDefault?.();
  e.stopPropagation?.();
  // Recorded here, before the menu mounts: the menu focuses itself in an effect that runs before any
  // effect of its parent, so by then the trigger (a button opened with Enter) no longer has focus.
  const now = document.activeElement;
  const from = now instanceof HTMLElement && now !== document.body && !now.closest(".menu") ? now : (useMenu.getState().menu?.from ?? null);
  useMenu.getState().set({ x: e.clientX, y: e.clientY, items, from });
}
export const closeMenu = () => useMenu.getState().set(null);

const enabledItems = (menu: HTMLElement) =>
  [...menu.querySelectorAll<HTMLElement>(":scope > .menu-item")].filter((el) => el.getAttribute("aria-disabled") !== "true");

/**
 * One menu level. Keyboard: ↑/↓ move, Enter/Space activate, → opens a submenu, ← (in a submenu) goes back,
 * Esc closes everything. Hover and keyboard share the same focus, so the highlight never splits in two.
 */
function MenuList({ items, x, y, anchorLeft, autoFocusFirst, onBack }: { items: MenuItem[]; x: number; y: number; anchorLeft?: number; autoFocusFirst?: boolean; onBack?: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ x, y });
  const [open, setOpen] = useState<number | null>(null);
  /** open the submenu with its first item focused (keyboard) */
  const [subFocus, setSubFocus] = useState(false);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const left = anchorLeft !== undefined && x + r.width > window.innerWidth - 4 ? anchorLeft - r.width : x;
    setPos({
      x: Math.max(4, Math.min(left, window.innerWidth - r.width - 4)),
      y: Math.max(4, Math.min(y, window.innerHeight - r.height - 4)),
    });
  }, [x, y, anchorLeft]);
  // The root menu takes focus (keys reach it, not the graph behind); a submenu only when opened by keyboard
  // (a hover-opened one must not steal focus from the hovered parent item).
  const isRoot = !onBack;
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (autoFocusFirst) enabledItems(el)[0]?.focus({ preventScroll: true });
    else if (isRoot) el.focus({ preventScroll: true });
  }, [autoFocusFirst, isRoot]);

  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const menu = ref.current;
    if (!menu) return;
    const k = e.key;
    if (!["ArrowDown", "ArrowUp", "ArrowRight", "ArrowLeft", "Enter", " ", "Escape", "Home", "End", "Tab"].includes(k)) return;
    e.preventDefault();
    e.stopPropagation(); // nested submenus live inside their parent item: handle each key once
    if (k === "Escape" || k === "Tab") return closeMenu();
    const list = enabledItems(menu);
    const cur = list.indexOf(document.activeElement as HTMLElement);
    if (k === "ArrowDown" || k === "ArrowUp" || k === "Home" || k === "End") {
      if (list.length === 0) return;
      const next =
        k === "Home" ? 0 : k === "End" ? list.length - 1 : cur < 0 ? (k === "ArrowDown" ? 0 : list.length - 1) : (cur + (k === "ArrowDown" ? 1 : -1) + list.length) % list.length;
      list[next].focus({ preventScroll: true });
      setOpen(null);
      return;
    }
    if (k === "ArrowLeft") {
      onBack?.();
      return;
    }
    const idx = Number((document.activeElement as HTMLElement | null)?.dataset.idx ?? NaN);
    const it = Number.isInteger(idx) ? items[idx] : undefined;
    if (!it || it === "sep" || it.disabled) return;
    if (it.submenu) {
      setSubFocus(true);
      setOpen(idx);
    } else if (k !== "ArrowRight") {
      closeMenu();
      it.onClick?.();
    }
  };

  return (
    <div
      className="menu"
      ref={ref}
      role="menu"
      tabIndex={-1}
      style={{ left: pos.x, top: pos.y, outline: "none" }}
      onMouseDown={(e) => e.stopPropagation()}
      onKeyDown={onKeyDown}
    >
      {items.map((it, i) =>
        it === "sep" ? (
          <div key={i} className="menu-sep" role="separator" />
        ) : (
          <div
            key={i}
            data-idx={i}
            role="menuitem"
            tabIndex={-1}
            aria-disabled={it.disabled ? true : undefined}
            aria-haspopup={it.submenu ? "menu" : undefined}
            aria-expanded={it.submenu ? open === i : undefined}
            className={`menu-item${it.disabled ? " disabled" : ""}${it.danger ? " danger" : ""}`}
            onMouseEnter={(e) => {
              if (!it.disabled) e.currentTarget.focus({ preventScroll: true });
              setSubFocus(false);
              setOpen(it.submenu && !it.disabled ? i : null);
            }}
            onClick={(e) => {
              if (it.disabled || it.submenu) return;
              e.stopPropagation();
              closeMenu();
              it.onClick?.();
            }}
          >
            <span className="menu-icon">{it.icon}</span>
            <span className="menu-label">{it.label}</span>
            {it.hint && <span className="menu-hint">{it.hint}</span>}
            {it.submenu && <ChevronRight size={16} />}
            {it.submenu && open === i && (
              <SubMenu
                items={it.submenu}
                focusFirst={subFocus}
                onBack={() => {
                  setOpen(null);
                  ref.current?.querySelector<HTMLElement>(`:scope > [data-idx="${i}"]`)?.focus({ preventScroll: true });
                }}
              />
            )}
          </div>
        ),
      )}
    </div>
  );
}

function SubMenu({ items, focusFirst, onBack }: { items: MenuItem[]; focusFirst: boolean; onBack: () => void }) {
  const anchor = useRef<HTMLSpanElement>(null);
  const [pt, setPt] = useState<{ x: number; y: number; left: number } | null>(null);
  useLayoutEffect(() => {
    const parent = anchor.current?.parentElement;
    if (!parent) return;
    const r = parent.getBoundingClientRect();
    setPt({ x: r.right - 2, y: r.top - 4, left: r.left + 2 });
  }, []);
  return (
    <span ref={anchor}>
      {pt && createPortal(
        <MenuList items={items} x={pt.x} y={pt.y} anchorLeft={pt.left} autoFocusFirst={focusFirst} onBack={onBack} />,
        document.body,
      )}
    </span>
  );
}

function ContextMenu() {
  const menu = useMenu((s) => s.menu);
  const set = useMenu((s) => s.set);
  // Give focus back after the menu closes (graph / file list keyboard navigation continues) unless something
  // else took it meanwhile. A dialog opened by the item mounts after this cleanup, so it records the
  // restored element as the one to return focus to.
  const restore = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (menu) restore.current = menu.from;
  }, [menu]);
  const isOpen = !!menu;
  useEffect(() => {
    if (!isOpen) return;
    return () => {
      const el = restore.current;
      restore.current = null;
      const now = document.activeElement;
      const lost = !now || now === document.body || !now.isConnected || !!(now as HTMLElement).closest?.(".menu");
      if (el?.isConnected && lost) el.focus({ preventScroll: true });
    };
  }, [isOpen]);
  useEffect(() => {
    if (!menu) return;
    const close = () => set(null);
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && close();
    window.addEventListener("mousedown", close);
    window.addEventListener("blur", close);
    window.addEventListener("keydown", onKey);
    window.addEventListener("resize", close);
    return () => {
      window.removeEventListener("mousedown", close);
      window.removeEventListener("blur", close);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", close);
    };
  }, [menu, set]);
  if (!menu) return null;
  // key: a new menu (another right-click) starts fresh (position, open submenu, focus)
  return <MenuList key={`${menu.x},${menu.y},${menu.items.length}`} items={menu.items} x={menu.x} y={menu.y} />;
}

// ---------------------------------------------------------------- dialogs
interface Field {
  key: string; label: string; initial?: string; placeholder?: string; multiline?: boolean;
  /** Key of another field: while this one holds the same value, typing there updates it too (Push URL follows Pull URL). */
  follows?: string;
  /** A note under the field for the current values; `action` puts its `value` into the field. */
  hint?: (values: Record<string, string>) => { text: string; action?: { label: string; value: string } } | null;
  /** A button beside the field (a native folder picker): its result, if any, goes into the field. */
  browse?: { label: string; pick: (current: string) => Promise<string | null> };
}
interface CheckField { key: string; label: string; initial?: boolean }
interface DialogSpec {
  title: string;
  message?: string;
  fields?: Field[];
  checks?: CheckField[];
  choices?: { value: string; label: string; description?: string }[];
  /** the choice selected (and focused) at first; defaults to the first one */
  initialChoice?: string;
  okText?: string;
  cancelText?: string;
  danger?: boolean;
  validate?: (values: Record<string, string>) => string | null;
}
export interface DialogResult { values: Record<string, string>; checks: Record<string, boolean>; choice?: string }
interface DialogState extends DialogSpec { resolve: (r: DialogResult | null) => void }
const useDialog = create<{ dialog: DialogState | null; set: (d: DialogState | null) => void }>((set) => ({
  dialog: null,
  set: (dialog) => set({ dialog }),
}));

/**
 * Dialogs waiting for the one on screen (FIFO). Opening a dialog while another is shown never cancels
 * the open one (that silently aborted e.g. a push waiting for its confirmation): it waits its turn.
 */
const dialogQueue: DialogState[] = [];

/** The choice a dialog starts on: `initialChoice` when it is one of the choices, else the first. */
function initialChoiceOf(d: DialogSpec): string | undefined {
  const cs = d.choices ?? [];
  return cs.some((c) => c.value === d.initialChoice) ? d.initialChoice : cs[0]?.value;
}

export function openDialog(spec: DialogSpec): Promise<DialogResult | null> {
  return new Promise((resolve) => {
    const d: DialogState = { ...spec, resolve };
    if (useDialog.getState().dialog) dialogQueue.push(d);
    else useDialog.getState().set(d);
  });
}

/** Close dialog `d` with result `r` and show the next queued one. */
function finishDialog(d: DialogState, r: DialogResult | null) {
  if (useDialog.getState().dialog !== d) return;
  useDialog.getState().set(dialogQueue.shift() ?? null);
  d.resolve(r);
}

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * Keep Tab / Shift+Tab inside a modal box (focus trap). Call from a keydown handler; returns true when
 * it handled the key.
 */
export function trapTab(e: KeyboardEvent | React.KeyboardEvent, box: HTMLElement | null): boolean {
  if (e.key !== "Tab" || !box) return false;
  const items = [...box.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => el.offsetParent !== null || el === document.activeElement);
  e.preventDefault();
  if (items.length === 0) {
    box.focus({ preventScroll: true });
    return true;
  }
  const i = items.indexOf(document.activeElement as HTMLElement);
  const next = i < 0 ? (e.shiftKey ? items.length - 1 : 0) : (i + (e.shiftKey ? -1 : 1) + items.length) % items.length;
  items[next].focus({ preventScroll: true });
  return true;
}

/** Single text input. Resolves to the trimmed value, or null if cancelled. */
export async function promptDialog(opts: {
  title: string; label?: string; initial?: string; placeholder?: string; okText?: string; message?: string;
  validate?: (v: string) => string | null;
}): Promise<string | null> {
  const r = await openDialog({
    title: opts.title,
    message: opts.message,
    okText: opts.okText,
    fields: [{ key: "v", label: opts.label ?? "", initial: opts.initial, placeholder: opts.placeholder }],
    validate: (vals) => {
      if (!vals.v.trim()) return m.t("uiRequired");
      return opts.validate ? opts.validate(vals.v.trim()) : null;
    },
  });
  return r ? r.values.v.trim() : null;
}

export async function confirmDialog(opts: { title: string; message?: string; okText?: string; danger?: boolean }): Promise<boolean> {
  const r = await openDialog({ ...opts });
  return r !== null;
}

/** Pick one of several options. Resolves to the chosen value or null. */
export async function chooseDialog(opts: {
  title: string; message?: string; choices: { value: string; label: string; description?: string }[]; initialChoice?: string; okText?: string;
}): Promise<string | null> {
  const r = await openDialog({ ...opts });
  return r?.choice ?? null;
}

/**
 * True while any modal is open (prompt/confirm dialogs, settings, shortcut help, clone…).
 * Global shortcuts and graph keyboard navigation must stay inert meanwhile.
 */
export function isModalOpen(): boolean {
  return !!useDialog.getState().dialog || !!document.querySelector(".dialog-backdrop");
}

const isTextField = (t: EventTarget | null) =>
  t instanceof HTMLTextAreaElement || (t instanceof HTMLInputElement && !["checkbox", "radio", "button", "submit"].includes(t.type));

function Dialog() {
  const dialog = useDialog((s) => s.dialog);
  const t = useT(m);
  const [values, setValues] = useState<Record<string, string>>({});
  const [checks, setChecks] = useState<Record<string, boolean>>({});
  const [choice, setChoice] = useState<string | undefined>();
  const [error, setError] = useState<string | null>(null);
  const firstInput = useRef<HTMLInputElement | HTMLTextAreaElement | null>(null);
  const firstChoice = useRef<HTMLInputElement | null>(null);
  const okBtn = useRef<HTMLButtonElement | null>(null);
  const boxRef = useRef<HTMLDivElement | null>(null);

  const restoreFocus = useRef<HTMLElement | null>(null);

  // Reset the form while rendering a new dialog (a queued one replaces the closed one directly: resetting
  // in an effect would show the previous dialog's values for a frame).
  const [shownFor, setShownFor] = useState<DialogState | null>(null);
  if (dialog !== shownFor) {
    setShownFor(dialog);
    if (dialog) {
      setValues(Object.fromEntries((dialog.fields ?? []).map((f) => [f.key, f.initial ?? ""])));
      setChecks(Object.fromEntries((dialog.checks ?? []).map((c) => [c.key, !!c.initial])));
      setChoice(initialChoiceOf(dialog));
      setError(null);
    }
  }

  useEffect(() => {
    if (!dialog) {
      // Give focus back to where it was (graph, file list…) so keyboard navigation continues.
      const el = restoreFocus.current;
      restoreFocus.current = null;
      if (el?.isConnected && !isModalOpen()) el.focus({ preventScroll: true });
      return;
    }
    const prev = document.activeElement;
    if (!restoreFocus.current && prev instanceof HTMLElement && prev !== document.body && !boxRef.current?.contains(prev)) restoreFocus.current = prev;
    // Move focus into the dialog so the keyboard never acts on what is behind it:
    // first text field, else the first choice, else the OK button.
    const id = window.setTimeout(() => {
      if (firstInput.current) {
        firstInput.current.focus();
        if (firstInput.current instanceof HTMLInputElement) firstInput.current.select();
      } else if (firstChoice.current) firstChoice.current.focus();
      else okBtn.current?.focus();
    }, 0);
    return () => window.clearTimeout(id);
  }, [dialog]);

  const close = (r: DialogResult | null) => {
    if (dialog) finishDialog(dialog, r);
  };
  /** Set field `key`, carrying the change into the fields that follow it while they still match. */
  const setField = (key: string, value: string) =>
    setValues((prev) => {
      const next = { ...prev, [key]: value };
      for (const f of dialog?.fields ?? []) {
        if (f.follows === key && (prev[f.key] ?? "") === (prev[key] ?? "")) next[f.key] = value;
      }
      return next;
    });
  const submit = () => {
    if (!dialog) return;
    const err = dialog.validate?.(values) ?? null;
    if (err) return setError(err);
    close({ values, checks, choice });
  };
  const moveChoice = (dir: 1 | -1) => {
    const list = dialog?.choices ?? [];
    if (list.length === 0) return;
    const i = Math.max(0, list.findIndex((c) => c.value === choice));
    const next = list[(i + dir + list.length) % list.length];
    setChoice(next.value);
    boxRef.current?.querySelectorAll<HTMLInputElement>(".dialog-choice input")[list.indexOf(next)]?.focus();
  };
  // Latest handlers for the window-level listener (registered once per dialog).
  const handlers = useRef({ close, submit, moveChoice });
  handlers.current = { close, submit, moveChoice };

  // Window-level, capture phase: the dialog owns Enter / Esc / arrows wherever focus is, and they
  // never reach global shortcuts or the graph behind the backdrop.
  useEffect(() => {
    if (!dialog) return;
    const onKey = (e: KeyboardEvent) => {
      const k = e.key;
      if (k === "Tab") {
        e.stopPropagation();
        trapTab(e, boxRef.current);
        return;
      }
      if (k !== "Enter" && k !== "Escape" && !k.startsWith("Arrow")) return;
      e.stopPropagation();
      if (isImeKey(e)) return; // IME: Enter/Esc/arrows belong to the composition
      const t = e.target;
      if (k === "Escape") {
        e.preventDefault();
        handlers.current.close(null);
      } else if (k === "Enter") {
        if (t instanceof HTMLTextAreaElement && !e.metaKey && !e.ctrlKey) return; // newline
        if (t instanceof HTMLButtonElement && boxRef.current?.contains(t)) return; // native button activation
        e.preventDefault();
        handlers.current.submit();
      } else if ((k === "ArrowDown" || k === "ArrowUp") && !isTextField(t)) {
        e.preventDefault();
        handlers.current.moveChoice(k === "ArrowDown" ? 1 : -1);
      }
      // other arrows: default action only (caret movement in text fields)
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [dialog]);

  if (!dialog) return null;
  // once per render: with thousands of choices (tags) a lookup per row adds up
  const initialChoice = initialChoiceOf(dialog);
  return (
    <div className="dialog-backdrop" onMouseDown={() => close(null)}>
      <div className="dialog" ref={boxRef} role={dialog.danger ? "alertdialog" : "dialog"} aria-modal="true" aria-label={dialog.title} tabIndex={-1} style={{ outline: "none" }} onMouseDown={(e) => e.stopPropagation()}>
        <div className="dialog-title">{dialog.title}</div>
        {dialog.message && <div className="dialog-message">{dialog.message}</div>}
        {(dialog.fields ?? []).map((f, i) => {
          const hint = f.hint?.(values);
          return (
          <Fragment key={f.key}>
          <label className="dialog-field">
            {f.label && <span>{f.label}</span>}
            {f.multiline ? (
              <textarea
                ref={i === 0 ? (el) => { firstInput.current = el; } : undefined}
                value={values[f.key] ?? ""}
                placeholder={f.placeholder}
                rows={4}
                onChange={(e) => setField(f.key, e.target.value)}
              />
            ) : f.browse ? (
              <div className="dialog-browse">
                <input
                  ref={i === 0 ? (el) => { firstInput.current = el; } : undefined}
                  value={values[f.key] ?? ""}
                  placeholder={f.placeholder}
                  spellCheck={false}
                  onChange={(e) => setField(f.key, e.target.value)}
                />
                <button
                  type="button"
                  className="btn"
                  onClick={(e) => {
                    // a click inside the <label> must not also focus the input
                    e.preventDefault();
                    const browse = f.browse!;
                    void browse.pick(values[f.key] ?? "").then((p) => {
                      if (p) setField(f.key, p);
                    });
                  }}
                >
                  {f.browse.label}
                </button>
              </div>
            ) : (
              <input
                ref={i === 0 ? (el) => { firstInput.current = el; } : undefined}
                value={values[f.key] ?? ""}
                placeholder={f.placeholder}
                spellCheck={false}
                onChange={(e) => setField(f.key, e.target.value)}
              />
            )}
          </label>
          {hint && (
            // outside the <label>: a click on the button must not go to the input
            <div className="dialog-hint">
              <span>{hint.text}</span>
              {hint.action && (
                <button type="button" className="dialog-hint-action" onClick={() => setField(f.key, hint.action!.value)}>
                  {hint.action.label}
                </button>
              )}
            </div>
          )}
          </Fragment>
          );
        })}
        {(dialog.checks ?? []).map((c) => (
          <label key={c.key} className="dialog-check">
            <input type="checkbox" checked={!!checks[c.key]} onChange={(e) => setChecks({ ...checks, [c.key]: e.target.checked })} />
            {c.label}
          </label>
        ))}
        {dialog.choices && (
          <div className="dialog-choices">
            {dialog.choices.map((c) => (
              <label key={c.value} className={`dialog-choice${choice === c.value ? " active" : ""}`}>
                <input
                  ref={c.value === initialChoice ? (el) => { firstChoice.current = el; } : undefined}
                  type="radio"
                  name="dialog-choice"
                  checked={choice === c.value}
                  onChange={() => setChoice(c.value)}
                />
                <div>
                  <div>{c.label}</div>
                  {c.description && <div className="muted small">{c.description}</div>}
                </div>
              </label>
            ))}
          </div>
        )}
        {error && <div className="dialog-error">{error}</div>}
        <div className="dialog-buttons">
          <button className="btn" onClick={() => close(null)}>{dialog.cancelText ?? t("uiCancel")}</button>
          <button ref={okBtn} className={`btn ${dialog.danger ? "btn-danger" : "btn-primary"}`} onClick={submit}>
            {dialog.okText ?? t("uiOk")}
          </button>
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- splitter
/** Drag handle. `onDrag` receives the pixel delta since drag start. */
export function Splitter({
  dir,
  onDrag,
  onEnd,
  onReset,
  title,
}: {
  dir: "x" | "y";
  onDrag: (delta: number) => void;
  onEnd?: () => void;
  /** double-click: back to the default size */
  onReset?: () => void;
  title?: string;
}) {
  return (
    <div
      className={`splitter splitter-${dir}`}
      title={title}
      onDoubleClick={onReset}
      onMouseDown={(e) => {
        e.preventDefault();
        const start = dir === "x" ? e.clientX : e.clientY;
        const move = (ev: MouseEvent) => onDrag((dir === "x" ? ev.clientX : ev.clientY) - start);
        const up = () => {
          window.removeEventListener("mousemove", move);
          window.removeEventListener("mouseup", up);
          document.body.classList.remove("dragging-x", "dragging-y");
          onEnd?.();
        };
        document.body.classList.add(dir === "x" ? "dragging-x" : "dragging-y");
        window.addEventListener("mousemove", move);
        window.addEventListener("mouseup", up);
      }}
    />
  );
}

/** Mount once at the app root. */
export function UiLayer() {
  return (
    <>
      <ContextMenu />
      <Dialog />
      <Toasts />
    </>
  );
}
