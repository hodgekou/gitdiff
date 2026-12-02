// Integrated terminal: xterm.js front end on top of a portable-pty session in the Rust backend.
// One instance per open repo; App keeps it mounted (hidden) so the shell survives tab switches.
import "../styles/terminal.css";
import { useCallback, useEffect, useRef, useState } from "react";
import { Terminal, type ITheme } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { X } from "lucide-react";
import { pty, errMsg, type PtyEvent } from "../api/git";
import { useRepos } from "../store/repo";
import { useSettings } from "../store/settings";
import { loadSystemInfo } from "../store/system";
import { isImeKey } from "../lib/keys";
import { detachable } from "../lib/detachable";
import { TERMINAL_SELECT_ALL_EVENT, isMac } from "./shortcuts";
import { useT } from "../i18n";
import { m } from "../i18n/locales/chrome";

/** Lines of scrollback per terminal (xterm keeps ~cols × 12 bytes per line in its buffer). */
const SCROLLBACK = 2000;
const FONT = '"SF Mono", "JetBrains Mono", Menlo, Consolas, "Cascadia Mono", "Microsoft YaHei Mono", monospace';

let orphansKilled: Promise<void> | null = null;
/**
 * Kill every pty session of the backend, once per page load. After a webview reload the ids of the shells
 * started by the previous page are lost, so they would run forever. Terminals wait for this before spawning.
 */
export function killOrphanTerminals(): Promise<void> {
  if (!orphansKilled) orphansKilled = pty.killAll().catch(() => {});
  return orphansKilled;
}

const LIGHT: ITheme = {
  background: "#ffffff",
  foreground: "#17181c",
  cursor: "#4f46e5",
  cursorAccent: "#ffffff",
  selectionBackground: "#dcdafb",
  black: "#17181c",
  red: "#c22f2f",
  green: "#1f8a46",
  yellow: "#9a6a00",
  blue: "#2563eb",
  magenta: "#a03fb5",
  cyan: "#0f7f8f",
  white: "#9aa0ac",
  brightBlack: "#6b7180",
  brightRed: "#d23b3b",
  brightGreen: "#2e9b55",
  brightYellow: "#b07c00",
  brightBlue: "#3d7cf0",
  brightMagenta: "#b54fca",
  brightCyan: "#1494a6",
  brightWhite: "#c7cbd3",
};

const DARK: ITheme = {
  background: "#0e1014",
  foreground: "#e7e8ec",
  cursor: "#818cf8",
  cursorAccent: "#0e1014",
  selectionBackground: "#2e3263",
  black: "#1a1d24",
  red: "#ef6464",
  green: "#4cc07a",
  yellow: "#e5c07b",
  blue: "#60a5fa",
  magenta: "#c678dd",
  cyan: "#56b6c2",
  white: "#dfe2ea",
  brightBlack: "#6c7385",
  brightRed: "#ff7b7b",
  brightGreen: "#6bd894",
  brightYellow: "#f0d08e",
  brightBlue: "#7aa6ff",
  brightMagenta: "#d891ec",
  brightCyan: "#6fd0dc",
  brightWhite: "#ffffff",
};

