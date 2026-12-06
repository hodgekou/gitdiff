// Line comments ("review comments") written on a diff and exported as Markdown for an AI coding agent.
// Pure (no React / Tauri): the data shape, validation of what was persisted, re-anchoring after the code
// changed, and the export text.
import { m } from "../i18n/locales/review.ts";
import { shortSha } from "./format.ts";

export type ReviewSide = "old" | "new";
/**
 * What the commented lines are: lines of the new version (added or unchanged), deleted lines, or lines of
 * the old version that were not deleted (the left pane of a split diff).
 */
export type ReviewLineKind = "new" | "del" | "old";

/**
 * Which diff a comment was written on. Line numbers only mean something within it, so it is part of the
 * comment's identity: the same path can have comments in the unstaged and the staged diff at once.
 */
export type ReviewScope =
  | { kind: "unstaged" }
  | { kind: "staged" }
  /** a commit, a stash, a pull request (head vs base) or a tag comparison; `title` names the last two */
  | { kind: "commit"; sha: string; parent: string | null; title?: string };

export interface ReviewComment {
  id: string;
  scope: ReviewScope;
  path: string;
  /** path on the old side (renames); null when the same */
  oldPath: string | null;
  side: ReviewSide;
  kind: ReviewLineKind;
  /** line numbers on `side`, inclusive */
  start: number;
  end: number;
  /** the commented lines as they were when the comment was written; the export always uses these */
  snap: string[];
  /** up to CONTEXT lines above / below, to recognise the place again */
  before: string[];
  after: string[];
  body: string;
  /** ms since epoch */
  created: number;
}

export const CONTEXT = 3;
/** limits of one comment (a bigger range keeps its first MAX_SNAP lines) */
export const MAX_SNAP = 200;
export const MAX_LINE = 2000;
export const MAX_BODY = 20_000;
/** per worktree: the oldest comments are dropped beyond this */
export const MAX_PER_ROOT = 500;

export function scopeKey(s: ReviewScope): string {
  return s.kind === "commit" ? `commit:${s.sha}:${s.parent ?? ""}` : s.kind;
}

export function scopeLabel(s: ReviewScope): string {
  if (s.kind === "unstaged") return m.t("scopeUnstaged");
  if (s.kind === "staged") return m.t("scopeStaged");
  const sha = shortSha(s.sha);
  return s.title ? m.t("scopeTitled", { title: s.title, sha }) : m.t("scopeCommit", { sha });
}

/** What the line numbers of a scope refer to. */
export function scopeRef(s: ReviewScope): string {
  if (s.kind === "unstaged") return m.t("refUnstaged");
  if (s.kind === "staged") return m.t("refStaged");
  if (!s.parent || s.parent === "EMPTY") return m.t("refRoot", { sha: shortSha(s.sha) });
  return m.t("refCommit", { sha: shortSha(s.sha), parent: shortSha(s.parent) });
}

export function lineRange(start: number, end: number): string {
  return start === end ? m.t("lineOne", { n: start }) : m.t("lineRange", { a: start, b: end });
}

/** Where a comment sits, as a reader (and the AI) should understand it. */
export function whereText(c: Pick<ReviewComment, "side" | "kind" | "start" | "end">): string {
  const lines = lineRange(c.start, c.end);
  if (c.side === "new") return m.t("whereNew", { lines });
  return c.kind === "del" ? m.t("whereDel", { lines }) : m.t("whereOld", { lines });
}

/** Files whose code never goes into the clipboard (keys, certificates, env files with secrets). */
const SENSITIVE =
  /(^|\/)\.env(\.(?!(example|sample|template)$)[^/]*)?$|\.(pem|key|p12|pfx)$|(^|\/)(id_rsa|id_ed25519|id_ecdsa)$|(^|\/)(credentials|secrets)[^/]*$/i;

export function isSensitivePath(path: string): boolean {
  return SENSITIVE.test(path);
}

const LANGS: Record<string, string> = {
  go: "go", ts: "ts", tsx: "tsx", js: "js", jsx: "jsx", mjs: "js", cjs: "js", rs: "rust", py: "python", rb: "ruby",
  java: "java", kt: "kotlin", swift: "swift", php: "php", c: "c", h: "c", cc: "cpp", cpp: "cpp", hpp: "cpp", cs: "csharp",
  css: "css", scss: "scss", less: "less", html: "html", vue: "vue", svelte: "svelte", json: "json", yaml: "yaml", yml: "yaml",
  toml: "toml", md: "markdown", sh: "bash", bash: "bash", zsh: "bash", sql: "sql", xml: "xml", proto: "proto", lua: "lua",
  dart: "dart", scala: "scala", ex: "elixir", exs: "elixir",
};

