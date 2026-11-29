// Unified diff parsing, partial-staging patch building and display helpers.
// Pure functions only (no DOM / React) so they can be unit-tested with node --test.

export type LineType = "ctx" | "add" | "del";

export interface DiffLine {
  type: LineType;
  oldNo: number | null;
  newNo: number | null;
  /** content after the +/-/space prefix, byte-faithful (may end with "\r") */
  raw: string;
  /** display text ("\r" at the end stripped) */
  text: string;
  /** followed by "\ No newline at end of file" */
  noNewlineAtEnd: boolean;
}

export interface Hunk {
  /** raw "@@ -a,b +c,d @@ section" line */
  header: string;
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  /** text after the closing "@@" (function context), may be "" */
  section: string;
  lines: DiffLine[];
}

export interface FileDiff {
  /** raw header lines: "diff --git ...", "index ...", "--- ...", "+++ ..." etc. */
  header: string[];
  /** unquoted path without the a/ prefix; null = /dev/null or unknown */
  oldPath: string | null;
  /** unquoted path without the b/ prefix; null = /dev/null or unknown */
  newPath: string | null;
  isNew: boolean;
  isDeleted: boolean;
  isRename: boolean;
  isCopy: boolean;
  isBinary: boolean;
  /**
   * Combined diff ("diff --cc" / "diff --combined", e.g. `git diff` on an unmerged path). Its "@@@" hunks
   * are not parsed: `hunks` stays empty and the file cannot be used to build patches.
   */
  isCombined: boolean;
  oldMode: string | null;
  newMode: string | null;
  hunks: Hunk[];
}

export const NO_NEWLINE_MARKER = "\\ No newline at end of file";

const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@ ?(.*)$/;

/** Decode a git C-style quoted path ("a/t\303\251st") into a JS string. */
export function unquotePath(s: string): string {
  if (!s.startsWith('"') || s.length < 2) return s;
  const body = s.endsWith('"') ? s.slice(1, -1) : s.slice(1);
  const bytes: number[] = [];
  const pushStr = (str: string) => {
    for (const b of new TextEncoder().encode(str)) bytes.push(b);
  };
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (c !== "\\") {
      pushStr(c);
      continue;
    }
    const n = body[++i];
    if (n === undefined) break;
    if (/[0-7]/.test(n)) {
      const oct = body.slice(i, i + 3);
      bytes.push(parseInt(oct, 8) & 0xff);
      i += oct.length - 1;
      continue;
    }
    const map: Record<string, string> = { n: "\n", t: "\t", r: "\r", a: "\x07", b: "\b", f: "\f", v: "\v", '"': '"', "\\": "\\" };
    pushStr(map[n] ?? n);
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}

/** Length of a leading C-quoted token ('"' ... '"', honoring backslash escapes); 0 when unterminated. */
function quotedLen(s: string): number {
  for (let i = 1; i < s.length; i++) {
    if (s[i] === "\\") i++;
    else if (s[i] === '"') return i + 1;
  }
  return 0;
}

/** "--- a/foo\t" payload -> "foo" (null for /dev/null). */
function pathFromMarker(tok: string): string | null {
  let t = tok;
  if (!t.startsWith('"')) t = t.replace(/\t.*$/, "");
  else {
    // git appends "\t" to names containing a space, also after the closing quote: `"a/x y"\t`
    const n = quotedLen(t);
    if (n > 0) t = t.slice(0, n);
  }
  if (t === "/dev/null") return null;
  t = unquotePath(t);
  if (t.startsWith("a/") || t.startsWith("b/")) t = t.slice(2);
  return t;
}

/** Paths from "diff --git a/X b/Y" when no ---/+++ lines are present (only unambiguous when X == Y). */
function pathsFromDiffGit(line: string): [string | null, string | null] {
  const rest = line.slice("diff --git ".length);
  if (rest.startsWith('"')) {
    const m = rest.match(/^("(?:[^"\\]|\\.)*") ("(?:[^"\\]|\\.)*"|\S.*)$/);
    if (m) return [pathFromMarker(m[1]), pathFromMarker(m[2])];
    return [null, null];
  }
  if ((rest.length - 5) % 2 === 0 && rest.startsWith("a/")) {
    const n = (rest.length - 5) / 2;
    const a = rest.slice(2, 2 + n);
    const b = rest.slice(2 + n + 3);
    if (rest.slice(2 + n, 2 + n + 3) === " b/" && a === b) return [a, b];
  }
  const m = rest.match(/^a\/(.*) b\/(.*)$/);
  return m ? [m[1], m[2]] : [null, null];
}