/** Effective dark mode from settings.theme + the OS preference. */
function useIsDark(): boolean {
  const theme = useSettings((s) => s.theme);
  const [osDark, setOsDark] = useState(() => window.matchMedia?.("(prefers-color-scheme: dark)").matches ?? false);
  useEffect(() => {
    const mq = window.matchMedia?.("(prefers-color-scheme: dark)");
    if (!mq) return;
    const on = (e: MediaQueryListEvent) => setOsDark(e.matches);
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, []);
  return theme === "dark" || (theme === "system" && osDark);
}

/** Strip control characters so arbitrary paths can't inject escape sequences into the terminal. */
const clean = (s: string) => s.replace(/[\u0000-\u001f\u007f-\u009f]/g, "");

export default function TerminalPanel({ root, visible }: { root: string; visible: boolean }) {
  const toggleTerminal = useRepos((s) => s.toggleTerminal);
  const t = useT(m);
  const dark = useIsDark();
  const hostRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const idRef = useRef<number | null>(null);
  const sizeRef = useRef<{ cols: number; rows: number } | null>(null);
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const darkRef = useRef(dark);
  darkRef.current = dark;

  /** Fit xterm to the host and tell the pty — only when visible and laid out. */
  const fit = useCallback(() => {
    const term = termRef.current;
    const fa = fitRef.current;
    const host = hostRef.current;
    if (!term || !fa || !host || !visibleRef.current) return;
    if (host.clientWidth <= 0 || host.clientHeight <= 0) return;
    const dims = fa.proposeDimensions();
    if (!dims || !Number.isFinite(dims.cols) || !Number.isFinite(dims.rows) || dims.cols < 2 || dims.rows < 1) return;
    if (dims.cols !== term.cols || dims.rows !== term.rows) fa.fit();
    const id = idRef.current;
    const last = sizeRef.current;
    if (id !== null && (!last || last.cols !== term.cols || last.rows !== term.rows)) {
      sizeRef.current = { cols: term.cols, rows: term.rows };
      pty.resize(id, term.cols, term.rows).catch(() => {});
    }
  }, []);

  // Create the terminal + pty once per repo.
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const term = new Terminal({
      fontFamily: FONT,
      fontSize: 14,
      lineHeight: 1.15,
      cursorBlink: true,
      scrollback: SCROLLBACK,
      allowTransparency: false,
      macOptionIsMeta: false,
      rightClickSelectsWord: isMac,
      theme: darkRef.current ? DARK : LIGHT,
    });
    const fa = new FitAddon();
    term.loadAddon(fa);
    term.open(host);
    termRef.current = term;
    fitRef.current = fa;

    term.writeln(`\x1b[1;36mGitDiff ${m.t("termTitle")}\x1b[0m \x1b[2m—\x1b[0m ${m.t("termBanner")}\x1b[33m${clean(root)}\x1b[0m`);

    let disposed = false;
    let exited = false;
    let pending: string[] = [];
    /** cuts the current pty channel loose from this terminal (see below) */
    let detachPty: (() => void) | null = null;

    const paste = () => {
      navigator.clipboard
        ?.readText()
        .then((t) => {
          if (t && !disposed) term.paste(t);
        })
        .catch(() => {});
    };
    const copySelection = () => {
      if (!term.hasSelection()) return false;
      void navigator.clipboard?.writeText(term.getSelection()).catch(() => {});
      term.clearSelection();
      return true;
    };

    const onEvent = (ev: PtyEvent) => {
      if (disposed) return;
      if (ev.type === "data") {
        term.write(ev.data);
        return;
      }
      // exit: the session is gone (the backend reports it separately from the output)
      exited = true;
      const id = idRef.current;
      idRef.current = null;
      if (id !== null) pty.kill(id).catch(() => {});
      const code = ev.code === null || ev.code === undefined ? "" : m.t("termExitCode", { code: ev.code });
      term.write(`\r\n\x1b[2m${m.t("termExited", { code })}\x1b[0m\r\n`);
    };

    const start = async () => {
      await killOrphanTerminals();
      // Windows: tell xterm it talks to ConPTY (reflow / wrapping heuristics depend on the build).
      const sys = await loadSystemInfo();
      if (disposed) return;
      if (sys?.os === "windows" && sys.windowsBuild) term.options.windowsPty = { backend: "conpty", buildNumber: sys.windowsBuild };
      const shell = useSettings.getState().terminalShell.trim() || null;
      sizeRef.current = { cols: term.cols, rows: term.rows };
      // The Channel behind pty.spawn stays registered globally until the backend ends it, and would keep
      // `onEvent` → `term` (and its scrollback) alive after dispose; give it a handler we can cut loose.
      detachPty?.();
      const sink = detachable(onEvent);
      detachPty = sink.detach;
      pty
        .spawn(root, term.cols, term.rows, shell, sink.handler)
        .then((id) => {
          // disposed, or the shell already exited (its exit event can beat this reply)
          if (disposed || exited) {
            pty.kill(id).catch(() => {});
            return;
          }
          idRef.current = id;
          if (pending.length) {
            pty.write(id, pending.join("")).catch(() => {});
            pending = [];
          }
          // The size may have changed while spawning.
          sizeRef.current = null;
          fit();
        })
        .catch((e) => {
          if (disposed) return;
          exited = true;
          term.writeln(`\x1b[31m${m.t("termStartFailed", { error: clean(errMsg(e)) })}\x1b[0m`);
          term.writeln(`\x1b[2m${m.t("termStartFailedHint")}\x1b[0m`);
        });
    };

    const dataSub = term.onData((d) => {
      if (exited) {
        if (d === "\r") {
          exited = false;
          void start();
        }
        return;
      }
      const id = idRef.current;
      if (id === null) pending.push(d);
      else pty.write(id, d).catch(() => {});
    });

    // Clipboard handling. macOS: ⌘C / ⌘V work through the native Edit menu; ⌘K clears.
    // Windows / Linux: Ctrl+C copies when there is a selection (else it is ^C), Ctrl+Shift+C copies,
    // Ctrl+V / Ctrl+Shift+V paste, right click copies the selection or pastes.
    term.attachCustomKeyEventHandler((ev) => {
      if (ev.type !== "keydown" || isImeKey(ev)) return true;
      const key = ev.key.toLowerCase();
      if (ev.ctrlKey && !ev.metaKey && !ev.altKey && ev.code === "Backquote") return false; // terminal toggle
      if (isMac) {
        if (ev.metaKey && key === "c" && term.hasSelection()) {
          void navigator.clipboard?.writeText(term.getSelection()).catch(() => {});
          ev.preventDefault();
          return false;
        }
        // ⌘K clears (⌘⇧K is Push, handled globally — but never while the terminal has focus).
        if (ev.metaKey && !ev.shiftKey && !ev.altKey && !ev.ctrlKey && key === "k") {
          term.clear();
          ev.preventDefault();
          ev.stopPropagation(); // keep it away from the global shortcut handler
          return false;
        }
        return true;
      }
      if (ev.ctrlKey && !ev.altKey && !ev.metaKey) {
        if (key === "c" && (ev.shiftKey || term.hasSelection())) {
          copySelection();
          ev.preventDefault();
          return false;
        }
        if (key === "v") {
          // Read the clipboard ourselves (and suppress the native paste, or it would arrive twice).
          ev.preventDefault();
          paste();
          return false;
        }
      }
      return true;
    });

    // Windows / Linux right click: copy the selection if there is one, else paste (like Windows Terminal).
    const onContextMenu = (e: MouseEvent) => {
      if (isMac) return;
      e.preventDefault();
      if (!copySelection()) paste();
    };
    host.addEventListener("contextmenu", onContextMenu);
    // macOS ⌘A / Edit ▸ Select All while the terminal has focus (routed by shortcuts.ts)
    const onSelectAll = () => term.selectAll();
    host.addEventListener(TERMINAL_SELECT_ALL_EVENT, onSelectAll);

    let raf = 0;
    const ro = new ResizeObserver(() => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(fit);
    });
    ro.observe(host);

    fit();
    void start();

    return () => {
      disposed = true;
      detachPty?.();
      detachPty = null;
      host.removeEventListener("contextmenu", onContextMenu);
      host.removeEventListener(TERMINAL_SELECT_ALL_EVENT, onSelectAll);
      cancelAnimationFrame(raf);
      ro.disconnect();
      dataSub.dispose();
      const id = idRef.current;
      idRef.current = null;
      if (id !== null) pty.kill(id).catch(() => {});
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
      sizeRef.current = null;
    };
  }, [root, fit]);

  // Refit + focus when shown.
  useEffect(() => {
    if (!visible) return;
    const raf = requestAnimationFrame(() => {
      fit();
      termRef.current?.focus();
    });
    return () => cancelAnimationFrame(raf);
  }, [visible, fit]);

  // Follow the app theme.
  useEffect(() => {
    if (termRef.current) termRef.current.options.theme = dark ? DARK : LIGHT;
  }, [dark]);

  return (
    <div className="term-panel">
      <div className="term-head">
        <span className="term-head-icon">›_</span>
        <span className="term-head-title">{t("termTitle")}</span>
        <span className="term-head-path" title={root}>
          {root}
        </span>
        <button className="icon-btn" title={t("termClose")} onClick={() => toggleTerminal(root, false)}>
          <X size={16} />
        </button>
      </div>
      <div className="term-body" style={{ background: (dark ? DARK : LIGHT).background }}>
        <div className="term-host" ref={hostRef} />
      </div>
    </div>
  );
}