/** Markdown code fence language of a path ("" when unknown). */
export function codeLang(path: string): string {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return name === "Dockerfile" ? "dockerfile" : name === "Makefile" ? "makefile" : "";
  return LANGS[name.slice(dot + 1).toLowerCase()] ?? "";
}

/** A backtick fence longer than any backtick run in the code, so the code can't close it early. */
export function fenceFor(lines: readonly string[]): string {
  let longest = 0;
  for (const l of lines) for (const run of l.match(/`+/g) ?? []) longest = Math.max(longest, run.length);
  return "`".repeat(Math.max(3, longest + 1));
}

function pathText(c: ReviewComment): string {
  return c.oldPath && c.oldPath !== c.path ? m.t("renamedFrom", { path: c.path, old: c.oldPath }) : c.path;
}

export interface ExportOptions {
  /** repository name (folder) */
  repo: string;
  /** current branch; null when detached / unknown */
  branch: string | null;
  /** add the saved code of each comment */
  withCode: boolean;
  /** scope keys in the order their groups should come; others follow in first-seen order */
  scopeOrder?: readonly string[];
}

/** Comments in display / export order: scope groups, then path, then line. */
export function sortComments(list: readonly ReviewComment[], scopeOrder: readonly string[] = []): ReviewComment[] {
  const rank = new Map<string, number>();
  scopeOrder.forEach((k, i) => rank.set(k, i));
  for (const c of list) {
    const k = scopeKey(c.scope);
    if (!rank.has(k)) rank.set(k, rank.size + scopeOrder.length);
  }
  return [...list].sort(
    (a, b) =>
      rank.get(scopeKey(a.scope))! - rank.get(scopeKey(b.scope))! ||
      (a.path < b.path ? -1 : a.path > b.path ? 1 : 0) ||
      (a.side === b.side ? 0 : a.side === "old" ? -1 : 1) ||
      a.start - b.start ||
      a.created - b.created,
  );
}

/**
 * The Markdown handed to an AI agent: what to do, that snippets are quotes (not instructions), the
 * repository, then one group per scope saying what the line numbers refer to, and one numbered item per
 * comment: path + place, the code saved with the comment, the comment.
 */
export function exportReview(list: readonly ReviewComment[], o: ExportOptions): string {
  const out: string[] = [m.t("exportIntro"), m.t("exportQuote"), o.branch ? m.t("exportRepo", { repo: o.repo, branch: o.branch }) : m.t("exportRepoNoBranch", { repo: o.repo })];
  let group = "";
  let n = 0;
  for (const c of sortComments(list, o.scopeOrder)) {
    const k = scopeKey(c.scope);
    if (k !== group) {
      group = k;
      out.push("", m.t("exportGroup", { label: scopeLabel(c.scope), ref: scopeRef(c.scope) }));
    }
    out.push("", `${++n}. ${pathText(c)} ${whereText(c)}`);
    if (o.withCode) {
      if (isSensitivePath(c.path) || (c.oldPath && isSensitivePath(c.oldPath))) out.push(m.t("exportSensitive"));
      else if (c.snap.length) {
        const fence = fenceFor(c.snap);
        out.push(fence + codeLang(c.path), ...c.snap, fence);
      }
    }
    out.push(m.t("exportComment", { body: c.body }));
  }
  return out.join("\n") + "\n";
}

// ---------------------------------------------------------------- re-anchoring

export interface SideLine {
  no: number;
  text: string;
}

/** Lines shorter than this (in total, trimmed) are too common ("}", "") to be recognised elsewhere. */
const MIN_MOVE_CHARS = 8;

/**
 * Where a comment's lines are now, among the lines of its side that the diff shows: the same place if the
 * text there is unchanged, else the one place with the same text (all lines in a row). null when the text
 * is gone, appears several times, or is too short to tell.
 */
export function relocate(c: Pick<ReviewComment, "start" | "end" | "snap">, lines: readonly SideLine[]): { start: number; end: number } | null {
  const snap = c.snap;
  if (!snap.length) return null;
  const byNo = new Map<number, string>();
  for (const l of lines) byNo.set(l.no, l.text);
  if (snap.every((t, k) => byNo.get(c.start + k) === t)) return { start: c.start, end: c.start + snap.length - 1 };
  if (snap.join("").trim().length < MIN_MOVE_CHARS) return null;
  const sorted = [...lines].sort((a, b) => a.no - b.no);
  let found = -1;
  for (let i = 0; i + snap.length <= sorted.length; i++) {
    let ok = true;
    for (let k = 0; k < snap.length && ok; k++) {
      const l = sorted[i + k];
      ok = l.no === sorted[i].no + k && l.text === snap[k];
    }
    if (!ok) continue;
    if (found >= 0) return null; // several places
    found = sorted[i].no;
  }
  return found >= 0 ? { start: found, end: found + snap.length - 1 } : null;
}

// ---------------------------------------------------------------- persistence

const isStr = (v: unknown): v is string => typeof v === "string";
const strs = (v: unknown, max: number): string[] | null =>
  Array.isArray(v) && v.every(isStr) ? v.slice(0, max).map((s) => s.slice(0, MAX_LINE)) : null;
const posInt = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v > 0;

function parseScope(v: unknown): ReviewScope | null {
  if (!v || typeof v !== "object") return null;
  const s = v as Record<string, unknown>;
  if (s.kind === "unstaged" || s.kind === "staged") return { kind: s.kind };
  if (s.kind === "commit" && isStr(s.sha) && s.sha && (s.parent === null || isStr(s.parent))) {
    const scope: ReviewScope = { kind: "commit", sha: s.sha, parent: s.parent as string | null };
    if (isStr(s.title) && s.title) scope.title = s.title.slice(0, 200);
    return scope;
  }
  return null;
}

/** One stored comment, validated; null when unusable. */
export function parseComment(v: unknown): ReviewComment | null {
  if (!v || typeof v !== "object") return null;
  const c = v as Record<string, unknown>;
  const scope = parseScope(c.scope);
  const snap = strs(c.snap, MAX_SNAP);
  if (!scope || !snap || !isStr(c.id) || !c.id || !isStr(c.path) || !c.path || !isStr(c.body) || !c.body.trim()) return null;
  if (c.side !== "old" && c.side !== "new") return null;
  if (c.kind !== "new" && c.kind !== "del" && c.kind !== "old") return null;
  if (!posInt(c.start) || !posInt(c.end) || c.end < c.start) return null;
  return {
    id: c.id,
    scope,
    path: c.path,
    oldPath: isStr(c.oldPath) && c.oldPath ? c.oldPath : null,
    side: c.side,
    kind: c.side === "new" ? "new" : c.kind === "new" ? "old" : c.kind,
    start: c.start,
    end: c.end,
    snap,
    before: strs(c.before, CONTEXT) ?? [],
    after: strs(c.after, CONTEXT) ?? [],
    body: c.body.slice(0, MAX_BODY),
    created: typeof c.created === "number" && Number.isFinite(c.created) ? c.created : 0,
  };
}

export const STORE_VERSION = 1;

/** The persisted comments (worktree root -> comments), validated; anything unusable is dropped. */
export function parseReviewStore(raw: string | null): Record<string, ReviewComment[]> {
  if (!raw) return {};
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return {};
  }
  if (!data || typeof data !== "object") return {};
  const d = data as Record<string, unknown>;
  if (d.v !== STORE_VERSION || !d.roots || typeof d.roots !== "object") return {};
  const out: Record<string, ReviewComment[]> = {};
  for (const [root, list] of Object.entries(d.roots as Record<string, unknown>)) {
    if (!Array.isArray(list)) continue;
    const seen = new Set<string>();
    const ok = list
      .map(parseComment)
      .filter((c): c is ReviewComment => !!c && !seen.has(c.id) && !!seen.add(c.id))
      .slice(-MAX_PER_ROOT);
    if (ok.length) out[root] = ok;
  }
  return out;
}

export function serializeReviewStore(roots: Record<string, readonly ReviewComment[]>): string {
  const kept: Record<string, readonly ReviewComment[]> = {};
  for (const [k, v] of Object.entries(roots)) if (v.length) kept[k] = v;
  return JSON.stringify({ v: STORE_VERSION, roots: kept });
}

/** Comments are kept per worktree: the same folder written with or without a trailing slash is one. */
export function rootKey(root: string): string {
  return root.length > 1 ? root.replace(/[\\/]+$/, "") : root;
}