function emptyFile(): FileDiff {
  return {
    header: [],
    oldPath: null,
    newPath: null,
    isNew: false,
    isDeleted: false,
    isRename: false,
    isCopy: false,
    isBinary: false,
    isCombined: false,
    oldMode: null,
    newMode: null,
    hunks: [],
  };
}

/** Parse a (possibly multi-file) unified diff as produced by `git diff`. */
export function parseDiff(text: string): FileDiff[] {
  const files: FileDiff[] = [];
  if (!text) return files;
  const lines = text.split("\n");
  if (lines.length && lines[lines.length - 1] === "") lines.pop();

  let cur: FileDiff | null = null;
  let sawMarkers = false; // saw ---/+++ for cur
  let i = 0;
  const finish = () => {
    if (cur) {
      if (!sawMarkers && cur.header.length && cur.header[0].startsWith("diff --git ")) {
        const [a, b] = pathsFromDiffGit(cur.header[0]);
        if (cur.oldPath === null && !cur.isNew) cur.oldPath = a;
        if (cur.newPath === null && !cur.isDeleted) cur.newPath = b;
      }
      files.push(cur);
    }
    cur = null;
    sawMarkers = false;
  };

  while (i < lines.length) {
    const line = lines[i];
    if (line.startsWith("diff --git ") || line.startsWith("diff --cc ") || line.startsWith("diff --combined ")) {
      finish();
      cur = emptyFile();
      cur.header.push(line);
      i++;
      if (!line.startsWith("diff --git ")) {
        // Combined diff: keep the path from "diff --cc <path>" and the header lines, then skip the body
        // (multi-column "@@@" hunks) up to the next file. Body lines always start with " ", "+" or "-"
        // (one column per parent), so they can never look like a "diff " header.
        const f: FileDiff = cur;
        f.isCombined = true;
        const p = unquotePath(line.slice(line.indexOf(" ", 5) + 1));
        f.oldPath = p;
        f.newPath = p;
        sawMarkers = true; // never derive paths from the "diff --git" form
        let inBody = false;
        while (i < lines.length && !lines[i].startsWith("diff ")) {
          const l = lines[i];
          if (l.startsWith("@@")) inBody = true;
          if (!inBody) {
            f.header.push(l);
            if (l.startsWith("Binary files ")) f.isBinary = true;
            else if (l.startsWith("new file mode ")) f.isNew = true;
            else if (l.startsWith("deleted file mode ")) f.isDeleted = true;
          }
          i++;
        }
      }
      continue;
    }
    if (!cur) {
      if (line.startsWith("--- ")) {
        cur = emptyFile();
      } else {
        i++; // preamble noise
        continue;
      }
    }
    const f: FileDiff = cur;
    const hm = HUNK_RE.exec(line);
    if (hm) {
      const hunk: Hunk = {
        header: line,
        oldStart: +hm[1],
        oldCount: hm[2] === undefined ? 1 : +hm[2],
        newStart: +hm[3],
        newCount: hm[4] === undefined ? 1 : +hm[4],
        section: hm[5] ?? "",
        lines: [],
      };
      i++;
      let oldRem = hunk.oldCount;
      let newRem = hunk.newCount;
      let oldNo = hunk.oldStart;
      let newNo = hunk.newStart;
      while (i < lines.length) {
        const l = lines[i];
        const c = l[0];
        if (c === "\\") {
          const last = hunk.lines[hunk.lines.length - 1];
          if (last) last.noNewlineAtEnd = true;
          i++;
          continue;
        }
        if (oldRem <= 0 && newRem <= 0) break;
        let type: LineType;
        if (c === " " || l === "") type = "ctx";
        else if (c === "+") type = "add";
        else if (c === "-") type = "del";
        else break; // malformed: stop the hunk
        const raw = l.slice(1);
        const dl: DiffLine = {
          type,
          oldNo: type === "add" ? null : oldNo,
          newNo: type === "del" ? null : newNo,
          raw,
          text: raw.endsWith("\r") ? raw.slice(0, -1) : raw,
          noNewlineAtEnd: false,
        };
        if (type !== "add") {
          oldNo++;
          oldRem--;
        }
        if (type !== "del") {
          newNo++;
          newRem--;
        }
        hunk.lines.push(dl);
        i++;
      }
      f.hunks.push(hunk);
      continue;
    }
    // header line
    if (f.hunks.length === 0) {
      f.header.push(line);
      if (line.startsWith("--- ")) {
        f.oldPath = pathFromMarker(line.slice(4));
        sawMarkers = true;
      } else if (line.startsWith("+++ ")) {
        f.newPath = pathFromMarker(line.slice(4));
        sawMarkers = true;
      } else if (line.startsWith("new file mode ")) {
        f.isNew = true;
        f.newMode = line.slice(14).trim();
      } else if (line.startsWith("deleted file mode ")) {
        f.isDeleted = true;
        f.oldMode = line.slice(18).trim();
      } else if (line.startsWith("old mode ")) {
        f.oldMode = line.slice(9).trim();
      } else if (line.startsWith("new mode ")) {
        f.newMode = line.slice(9).trim();
      } else if (line.startsWith("rename from ")) {
        f.isRename = true;
        f.oldPath = unquotePath(line.slice(12));
      } else if (line.startsWith("rename to ")) {
        f.isRename = true;
        f.newPath = unquotePath(line.slice(10));
      } else if (line.startsWith("copy from ")) {
        f.isCopy = true;
        f.oldPath = unquotePath(line.slice(10));
      } else if (line.startsWith("copy to ")) {
        f.isCopy = true;
        f.newPath = unquotePath(line.slice(8));
      } else if (line.startsWith("Binary files ") || line === "GIT binary patch") {
        f.isBinary = true;
      }
    }
    i++;
  }
  finish();
  return files;
}

