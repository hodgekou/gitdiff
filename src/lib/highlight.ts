// Syntax highlighting with shiki, using the JavaScript regex engine (no wasm: the CSP forbids
// wasm-unsafe-eval). Languages and themes are loaded lazily; results are cached.
import { createHighlighterCore, type GrammarState, type HighlighterCore, type ThemedToken } from "shiki/core";
import { createJavaScriptRegexEngine } from "shiki/engine/javascript";
import { bundledLanguages, bundledLanguagesInfo } from "shiki/langs";
import { bundledThemes } from "shiki/themes";

/** One token: text + optional color + fontStyle bit flags (1 italic, 2 bold, 4 underline). */
export interface Tok {
  t: string;
  c?: string;
  s?: number;
}
export type LineTokens = Tok[];

/** Inputs bigger than this are not highlighted (plain text). */
export const MAX_HIGHLIGHT_CHARS = 400 * 1024;

const LIGHT = "github-light";
const DARK = "github-dark";

// ---------------------------------------------------------------- theme
export function isDarkTheme(): boolean {
  if (typeof document === "undefined") return false;
  const t = document.documentElement.getAttribute("data-theme");
  if (t === "dark") return true;
  if (t === "light") return false;
  return typeof window !== "undefined" && !!window.matchMedia?.("(prefers-color-scheme: dark)").matches;
}

/** Call `cb` whenever the effective light/dark theme may have changed. */
export function subscribeTheme(cb: () => void): () => void {
  const mo = new MutationObserver(cb);
  mo.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
  const mq = window.matchMedia?.("(prefers-color-scheme: dark)");
  mq?.addEventListener("change", cb);
  return () => {
    mo.disconnect();
    mq?.removeEventListener("change", cb);
  };
}

// ---------------------------------------------------------------- language detection
const EXTRA_EXT: Record<string, string> = {
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  jsx: "jsx",
  h: "c",
  hh: "cpp",
  hpp: "cpp",
  cc: "cpp",
  cxx: "cpp",
  m: "objective-c",
  mm: "objective-cpp",
  kt: "kotlin",
  kts: "kotlin",
  cs: "csharp",
  fs: "fsharp",
  rb: "ruby",
  pl: "perl",
  ps1: "powershell",
  bat: "bat",
  cmd: "bat",
  htm: "html",
  xhtml: "html",
  svg: "xml",
  plist: "xml",
  csproj: "xml",
  jsonc: "jsonc",
  json5: "json5",
  lock: "json",
  ini: "ini",
  cfg: "ini",
  conf: "ini",
  env: "dotenv",
  tf: "hcl",
  gradle: "groovy",
  proto: "proto",
  mdx: "mdx",
  txt: "",
};
const FILE_NAMES: Record<string, string> = {
  dockerfile: "docker",
  makefile: "make",
  gnumakefile: "make",
  "cmakelists.txt": "cmake",
  gemfile: "ruby",
  rakefile: "ruby",
  podfile: "ruby",
  jenkinsfile: "groovy",
  ".bashrc": "shellscript",
  ".zshrc": "shellscript",
  ".profile": "shellscript",
  ".gitignore": "",
  "go.mod": "go",
  "go.sum": "",
};

let extMap: Map<string, string> | null = null;
function getExtMap(): Map<string, string> {
  if (extMap) return extMap;
  extMap = new Map();
  for (const info of bundledLanguagesInfo) {
    extMap.set(info.id, info.id);
    for (const a of info.aliases ?? []) if (!extMap.has(a)) extMap.set(a, info.id);
  }
  for (const [k, v] of Object.entries(EXTRA_EXT)) extMap.set(k, v);
  return extMap;
}

/** shiki language id for a file path, or null when unknown / plain text. */
export function langForPath(path: string): string | null {
  const name = (path.split("/").pop() ?? path).toLowerCase();
  if (name in FILE_NAMES) return FILE_NAMES[name] || null;
  if (name.startsWith("dockerfile")) return "docker";
  const dot = name.lastIndexOf(".");
  if (dot < 0) return null;
  const ext = name.slice(dot + 1);
  const id = getExtMap().get(ext);
  if (!id || !(id in bundledLanguages)) return null;
  return id;
}

// ---------------------------------------------------------------- highlighter
let hlPromise: Promise<HighlighterCore> | null = null;
function highlighter(): Promise<HighlighterCore> {
  if (!hlPromise) {
    hlPromise = createHighlighterCore({
      themes: [],
      langs: [],
      engine: createJavaScriptRegexEngine({ forgiving: true }),
    }).catch((e) => {
      hlPromise = null;
      throw e;
    });
  }
  return hlPromise;
}

const loading = new Map<string, Promise<void>>();
function ensure(hl: HighlighterCore, kind: "lang" | "theme", id: string): Promise<void> {
  const key = kind + ":" + id;
  let p = loading.get(key);
  if (!p) {
    p =
      kind === "lang"
        ? hl.loadLanguage(bundledLanguages[id as keyof typeof bundledLanguages])
        : hl.loadTheme(bundledThemes[id as keyof typeof bundledThemes]);
    p = p.catch((e) => {
      loading.delete(key);
      throw e;
    });
    loading.set(key, p);
  }
  return p;
}

