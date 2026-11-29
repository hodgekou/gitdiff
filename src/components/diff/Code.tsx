// One line of code: syntax tokens (optional), word-diff range (optional), visible whitespace (optional).
// Rendered as React spans only (never innerHTML).
import { memo, useSyncExternalStore, useEffect, useMemo, useState, type CSSProperties, type ReactNode } from "react";
import { BIDI_CONTROL_RE, bidiName, type Range } from "../../lib/diff";
import { m } from "../../i18n/locales/diff";
import { highlightLines, isDarkTheme, peekHighlight, subscribeTheme, type LineTokens, type Tok } from "../../lib/highlight";

/** Lines longer than this are cut for display (minified files would otherwise create huge spans). */
export const MAX_DISPLAY_CHARS = 10000;

function tokStyle(t: Tok): CSSProperties | undefined {
  if (!t.c && !t.s) return undefined;
  const st: CSSProperties = {};
  if (t.c) st.color = t.c;
  if (t.s) {
    if (t.s & 1) st.fontStyle = "italic";
    if (t.s & 2) st.fontWeight = 600;
    if (t.s & 4) st.textDecoration = "underline";
  }
  return st;
}

const BIDI_SPLIT_RE = /([\u202A-\u202E\u2066-\u2069])/;

/** Plain text, with visible whitespace when `ws`. */
function wsParts(text: string, ws: boolean, parts: ReactNode[]) {
  if (!ws || !/[ \t]/.test(text)) {
    if (text) parts.push(text);
    return;
  }
  const re = /( +)|(\t)|([^ \t]+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    if (m[1]) parts.push(<span key={parts.length} className="dv-ws">{"·".repeat(m[1].length)}</span>);
    else if (m[2]) parts.push(<span key={parts.length} className="dv-tab">{"\t"}</span>);
    else parts.push(m[3]);
  }
}

function pushPiece(out: ReactNode[], text: string, style: CSSProperties | undefined, word: string | undefined, ws: boolean) {
  const key = out.length;
  const bidi = BIDI_CONTROL_RE.test(text);
  if (!bidi && (!ws || !/[ \t]/.test(text))) {
    out.push(
      <span key={key} style={style} className={word}>
        {text}
      </span>,
    );
    return;
  }
  const parts: ReactNode[] = [];
  if (bidi) {
    // bidi controls are replaced by inert, visible placeholders so they can neither reorder the line nor hide
    for (const piece of text.split(BIDI_SPLIT_RE)) {
      if (piece.length === 1 && BIDI_CONTROL_RE.test(piece))
        parts.push(
          <span key={parts.length} className="dv-bidi" title={m.t("bidiTip", { name: bidiName(piece) })}>
            {bidiName(piece)}
          </span>,
        );
      else wsParts(piece, ws, parts);
    }
  } else {
    wsParts(text, ws, parts);
  }
  out.push(
    <span key={key} style={style} className={word}>
      {parts}
    </span>,
  );
}

export const Code = memo(function Code({
  text,
  tokens,
  range,
  wordClass,
  ws,
}: {
  text: string;
  tokens?: LineTokens | null;
  range?: Range | null;
  wordClass?: string;
  ws: boolean;
}) {
  if (!text) return null;
  const cut = text.length > MAX_DISPLAY_CHARS;
  const shown = cut ? text.slice(0, MAX_DISPLAY_CHARS) : text;
  let segs: Tok[] = [{ t: shown }];
  if (tokens && tokens.length && !cut) {
    let len = 0;
    for (const t of tokens) len += t.t.length;
    if (len === text.length) segs = tokens;
  }
  const out: ReactNode[] = [];
  let pos = 0;
  for (const tok of segs) {
    const style = tokStyle(tok);
    const n = tok.t.length;
    let s = 0;
    while (s < n) {
      const abs = pos + s;
      let end = n;
      let inWord = false;
      if (range && range.end > range.start) {
        if (abs < range.start) end = Math.min(n, range.start - pos);
        else if (abs < range.end) {
          inWord = true;
          end = Math.min(n, range.end - pos);
        }
      }
      pushPiece(out, tok.t.slice(s, end), style, inWord ? wordClass : undefined, ws);
      s = end;
    }
    pos += n;
  }
  if (cut) out.push(<span key="cut" className="dv-cut">{" …"}</span>);
  return <>{out}</>;
});

// ---------------------------------------------------------------- hooks

export function useDarkTheme(): boolean {
  return useSyncExternalStore(subscribeTheme, isDarkTheme, () => false);
}

/** Highlighted tokens for `lines` (null until ready / when not highlightable). Plain text renders first. */
export function useHighlighted(lines: string[] | null, path: string): LineTokens[] | null {
  const dark = useDarkTheme();
  const peek = useMemo(() => (lines ? peekHighlight(lines, path, dark) : null), [lines, path, dark]);
  const [res, setRes] = useState<{ lines: string[]; path: string; dark: boolean; tokens: LineTokens[] | null } | null>(null);
  useEffect(() => {
    if (!lines || peek) return;
    let alive = true;
    highlightLines(lines, path, dark).then((tokens) => {
      if (alive) setRes({ lines, path, dark, tokens });
    });
    return () => {
      alive = false;
    };
  }, [lines, path, dark, peek]);
  if (peek) return peek;
  return res && res.lines === lines && res.path === path && res.dark === dark ? res.tokens : null;
}

// ---------------------------------------------------------------- metrics

let lineHCache = 0;
/** Row height in px from the --line-h CSS variable. */
export function lineHeight(): number {
  if (lineHCache) return lineHCache;
  const v = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--line-h"));
  lineHCache = v > 8 ? v : 20;
  return lineHCache;
}

let charWCache = 0;
/** Width in px of one monospace column in the code font (measured once). */
export function charWidth(): number {
  if (charWCache) return charWCache;
  const el = document.createElement("span");
  el.className = "dv-measure";
  el.textContent = "0".repeat(100);
  document.body.appendChild(el);
  const w = el.offsetWidth / 100;
  el.remove();
  charWCache = w > 2 ? w : 7.2;
  return charWCache;
}