// ---------------------------------------------------------------- patch building

export interface HunkSelection {
  /** index into file.hunks */
  hunk: number;
  /** indices into hunk.lines; undefined = the whole hunk */
  lines?: ReadonlySet<number>;
}

interface OutLine {
  p: " " | "+" | "-";
  raw: string;
  nl: boolean; // no newline at end
}

/** Swap the a/ or b/ prefix of a raw path token (handles quoted paths). */
function swapPrefix(tok: string, to: "a/" | "b/"): string {
  if (tok === "/dev/null") return tok;
  if (tok.startsWith('"a/') || tok.startsWith('"b/')) return '"' + to + tok.slice(3);
  if (tok.startsWith("a/") || tok.startsWith("b/")) return to + tok.slice(2);
  return tok;
}

/**
 * Build a patch for `git apply` from selected hunks / lines.
 *
 * - forward (`reverse=false`, used to stage): unselected "+" lines are dropped, unselected "-" become context.
 * - reverse (`reverse=true`, used to unstage / discard, applied with --reverse): unselected "-" lines are
 *   dropped, unselected "+" lines become context.
 *
 * Hunk headers are recomputed. New/deleted/renamed file headers are rewritten to a plain modification of the
 * target path when the result is not the whole-file creation/deletion. Mode changes are never included.
 * Returns null when nothing would change.
 */