// LRU cache keyed by lang|theme|text
const CACHE_MAX = 24;
const cache = new Map<string, LineTokens[]>();
function cacheGet(key: string) {
  const v = cache.get(key);
  if (v) {
    cache.delete(key);
    cache.set(key, v);
  }
  return v;
}
function cachePut(key: string, v: LineTokens[]) {
  cache.set(key, v);
  while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value!);
}

function convert(line: ThemedToken[], defaultFg: string): LineTokens {
  return line.map((t) => {
    const o: Tok = { t: t.content };
    // the theme's default foreground is left to CSS (var(--fg)) so plain text matches the app theme
    if (t.color && t.color.toLowerCase() !== defaultFg) o.c = t.color;
    if (t.fontStyle && t.fontStyle > 0) o.s = t.fontStyle;
    return o;
  });
}

/** Lines longer than this are not tokenized by shiki (left plain, cheap). */
const MAX_TOKENIZE_LINE = 3000;
/**
 * Tokenize at most about this many characters per shiki call. Tokenizing costs roughly 2-6 ms per KB, so
 * a chunk stays well under a frame; chunks run back to back until TIME_SLICE_MS has passed, then the UI
 * gets a turn. (Chunking by line count blocked ~0.9 s on files with long lines.)
 */
const CHUNK_CHARS = 4 * 1024;
const TIME_SLICE_MS = 12;

/** Yield to the event loop; MessageChannel avoids the 4 ms clamp of nested setTimeout. */
function yieldToUi(): Promise<void> {
  if (typeof MessageChannel === "undefined") return new Promise((r) => setTimeout(r, 0));
  return new Promise((r) => {
    const ch = new MessageChannel();
    ch.port1.onmessage = () => {
      ch.port1.close();
      r();
    };
    ch.port2.postMessage(null);
  });
}

/** End index (exclusive) of the chunk starting at `from`: at least one line, ~CHUNK_CHARS of tokenizable text. */
function chunkEnd(lines: string[], from: number): number {
  let budget = CHUNK_CHARS;
  let i = from;
  while (i < lines.length) {
    // over-long lines are skipped by the tokenizer, so they cost almost nothing
    const len = lines[i].length > MAX_TOKENIZE_LINE ? 1 : lines[i].length + 1;
    if (i > from && len > budget) break;
    budget -= len;
    i++;
  }
  return i;
}

/**
 * Tokenize `lines` (one text, so multi-line constructs are right) for the language of `path`.
 * Resolves to one token array per input line, or null when not highlightable (unknown language, too
 * large, error). Work is chunked so the UI stays responsive.
 */
function cacheKey(lines: string[], path: string, dark: boolean): { key: string; lang: string; theme: string } | null {
  const lang = langForPath(path);
  if (!lang || lines.length === 0) return null;
  let size = 0;
  for (const l of lines) {
    size += l.length + 1;
    if (size > MAX_HIGHLIGHT_CHARS) return null;
  }
  const theme = dark ? DARK : LIGHT;
  return { key: `${lang}|${theme}|${lines.join("\n")}`, lang, theme };
}

/** Synchronous cache lookup (lets a re-render reuse tokens without a plain-text flash). */
export function peekHighlight(lines: string[], path: string, dark: boolean): LineTokens[] | null {
  const k = cacheKey(lines, path, dark);
  return k ? cacheGet(k.key) ?? null : null;
}

export async function highlightLines(lines: string[], path: string, dark = isDarkTheme()): Promise<LineTokens[] | null> {
  const k = cacheKey(lines, path, dark);
  if (!k) return null;
  const { key, lang, theme } = k;
  const hit = cacheGet(key);
  if (hit) return hit;
  try {
    const hl = await highlighter();
    await Promise.all([ensure(hl, "lang", lang), ensure(hl, "theme", theme)]);
    const defaultFg = (hl.getTheme(theme).fg ?? "").toLowerCase();
    const out: LineTokens[] = [];
    const lastState = hl.getLastGrammarState.bind(hl) as (tokens: ThemedToken[][]) => GrammarState;
    let grammarState: GrammarState | undefined;
    let sliceStart = performance.now();
    for (let i = 0; i < lines.length; ) {
      const end = chunkEnd(lines, i);
      const chunk = lines.slice(i, end);
      const toks = hl.codeToTokensBase(chunk.join("\n"), {
        lang,
        theme,
        grammarState,
        tokenizeMaxLineLength: MAX_TOKENIZE_LINE,
        tokenizeTimeLimit: 200,
      });
      for (let k = 0; k < chunk.length; k++) out.push(convert(toks[k] ?? [], defaultFg));
      i = end;
      if (i < lines.length) {
        grammarState = lastState(toks);
        if (performance.now() - sliceStart >= TIME_SLICE_MS) {
          await yieldToUi();
          sliceStart = performance.now();
        }
      }
    }
    cachePut(key, out);
    return out;
  } catch (e) {
    console.warn("highlight failed", e);
    return null;
  }
}