export function buildPatch(file: FileDiff, selection: HunkSelection[], reverse: boolean): string | null {
  if (file.isBinary || file.isCombined) return null;
  const minus = file.header.find((l) => l.startsWith("--- "));
  const plus = file.header.find((l) => l.startsWith("+++ "));
  if (!minus || !plus) return null;

  const sel = [...selection].sort((a, b) => a.hunk - b.hunk);
  const built: { hunk: Hunk; out: OutLine[]; oldCount: number; newCount: number }[] = [];
  let totalOld = 0;
  let totalNew = 0;
  for (const s of sel) {
    const hunk = file.hunks[s.hunk];
    if (!hunk) continue;
    const out: OutLine[] = [];
    let changed = false;
    hunk.lines.forEach((l, idx) => {
      const picked = !s.lines || s.lines.has(idx);
      if (l.type === "ctx") {
        out.push({ p: " ", raw: l.raw, nl: l.noNewlineAtEnd });
      } else if (l.type === "add") {
        if (picked) {
          out.push({ p: "+", raw: l.raw, nl: l.noNewlineAtEnd });
          changed = true;
        } else if (reverse) {
          out.push({ p: " ", raw: l.raw, nl: l.noNewlineAtEnd });
        }
      } else {
        if (picked) {
          out.push({ p: "-", raw: l.raw, nl: l.noNewlineAtEnd });
          changed = true;
        } else if (!reverse) {
          out.push({ p: " ", raw: l.raw, nl: l.noNewlineAtEnd });
        }
      }
    });
    if (!changed) continue;
    if (reverse) {
      // Mirror of the forward fix below. A "-x\ No newline" says x is the last line of the old side (what
      // --reverse produces). If old-side lines (" " or "-") follow it in this patch, e.g. an unselected "+"
      // turned into context, x is not last any more and needs its newline: drop the marker, otherwise git
      // joins x with the next line.
      for (let k = 0; k < out.length - 1; k++) {
        const o = out[k];
        if (o.p === "-" && o.nl && out.slice(k + 1).some((n) => n.p !== "+")) o.nl = false;
      }
    } else {
      // A context line without trailing newline must be the last line on both sides. If kept "+" lines follow
      // it (unselected "-x\ No newline" turned into context), the new side needs "x" *with* a newline:
      // replace it by "-x\ No newline" + "+x".
      for (let k = 0; k < out.length - 1; k++) {
        const o = out[k];
        if (o.p === " " && o.nl) {
          out.splice(k, 1, { p: "-", raw: o.raw, nl: true }, { p: "+", raw: o.raw, nl: false });
          break;
        }
      }
    }
    let oldCount = 0;
    let newCount = 0;
    for (const o of out) {
      if (o.p !== "+") oldCount++;
      if (o.p !== "-") newCount++;
    }
    totalOld += oldCount;
    totalNew += newCount;
    built.push({ hunk, out, oldCount, newCount });
  }
  if (built.length === 0) return null;

  // ---- header
  const keepNew = file.isNew && totalOld === 0;
  const keepDeleted = file.isDeleted && totalNew === 0;
  const rewrite = file.isRename || file.isCopy || (file.isNew && !keepNew) || (file.isDeleted && !keepDeleted);
  let header: string[];
  if (rewrite) {
    // plain modification of the path that exists in the target (index / worktree)
    const plusTok = plus.slice(4);
    const minusTok = minus.slice(4);
    const base = plusTok.replace(/\t$/, "") !== "/dev/null" ? plusTok : minusTok;
    const aTok = swapPrefix(base, "a/");
    const bTok = swapPrefix(base, "b/");
    header = [`diff --git ${aTok.replace(/\t$/, "")} ${bTok.replace(/\t$/, "")}`, `--- ${aTok}`, `+++ ${bTok}`];
  } else {
    header = file.header.filter(
      (l) => !l.startsWith("old mode ") && !l.startsWith("new mode ") && !/^(dis)?similarity index /.test(l),
    );
  }

  // ---- hunks
  const body: string[] = [];
  let delta = 0;
  for (const b of built) {
    const oz = b.oldCount === 0 ? 1 : 0;
    const nz = b.newCount === 0 ? 1 : 0;
    let oldStart: number;
    let newStart: number;
    if (!reverse) {
      oldStart = b.hunk.oldStart;
      newStart = oldStart + delta + oz - nz;
    } else {
      newStart = b.hunk.newStart;
      oldStart = newStart - delta - oz + nz;
    }
    if (oldStart < 0) oldStart = 0;
    if (newStart < 0) newStart = 0;
    delta += b.newCount - b.oldCount;
    const section = b.hunk.section ? " " + b.hunk.section : "";
    body.push(`@@ -${oldStart},${b.oldCount} +${newStart},${b.newCount} @@${section}`);
    for (const o of b.out) {
      body.push(o.p + o.raw);
      if (o.nl) body.push(NO_NEWLINE_MARKER);
    }
  }
  return header.join("\n") + "\n" + body.join("\n") + "\n";
}

// ---------------------------------------------------------------- display helpers

/**
 * For every line of a hunk, the index of its paired counterpart (del <-> add) or -1.
 * A change block = consecutive "-" lines followed by consecutive "+" lines; they are paired index-wise.
 */
export function pairLines(lines: DiffLine[]): Int32Array {
  const partner = new Int32Array(lines.length).fill(-1);
  let i = 0;
  while (i < lines.length) {
    if (lines[i].type === "ctx") {
      i++;
      continue;
    }
    const delStart = i;
    while (i < lines.length && lines[i].type === "del") i++;
    const addStart = i;
    while (i < lines.length && lines[i].type === "add") i++;
    const nDel = addStart - delStart;
    const nAdd = i - addStart;
    for (let k = 0; k < Math.min(nDel, nAdd); k++) {
      partner[delStart + k] = addStart + k;
      partner[addStart + k] = delStart + k;
    }
  }
  return partner;
}

export interface Range {
  start: number;
  end: number;
}

const isHigh = (c: number) => c >= 0xd800 && c <= 0xdbff;
const isLow = (c: number) => c >= 0xdc00 && c <= 0xdfff;

/** Changed ranges of two similar lines (common prefix / suffix). null when nothing in common or identical. */
export function wordDiff(a: string, b: string): [Range, Range] | null {
  if (a === b) return null;
  const max = Math.min(a.length, b.length);
  let p = 0;
  while (p < max && a.charCodeAt(p) === b.charCodeAt(p)) p++;
  if (p > 0 && isHigh(a.charCodeAt(p - 1))) p--;
  let s = 0;
  while (s < max - p && a.charCodeAt(a.length - 1 - s) === b.charCodeAt(b.length - 1 - s)) s++;
  if (s > 0 && isLow(a.charCodeAt(a.length - s))) s--;
  if (p === 0 && s === 0) return null;
  // mostly different: highlighting a tiny common part is just noise
  const common = p + s;
  if (common * 3 < Math.min(a.length, b.length)) return null;
  return [
    { start: p, end: a.length - s },
    { start: p, end: b.length - s },
  ];
}

/** Word-diff ranges for every paired line of a hunk (index -> range in its display text). */
export function hunkWordRanges(lines: DiffLine[]): Map<number, Range> {
  const res = new Map<number, Range>();
  const partner = pairLines(lines);
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].type !== "del" || partner[i] < 0) continue;
    const j = partner[i];
    const wd = wordDiff(lines[i].text, lines[j].text);
    if (!wd) continue;
    if (wd[0].end > wd[0].start) res.set(i, wd[0]);
    if (wd[1].end > wd[1].start) res.set(j, wd[1]);
  }
  return res;
}

/** One row of the split view: indices into hunk.lines (-1 = filler). */
export interface SplitPair {
  left: number;
  right: number;
}

export function splitPairs(lines: DiffLine[]): SplitPair[] {
  const rows: SplitPair[] = [];
  let i = 0;
  while (i < lines.length) {
    if (lines[i].type === "ctx") {
      rows.push({ left: i, right: i });
      i++;
      continue;
    }
    const delStart = i;
    while (i < lines.length && lines[i].type === "del") i++;
    const addStart = i;
    while (i < lines.length && lines[i].type === "add") i++;
    const nDel = addStart - delStart;
    const nAdd = i - addStart;
    for (let k = 0; k < Math.max(nDel, nAdd); k++) {
      rows.push({ left: k < nDel ? delStart + k : -1, right: k < nAdd ? addStart + k : -1 });
    }
  }
  return rows;
}

/**
 * Old-side and new-side texts reconstructed from the hunks (for syntax highlighting), plus for every
 * hunk line its index in those texts (-1 when not on that side).
 */
export interface Sides {
  oldLines: string[];
  newLines: string[];
  /** pos[h][i] = [oldIndex, newIndex] */
  oldPos: Int32Array[];
  newPos: Int32Array[];
}

export function buildSides(hunks: Hunk[]): Sides {
  const oldLines: string[] = [];
  const newLines: string[] = [];
  const oldPos: Int32Array[] = [];
  const newPos: Int32Array[] = [];
  for (const h of hunks) {
    const op = new Int32Array(h.lines.length).fill(-1);
    const np = new Int32Array(h.lines.length).fill(-1);
    h.lines.forEach((l, i) => {
      if (l.type !== "add") {
        op[i] = oldLines.length;
        oldLines.push(l.text);
      }
      if (l.type !== "del") {
        np[i] = newLines.length;
        newLines.push(l.text);
      }
    });
    oldPos.push(op);
    newPos.push(np);
  }
  return { oldLines, newLines, oldPos, newPos };
}

function isWide(cp: number): boolean {
  return (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe4f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  );
}

/**
 * Unicode bidirectional control characters (embeddings / overrides U+202A–U+202E, isolates U+2066–U+2069).
 * They can make code display in a different order than it compiles ("Trojan Source", CVE-2021-42574).
 */
export const BIDI_CONTROL_RE = /[\u202A-\u202E\u2066-\u2069]/;

/** Name shown for a bidi control character, e.g. "RLO" for U+202E. */
export function bidiName(ch: string): string {
  const names: Record<number, string> = {
    0x202a: "LRE", 0x202b: "RLE", 0x202c: "PDF", 0x202d: "LRO", 0x202e: "RLO",
    0x2066: "LRI", 0x2067: "RLI", 0x2068: "FSI", 0x2069: "PDI",
  };
  const cp = ch.codePointAt(0) ?? 0;
  return names[cp] ?? "U+" + cp.toString(16).toUpperCase().padStart(4, "0");
}

/** Visual width in monospace columns (tabs to multiples of tabSize, CJK = 2). */
export function visualWidth(text: string, tabSize = 4): number {
  let col = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    if (cp === 9) col += tabSize - (col % tabSize);
    else col += isWide(cp) ? 2 : 1;
  }
  return col;
}

/** Indices of the rows where a run of changed rows begins. */
export function changeStarts(isChange: (i: number) => boolean, count: number): number[] {
  const res: number[] = [];
  let prev = false;
  for (let i = 0; i < count; i++) {
    const c = isChange(i);
    if (c && !prev) res.push(i);
    prev = c;
  }
  return res;
}

// ---------------------------------------------------------------- merge conflicts

/** Role of a working-tree line inside conflict markers (values stored in ConflictInfo.parts). */
export const ConflictPart = {
  None: 0,
  /** a marker line: <<<<<<<, |||||||, =======, >>>>>>> */
  Marker: 1,
  /** our side (between <<<<<<< and ||||||| / =======) */
  Ours: 2,
  /** merge base (diff3 style, between ||||||| and =======) */
  Base: 3,
  /** their side (between ======= and >>>>>>>) */
  Theirs: 4,
} as const;
export type ConflictPart = (typeof ConflictPart)[keyof typeof ConflictPart];

const isMarker = (l: string, ch: string) =>
  l.length >= 7 && l.startsWith(ch.repeat(7)) && (l.length === 7 || l[7] === " " || l[7] === "\t" || l[7] === "\r");

export interface ConflictInfo {
  /** ConflictPart per line */
  parts: Uint8Array;
  /** index of every "<<<<<<<" line that opens a complete conflict block */
  starts: number[];
}

/**
 * Classify the lines of a working-tree file with git conflict markers. Only complete blocks
 * (<<<<<<< … ======= … >>>>>>>, optionally with a ||||||| base section) are marked; stray marker-like
 * lines elsewhere are left alone.
 */
export function conflictRegions(lines: readonly string[]): ConflictInfo {
  const parts = new Uint8Array(lines.length);
  const starts: number[] = [];
  let i = 0;
  while (i < lines.length) {
    if (!isMarker(lines[i], "<")) {
      i++;
      continue;
    }
    // find the end of this block; give up (leave unmarked) if it is malformed
    let base = -1;
    let sep = -1;
    let end = -1;
    for (let j = i + 1; j < lines.length; j++) {
      const l = lines[j];
      if (isMarker(l, "<")) break; // a new block starts before this one closed
      if (sep < 0 && base < 0 && isMarker(l, "|")) base = j;
      else if (sep < 0 && isMarker(l, "=")) sep = j;
      else if (sep >= 0 && isMarker(l, ">")) {
        end = j;
        break;
      }
    }
    if (end < 0) {
      i++;
      continue;
    }
    starts.push(i);
    for (let k = i; k <= end; k++) {
      if (k === i || k === base || k === sep || k === end) parts[k] = ConflictPart.Marker;
      else if (k > sep) parts[k] = ConflictPart.Theirs;
      else if (base >= 0 && k > base) parts[k] = ConflictPart.Base;
      else parts[k] = ConflictPart.Ours;
    }
    i = end + 1;
  }
  return { parts, starts };
}

/**
 * Line in the new (working-tree) file for line `i` of a hunk, for "open in editor at this line": its own
 * number; for a deletion the next line that exists on the new side, else the last one before it, else the
 * hunk start. Always >= 1.
 */
export function newSideLine(hunk: Hunk, i: number): number {
  const ls = hunk.lines;
  for (let k = Math.max(0, i); k < ls.length; k++) {
    const n = ls[k].newNo;
    if (n !== null) return n;
  }
  for (let k = Math.min(i, ls.length) - 1; k >= 0; k--) {
    const n = ls[k].newNo;
    if (n !== null) return n;
  }
  return Math.max(1, hunk.newStart);
}

/**
 * Unchanged lines hidden above hunk `h` in a changes-only view: between it and the previous hunk, or
 * between the start of the file and the first hunk. (Below the last hunk is unknown: the diff doesn't
 * say how long the file is.)
 */
export function hiddenAbove(hunks: readonly { oldStart: number; oldCount: number; newStart: number }[], h: number): number {
  const cur = hunks[h];
  if (!cur) return 0;
  if (h === 0) return Math.max(0, Math.min(cur.oldStart, cur.newStart) - 1);
  const prev = hunks[h - 1];
  return Math.max(0, cur.oldStart - (prev.oldStart + prev.oldCount));
}
