// Fetches and renders the diff of one file in hunk / inline / split mode (virtualized), with hunk and
// line staging for working-tree diffs.
import { useCallback, useEffect, useId, useMemo, useRef, useState, type MouseEvent, type RefObject } from "react";
import { ChevronsUpDown, LoaderCircle } from "lucide-react";
import { git, errMsg, type DiffRequest, type DiffResult } from "../../api/git";
import type { DiffTarget } from "../../store/repo";
import type { DiffLayout, DiffMode, DiffRange } from "../../store/settings";
import { applyPatch, discardFiles, stageFiles } from "../../store/ops";
import { confirmDialog, toast } from "../ui";
import {
  buildPatch,
  buildSides,
  changeStarts,
  hunkWordRanges,
  newSideLine,
  parseDiff,
  splitPairs,
  visualWidth,
  type DiffLine,
  type FileDiff,
  hiddenAbove,
} from "../../lib/diff";
import { Code, MAX_DISPLAY_CHARS, charWidth, lineHeight, useHighlighted } from "./Code";
import { VirtualScroller, prefixOffsets, rowAt, type EmbedScroll, type VirtualHandle } from "./Virtual";
import { createLimiter } from "../../lib/limit";
import { MAX_SNAP, isSensitiveComment, relocate, scopeKey, type ReviewScope, type SideLine } from "../../lib/review";
import { draftKey, useReview, useRootComments, type ReviewEditor } from "../../store/review";
import { NoteThread, estimateNote, useNoteHeight, type NoteItem } from "./Notes";
import { rootKey, type ReviewSide } from "../../lib/review";
import { useCodeSelectAll } from "../selectAll";
import { useT } from "../../i18n";
import { m } from "../../i18n/locales/diff";
import { m as rm } from "../../i18n/locales/review";

/** A bound translate function (`useT(m)` / `m.t`). */
type T = typeof m.t;

export interface DiffNav {
  prev: () => void;
  next: () => void;
  /** working-tree line to open in an editor: first selected line, else the first line in view (diffs only) */
  line?: () => number | null;
  /** embedded (all files): where each change starts, in the shared scroller's content */
  changes?: () => number[];
}

/** Line comments on this diff: where they are kept and which diff they belong to. */
export interface ReviewTarget {
  root: string;
  scope: ReviewScope;
}

/** Diff requests of the all-files view: at most this many at once (scrolling quickly must not flood git). */
const embedLimiter = createLimiter(4);

/** Comments, drafts and the editor shown below one line (one side). */
interface Thread {
  items: NoteItem[];
}

type Row =
  | { k: "hunk"; h: number }
  | { k: "line"; h: number; i: number }
  | { k: "pair"; h: number; l: number; r: number }
  /** comment row below a line (`old` / `new`: threads of each side) or, `top`, the comments without a place */
  | { k: "note"; id: string; old: Thread | null; new: Thread | null; top?: boolean };

const HUNK_ROW_H = 30;
const FULL_CONTEXT = 1_000_000;
/** context lines added per gap each time the user expands the hidden lines between hunks */
const EXPAND_STEP = 20;
/**
 * Soft size limit of a diff request. Bigger diffs come back `tooLarge` without their text (nothing is
 * parsed, highlighted or kept in memory) and the user can ask for them anyway, up to the backend's hard cap.
 */
export const SOFT_DIFF_BYTES = 2_000_000;
const SOFT_DIFF_LABEL = "2 MB";

export function targetKey(t: DiffTarget): string {
  return [t.source, t.path, t.oldPath ?? "", t.status, t.sha ?? "", t.parent === undefined ? "u" : String(t.parent)].join("\u0000");
}

/** `soft`: apply SOFT_DIFF_BYTES (else the backend's hard cap applies). */
function requestFor(t: DiffTarget, context: number, ignoreWhitespace: boolean, soft: boolean): DiffRequest {
  const untracked = t.source === "unstaged" && t.status === "?";
  const req: DiffRequest = {
    kind: t.source === "commit" ? "commit" : untracked ? "untracked" : t.source,
    path: t.path,
    oldPath: t.oldPath ?? null,
    sha: t.sha,
    parent: t.source === "commit" ? (t.parent ?? null) : undefined,
    context,
    ignoreWhitespace,
  };
  if (soft) req.maxBytes = SOFT_DIFF_BYTES;
  return req;
}

const textWidth = (s: string) => visualWidth(s.length > MAX_DISPLAY_CHARS ? s.slice(0, MAX_DISPLAY_CHARS) : s);

export default function DiffBody({
  root,
  target,
  mode,
  showWs,
  ignoreWs,
  staging,
  submodule,
  refreshKey,
  navRef,
  onClose,
  onLossy,
  embed,
  review,
  onStats,
}: {
  root: string;
  target: DiffTarget;
  mode: DiffMode;
  showWs: boolean;
  ignoreWs: boolean;
  /** offer hunk / line staging (working-tree targets) */
  staging: boolean;
  /** porcelain v2 submodule field ("SC..", "S.M." …) when the path is a submodule */
  submodule?: string | null;
  /** change to re-fetch (e.g. repo status object) */
  refreshKey?: unknown;
  navRef?: RefObject<DiffNav | null>;
  /** shown as a "Close" button when the file has no changes */
  onClose?: () => void;
  /** told whether the loaded diff is lossy (not valid UTF-8) */
  onLossy?: (lossy: boolean) => void;
  /** part of the all-files view: rows scroll with the shared scroller */
  embed?: EmbedScroll;
  /** line comments can be written here */
  review?: ReviewTarget | null;
  /** told the added / deleted line counts of the loaded diff */
  onStats?: (s: { add: number; del: number } | null) => void;
}) {
  const t = useT(m);
  const tKey = targetKey(target);
  // "expand hidden lines": extra context for this file only (the component is keyed by the target)
  const [extra, setExtra] = useState(0);
  const context = mode.range === "hunks" ? Math.min(FULL_CONTEXT, mode.context + extra) : FULL_CONTEXT;
  // "show anyway" for a diff over the soft limit: remembered per target (HistoryView reuses this component)
  const [fullFor, setFullFor] = useState<string | null>(null);
  const soft = fullFor !== tKey;
  const req = useMemo(() => requestFor(target, context, ignoreWs, soft), [tKey, context, ignoreWs, soft]);
  const reqKey = JSON.stringify(req);

  // `seq`: number of the fetch that produced this data (fetches are numbered when they start);
  // `soft`: fetched with the soft size limit
  const [data, setData] = useState<{ reqKey: string; tKey: string; res: DiffResult | null; error: string | null; seq: number; soft: boolean } | null>(null);
  const [loadingKey, setLoadingKey] = useState<string | null>(null);
  const fetchSeq = useRef(0);
  const [reloadTick, setReloadTick] = useState(0);
  /** Re-fetch now; returns the lowest fetch number whose result reflects the repo as of this call. */
  const reload = useCallback(() => {
    setReloadTick((t) => t + 1);
    return fetchSeq.current + 1;
  }, []);

  useEffect(() => {
    let alive = true;
    const seq = ++fetchSeq.current;
    setLoadingKey(reqKey);
    (embed ? embedLimiter.run(() => (alive ? git.diff(root, req) : Promise.reject(new Error("cancelled")))) : git.diff(root, req))
      .then((res) => {
        if (!alive) return;
        setData((prev) =>
          prev &&
          prev.reqKey === reqKey &&
          prev.res &&
          prev.res.text === res.text &&
          prev.res.binary === res.binary &&
          prev.res.tooLarge === res.tooLarge &&
          !!prev.res.lossy === !!res.lossy
            ? { ...prev, error: null, seq }
            : { reqKey, tKey, res, error: null, seq, soft },
        );
      })
      .catch((e) => {
        if (alive) setData({ reqKey, tKey, res: null, error: errMsg(e), seq, soft });
      })
      .finally(() => {
        if (alive) setLoadingKey(null);
      });
    return () => {
      alive = false;
    };
  }, [root, reqKey, refreshKey, reloadTick]);

  // keep showing the previous diff of the same file while a re-fetch / mode switch is loading
  const shown = data && data.tKey === tKey ? data : null;
  const text = shown?.res?.text ?? "";
  const file: FileDiff | null = useMemo(() => {
    if (!text) return null;
    const files = parseDiff(text);
    return files.find((f) => f.newPath === target.path || f.oldPath === target.path) ?? files[0] ?? null;
  }, [text]);
  // While a range switch is loading, keep rendering the old data with the range it was fetched for.
  const shownRange: DiffRange = shown && shown.reqKey.includes(`"context":${FULL_CONTEXT}`) ? "full" : "hunks";
  const lossy = !!shown?.res?.lossy;
  useEffect(() => {
    onLossy?.(lossy);
  }, [lossy, onLossy]);
  const stats = useMemo(() => {
    if (!file) return null;
    let add = 0;
    let del = 0;
    for (const h of file.hunks)
      for (const l of h.lines) {
        if (l.type === "add") add++;
        else if (l.type === "del") del++;
      }
    return { add, del };
  }, [file]);
  useEffect(() => {
    onStats?.(stats);
  }, [stats, onStats]);

  if (!shown) {
    if (loadingKey || !data)
      return (
        <div className="empty">
          <LoaderCircle size={18} className="spin" />
          &nbsp;{t("loading")}
        </div>
      );
  }
  if (shown?.error) return <div className="dv-message dv-error">{t("loadDiffFailed", { error: shown.error })}</div>;
  if (shown?.res?.binary) return <div className="dv-message">{t("binaryDiff")}</div>;
  if (shown?.res?.tooLarge) {
    if (!shown.soft) return <div className="dv-message">{t("tooLarge")}</div>;
    const asking = !soft; // "show anyway" was clicked and the full diff is loading
    return (
      <div className="dv-message">
        <div>{t("tooLargeSoft", { size: SOFT_DIFF_LABEL })}</div>
        <button className="btn btn-sm" disabled={asking} onClick={() => setFullFor(tKey)}>
          {asking && <LoaderCircle size={14} className="spin" />}
          {t("showAnyway")}
        </button>
      </div>
    );
  }
  const subNotice = submodule ? <div className="dv-notice">{submoduleMessage(t, submodule, target.source)}</div> : null;
  if (!file) {
    if (subNotice) return subNotice;
    return (
      <div className="dv-message">
        <div>{t("noChanges")}</div>
        {onClose && (
          <button className="btn btn-sm" onClick={onClose}>
            {t("close")}
          </button>
        )}
      </div>
    );
  }
  if (file.isCombined) {
    // "diff --cc" of an unmerged path: multi-parent hunks can be neither shown nor staged here
    return <div className="dv-message">{t("combinedDiff")}</div>;
  }
  if (file.hunks.length === 0) {
    let msg = t("noContentChange");
    if (file.isBinary) msg = t("binaryDiff");
    else if (file.oldMode && file.newMode && file.oldMode !== file.newMode) msg = t("modeChanged", { from: file.oldMode, to: file.newMode });
    else if (file.isNew) msg = t("newEmpty");
    else if (file.isDeleted) msg = t("deletedEmpty");
    else if (file.isRename) msg = t("renameOnly", { from: file.oldPath ?? "", to: file.newPath ?? "" });
    return <div className="dv-message">{msg}</div>;
  }
  // Hunk / line patches are built from the diff text: when that text is lossy (invalid UTF-8 shown as
  // U+FFFD) or describes a submodule pointer, applying them would corrupt the file / fail, so only the
  // whole-file actions in the header remain.
  const blocked = lossy ? t("lossyWholeFile") : submodule ? t("submoduleWholeFile") : null;
  return (
    <>
      {subNotice}
      {lossy && staging && <div className="dv-notice">{t("lossyWholeFile")}</div>}
      <DiffRows
        key={tKey}
        root={root}
        target={target}
        file={file}
        text={text}
        layout={mode.layout}
        range={shownRange}
        onExpand={() => setExtra((x) => x + EXPAND_STEP)}
        showWs={showWs}
        staging={staging && !ignoreWs && !blocked && shownRange === "hunks"}
        stagingDisabledReason={staging ? (blocked ?? (ignoreWs ? t("ignoreWsNoStaging") : null)) : null}
        navRef={navRef}
        loadedSeq={shown?.seq ?? 0}
        reload={reload}
        embed={embed}
        review={review ?? null}
      />
    </>
  );
}

/** Explanation for a submodule entry from its porcelain v2 field "S<c><m><u>". */
function submoduleMessage(t: T, field: string, source: DiffTarget["source"]): string {
  const what: string[] = [];
  if (field[1] === "C") what.push(t("subCommitChanged"));
  if (field[2] === "M") what.push(t("subModified"));
  if (field[3] === "U") what.push(t("subUntracked"));
  const head = what.length ? t("subHeadWith", { what: what.join(t("subListSep")) }) : t("subHead");
  return head + (source === "staged" ? t("subTailStaged") : t("subTailUnstaged"));
}

// ---------------------------------------------------------------- rows

function DiffRows({
  root,
  target,
  file,
  text,
  layout,
  range,
  onExpand,
  showWs,
  staging,
  stagingDisabledReason,
  navRef,
  loadedSeq,
  reload,
  embed,
  review,
}: {
  root: string;
  target: DiffTarget;
  file: FileDiff;
  text: string;
  layout: DiffLayout;
  range: DiffRange;
  /** show more context lines around every hunk */
  onExpand: () => void;
  showWs: boolean;
  staging: boolean;
  stagingDisabledReason: string | null;
  navRef?: RefObject<DiffNav | null>;
  /** fetch number of the diff currently shown */
  loadedSeq: number;
  /** re-fetch the diff; returns the fetch number that will reflect the repo as of now */
  reload: () => number;
  embed?: EmbedScroll;
  review: ReviewTarget | null;
}) {
  const t = useT(m);
  const tr = useT(rm);
  const lineH = lineHeight();
  const chW = charWidth();
  const handle = useRef<VirtualHandle | null>(null);
  const showActions = target.source !== "commit";

  // ---- split layout: keep the two panes' horizontal scroll in lockstep
  const paneOld = useRef<HTMLDivElement>(null);
  const paneNew = useRef<HTMLDivElement>(null);
  /** the pane whose next scroll event we caused ourselves, so it isn't mirrored back */
  const echo = useRef<HTMLDivElement | null>(null);
  const syncPaneScroll = (src: HTMLDivElement) => {
    if (echo.current === src) {
      echo.current = null;
      return;
    }
    const dst = src === paneOld.current ? paneNew.current : paneOld.current;
    if (!dst) return;
    const before = dst.scrollLeft;
    dst.scrollLeft = src.scrollLeft;
    // no scroll event fires when the value didn't change (already equal, or clamped to the same spot)
    if (dst.scrollLeft !== before) echo.current = dst;
  };

  // ---- line comments: where each comment / draft / the editor goes, and which lines are commented
  const uid = useId();
  const allComments = useRootComments(review?.root ?? "");
  const editor = useReview((s) => s.editor);
  const drafts = useReview((s) => s.drafts);
  const focus = useReview((s) => s.focus);
  const sk = review ? scopeKey(review.scope) : "";
  const path = target.path;
  const mine = useCallback(
    (e: Pick<ReviewEditor, "root" | "scope" | "path">) => !!review && rootKey(e.root) === rootKey(review.root) && scopeKey(e.scope) === sk && e.path === path,
    [review, sk, path],
  );
  const comments = useMemo(() => (review ? allComments.filter((c) => scopeKey(c.scope) === sk && c.path === path) : []), [allComments, review, sk, path]);
  /** the lines of each side that the diff shows */
  const sideLines = useMemo(() => {
    const old: (SideLine & { type: DiffLine["type"] })[] = [];
    const nw: (SideLine & { type: DiffLine["type"] })[] = [];
    for (const hk of file.hunks)
      for (const l of hk.lines) {
        if (l.oldNo !== null) old.push({ no: l.oldNo, text: l.text, type: l.type });
        if (l.newNo !== null) nw.push({ no: l.newNo, text: l.text, type: l.type });
      }
    return { old, new: nw };
  }, [file]);
  const placement = useMemo(() => {
    const shown = { old: new Set(sideLines.old.map((l) => l.no)), new: new Set(sideLines.new.map((l) => l.no)) };
    const at = new Map<string, NoteItem[]>();
    const top: NoteItem[] = [];
    const marked = new Set<string>();
    const moves: { id: string; start: number; end: number }[] = [];
    const put = (side: ReviewSide, end: number, item: NoteItem) => {
      if (!shown[side].has(end)) return void top.push(item);
      const k = `${side}:${end}`;
      const list = at.get(k);
      if (list) list.push(item);
      else at.set(k, [item]);
    };
    const editing = editor && mine(editor) ? editor : null;
    for (const c of comments) {
      const r = relocate(c, sideLines[c.side], range !== "hunks");
      if ("lost" in r) {
        if (editing?.id !== c.id) top.push({ kind: "comment", c, lost: r.lost });
        continue;
      }
      if (r.start !== c.start || r.end !== c.end) moves.push({ id: c.id, ...r });
      for (let n = r.start; n <= r.end; n++) marked.add(`${c.side}:${n}`);
      if (editing?.id !== c.id) put(c.side, r.end, { kind: "comment", c });
    }
    for (const [k, d] of Object.entries(drafts)) {
      if (!mine(d.editor) || (editing && draftKey(editing) === k)) continue;
      put(d.editor.side, d.editor.end, { kind: "draft", d, key: k });
    }
    if (editing) put(editing.side, editing.end, { kind: "editor", e: editing });
    return { at, top, marked, moves, editing };
  }, [comments, sideLines, drafts, editor, mine, range]);
  const relocateComments = useReview((s) => s.relocate);
  useEffect(() => {
    if (review && placement.moves.length) relocateComments(review.root, placement.moves);
  }, [review, placement.moves, relocateComments]);

  const rows = useMemo(() => {
    const out: Row[] = [];
    const { at, top } = placement;
    if (top.length) out.push({ k: "note", id: "top", old: null, new: { items: top }, top: true });
    const note = (oldKey: string | null, newKey: string | null) => {
      const o = oldKey ? at.get(oldKey) : undefined;
      const n = newKey ? at.get(newKey) : undefined;
      if (o || n) out.push({ k: "note", id: `${oldKey ?? ""}|${newKey ?? ""}`, old: o ? { items: o } : null, new: n ? { items: n } : null });
    };
    file.hunks.forEach((hunk, h) => {
      if (range === "hunks" || file.hunks.length > 1) out.push({ k: "hunk", h });
      if (layout === "split") {
        for (const p of splitPairs(hunk.lines)) {
          out.push({ k: "pair", h, l: p.left, r: p.right });
          const left = p.left >= 0 ? hunk.lines[p.left] : null;
          const right = p.right >= 0 ? hunk.lines[p.right] : null;
          note(left?.oldNo != null ? `old:${left.oldNo}` : null, right?.newNo != null ? `new:${right.newNo}` : null);
        }
      } else {
        hunk.lines.forEach((l, i) => {
          out.push({ k: "line", h, i });
          note(l.oldNo !== null && l.type !== "add" ? `old:${l.oldNo}` : null, l.newNo !== null ? `new:${l.newNo}` : null);
        });
      }
    });
    return out;
  }, [file, layout, range, placement]);

  // ⌘A / Ctrl+A after a click in a pane selects all of its code (every row, not only the rendered ones)
  const paneText = (which: "old" | "new" | "unified") => () => {
    const out: string[] = [];
    for (const r of rows) {
      if (r.k === "note" || r.k === "hunk") continue;
      if (r.k === "line") out.push(file.hunks[r.h].lines[r.i].text);
      else if (r.k === "pair") {
        const idx = which === "old" ? r.l : r.r;
        if (idx >= 0) out.push(file.hunks[r.h].lines[idx].text);
      }
    }
    return out.join("\n");
  };
  const [allUnified, unifiedRef] = useCodeSelectAll<HTMLDivElement>(paneText("unified"));
  const [allOld, oldRef] = useCodeSelectAll(paneText("old"), paneOld);
  const [allNew, newRef] = useCodeSelectAll(paneText("new"), paneNew);

  const hunkH = range === "hunks" ? HUNK_ROW_H : lineH;
  const [noteH, reportNoteH] = useNoteHeight();
  const split = layout === "split";
  const noteHeight = useCallback(
    (r: Extract<Row, { k: "note" }>) => {
      const one = (pane: string, th: Thread | null) => (th ? (noteH[`${r.id}${pane}`] ?? estimateNote(th.items)) : 0);
      if (!split) return noteH[r.id] ?? estimateNote([...(r.old?.items ?? []), ...(r.new?.items ?? [])]);
      return Math.max(one(":old", r.old), one(":new", r.new));
    },
    [noteH, split],
  );
  const offsets = useMemo(
    () => prefixOffsets(rows.length, (i) => {
      const r = rows[i];
      return r.k === "hunk" ? hunkH : r.k === "note" ? noteHeight(r) : lineH;
    }),
    [rows, hunkH, lineH, noteHeight],
  );

  const isChange = useCallback(
    (i: number) => {
      const r = rows[i];
      if (r.k === "hunk" || r.k === "note") return false;
      const ls = file.hunks[r.h].lines;
      if (r.k === "line") return ls[r.i].type !== "ctx";
      return r.l < 0 || r.r < 0 || ls[r.l].type !== "ctx";
    },
    [rows, file],
  );
  const starts = useMemo(() => changeStarts(isChange, rows.length), [isChange, rows.length]);
  const changeOffsets = useMemo(() => starts.map((start) => offsets[start]), [starts, offsets]);
  const changes = useMemo(() => ({
    offsets: changeOffsets,
    label: (index: number) => t("jumpToChange", { n: index + 1 }),
  }), [changeOffsets, t]);

  // ---- navigation
  /** latest line selection (staging), read when "open in editor" asks for the current line */
  const selRef = useRef<Map<number, Set<number>>>(new Map());
  useEffect(() => {
    if (!navRef) return;
    const targetY = (s: number) => {
      const vh = handle.current?.viewH() ?? 600;
      return Math.max(0, offsets[s] - vh / 4);
    };
    navRef.current = {
      next: () => {
        const top = handle.current?.scrollTop() ?? 0;
        const s = starts.find((x) => targetY(x) > top + 1);
        if (s !== undefined) handle.current?.scrollToY(targetY(s));
      },
      prev: () => {
        const top = handle.current?.scrollTop() ?? 0;
        let found: number | undefined;
        for (const x of starts) if (targetY(x) < top - 1) found = x;
        if (found !== undefined) handle.current?.scrollToY(targetY(found));
      },
      changes: () => {
        const base = handle.current?.base() ?? 0;
        return starts.map((x) => base + offsets[x]);
      },
      line: () => {
        const sel = selRef.current;
        if (sel.size) {
          const h = Math.min(...sel.keys());
          return newSideLine(file.hunks[h], Math.min(...sel.get(h)!));
        }
        if (rows.length === 0) return null;
        // the first row in view (a hunk header stands for the hunk's first line; a comment row for the next line)
        let at = rowAt(offsets, rows.length, handle.current?.scrollTop() ?? 0);
        while (at < rows.length - 1 && rows[at].k === "note") at++;
        const r = rows[at];
        if (r.k === "note") return null;
        if (r.k === "hunk") return newSideLine(file.hunks[r.h], 0);
        if (r.k === "line") return newSideLine(file.hunks[r.h], r.i);
        return newSideLine(file.hunks[r.h], r.r >= 0 ? r.r : r.l);
      },
    };
    return () => {
      if (navRef.current) navRef.current = null;
    };
  }, [navRef, starts, offsets, rows, file]);

  // full-file views: jump to the first change once per layout
  const jumped = useRef<string>("");
  useEffect(() => {
    const key = `${layout}:${range}`;
    // embedded: the shared scroller belongs to all files, it must not jump to this one
    if (embed || range === "hunks" || jumped.current === key || starts.length === 0) return;
    jumped.current = key;
    const id = requestAnimationFrame(() => {
      const vh = handle.current?.viewH() ?? 600;
      handle.current?.scrollToY(Math.max(0, offsets[starts[0]] - vh / 4));
    });
    return () => cancelAnimationFrame(id);
  }, [layout, range, starts, offsets, embed]);

  // ---- comments: jump to one (from the comments drawer), drag "+" over lines to comment on a range
  useEffect(() => {
    // (a file that takes long to load still gets the jump, a stale request doesn't)
    if (!focus || Date.now() - focus.at > 20000) return;
    const idx = rows.findIndex(
      (r) => r.k === "note" && [...(r.old?.items ?? []), ...(r.new?.items ?? [])].some((it) => it.kind === "comment" && it.c.id === focus.id),
    );
    if (idx < 0) return;
    // after the all-files view scrolled to this file (parents' effects run after this one); the request is
    // consumed only once the scroll happened (clearing it first would re-run this effect and cancel the frame)
    const id = requestAnimationFrame(() => {
      const vh = handle.current?.viewH() ?? 600;
      handle.current?.scrollToY(Math.max(0, offsets[idx] - vh / 3));
      if (useReview.getState().focus === focus) useReview.setState({ focus: null });
    });
    return () => cancelAnimationFrame(id);
  }, [focus, rows, offsets]);

  const [drag, setDrag] = useState<{ h: number; side: ReviewSide; a: number; b: number } | null>(null);
  const dragRef = useRef(drag);
  dragRef.current = drag;
  const openEditor = (side: ReviewSide, start: number, end: number) => {
    if (!review) return;
    const lines = sideLines[side];
    // a comment keeps at most MAX_SNAP lines of code: a longer drag is cut there, so the range saved is the
    // range whose code is kept
    end = Math.min(end, start + MAX_SNAP - 1);
    const range = lines.filter((l) => l.no >= start && l.no <= end);
    if (!range.length) return;
    // a sensitive file (.env, keys …): no code in the editor, drafts or the comment
    const code = !isSensitiveComment({ path: target.path, oldPath: target.oldPath ?? null });
    useReview.getState().open({
      root: review.root,
      scope: review.scope,
      path: target.path,
      oldPath: target.oldPath ?? null,
      side,
      kind: side === "new" ? "new" : range.every((l) => l.type === "del") ? "del" : "old",
      start,
      end,
      snap: code ? range.map((l) => l.text) : [],
      before: code ? lines.filter((l) => l.no >= start - 3 && l.no < start).map((l) => l.text) : [],
      after: code ? lines.filter((l) => l.no > end && l.no <= end + 3).map((l) => l.text) : [],
    });
  };
  const openEditorRef = useRef(openEditor);
  openEditorRef.current = openEditor;
  const dragging = drag !== null;
  useEffect(() => {
    if (!dragging) return;
    // the range grows over lines of the same side of the same hunk of this file only
    const move = (e: globalThis.MouseEvent) => {
      const el = document.elementFromPoint(e.clientX, e.clientY)?.closest<HTMLElement>("[data-cl]");
      const p = el?.dataset.cl?.split("|");
      const d = dragRef.current;
      if (!p || !d || p[0] !== uid || Number(p[1]) !== d.h || p[2] !== d.side) return;
      const no = Number(p[3]);
      if (no !== d.b) setDrag({ ...d, b: no });
    };
    const up = () => {
      const d = dragRef.current;
      setDrag(null);
      if (d) openEditorRef.current(d.side, Math.min(d.a, d.b), Math.max(d.a, d.b));
    };
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
    return () => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
    };
  }, [dragging, uid]);
  const startDrag = (h: number, side: ReviewSide, no: number) => (e: MouseEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    setDrag({ h, side, a: no, b: no });
  };
  /** commented / being-commented state of a line of `side` */
  const lineMark = (side: ReviewSide, no: number | null): string => {
    if (no === null || !review) return "";
    const ed = placement.editing;
    const pending =
      (drag && drag.side === side && no >= Math.min(drag.a, drag.b) && no <= Math.max(drag.a, drag.b)) ||
      (ed && ed.side === side && no >= ed.start && no <= ed.end);
    return (pending ? " dv-cpending" : "") + (placement.marked.has(`${side}:${no}`) ? " dv-commented" : "");
  };
  const addBtn = (h: number, side: ReviewSide, no: number | null) =>
    review && no !== null ? (
      <button type="button" className="dv-cbtn" tabIndex={-1} title={tr("addComment")} aria-label={tr("addComment")} onMouseDown={startDrag(h, side, no)}>
        +
      </button>
    ) : null;
  const noteRow = (r: Extract<Row, { k: "note" }>, key: string, pane?: "old" | "new") => {
    const items = pane ? (pane === "old" ? r.old : r.new)?.items : [...(r.old?.items ?? []), ...(r.new?.items ?? [])];
    return (
      <div key={key} className={`dv-row dv-note-row${items?.length ? "" : " dv-note-empty"}`} style={{ height: noteHeight(r) }}>
        {items?.length ? <NoteThread id={pane ? `${r.id}:${pane}` : r.id} root={review?.root ?? root} items={items} onHeight={reportNoteH} /> : null}
      </div>
    );
  };

  // ---- highlighting
  const sides = useMemo(() => buildSides(file.hunks), [file]);
  const oldTok = useHighlighted(sides.oldLines, target.oldPath || target.path);
  const newTok = useHighlighted(sides.newLines, target.path);
  const tokensFor = (h: number, i: number, l: DiffLine) =>
    l.type === "del" ? oldTok?.[sides.oldPos[h][i]] ?? null : newTok?.[sides.newPos[h][i]] ?? null;

  const words = useMemo(() => file.hunks.map((h) => hunkWordRanges(h.lines)), [file]);

  // ---- widths
  const dims = useMemo(() => {
    let maxOld = 1;
    let maxNew = 1;
    let colsAll = 0;
    let colsOld = 0;
    let colsNew = 0;
    for (const h of file.hunks) {
      maxOld = Math.max(maxOld, h.oldStart + h.oldCount);
      maxNew = Math.max(maxNew, h.newStart + h.newCount);
      for (const l of h.lines) {
        const w = textWidth(l.text);
        if (w > colsAll) colsAll = w;
        if (l.type !== "add" && w > colsOld) colsOld = w;
        if (l.type !== "del" && w > colsNew) colsNew = w;
      }
    }
    const lnW = Math.max(String(maxOld).length, String(maxNew).length, 2) * chW + 14;
    return { lnW, colsAll, colsOld, colsNew };
  }, [file, chW]);

  // ---- line selection (hunk mode)
  const [sel, setSel] = useState<{ text: string; map: Map<number, Set<number>>; anchor: { h: number; i: number } | null }>({
    text,
    map: new Map(),
    anchor: null,
  });
  const selMap = sel.text === text ? sel.map : new Map<number, Set<number>>();
  const anchor = sel.text === text ? sel.anchor : null;
  selRef.current = selMap;
  const [busy, setBusy] = useState(false);
  // After a patch was applied, the rows still show the old diff until the re-fetch lands. Building another
  // patch from it would apply stale hunks (a double click could apply the same hunk twice), so all
  // hunk / line actions stay disabled until a diff fetched after the apply is shown.
  const [freshFrom, setFreshFrom] = useState(0);
  const stale = loadedSeq < freshFrom;
  const busyRef = useRef(false);

  const toggleLine = (h: number, i: number, shift: boolean) => {
    const lines = file.hunks[h].lines;
    if (lines[i].type === "ctx") return;
    const map = new Map(selMap);
    const set = new Set(map.get(h) ?? []);
    if (shift && anchor && anchor.h === h) {
      const [a, b] = anchor.i < i ? [anchor.i, i] : [i, anchor.i];
      for (let k = a; k <= b; k++) if (lines[k].type !== "ctx") set.add(k);
    } else if (set.has(i)) set.delete(i);
    else set.add(i);
    if (set.size) map.set(h, set);
    else map.delete(h);
    setSel({ text, map, anchor: { h, i } });
  };

  const hunkAction = async (h: number, action: "stage" | "unstage" | "discard") => {
    // busyRef: two clicks in the same frame both see busy === false in their closures
    if (busy || busyRef.current || stale) return;
    busyRef.current = true;
    const lines = selMap.get(h);
    const partial = !!lines && lines.size > 0;
    const untracked = target.source === "unstaged" && target.status === "?";
    setBusy(true);
    try {
      if (untracked && !partial) {
        let ok = false;
        if (action === "stage") ok = await stageFiles(root, [target.path]);
        else if (action === "discard") ok = await discardFiles(root, [{ path: target.path, status: "?" }]);
        if (ok) setFreshFrom(reload());
        return;
      }
      if (action === "discard") {
        const ok = await confirmDialog({
          title: partial ? t("discardLinesTitle") : t("discardHunkTitle"),
          message: partial ? t("discardLinesMsg", { n: lines!.size }) : t("discardHunkMsg"),
          okText: t("discardOk"),
          danger: true,
        });
        if (!ok) return;
      }
      const reverse = action !== "stage";
      const patch = buildPatch(file, [{ hunk: h, lines: partial ? lines : undefined }], reverse);
      if (!patch) {
        toast.info(t("nothingToApply"));
        return;
      }
      const opKey = partial
        ? ({ stage: "opStageLines", unstage: "opUnstageLines", discard: "opDiscardLines" } as const)
        : ({ stage: "opStageHunk", unstage: "opUnstageHunk", discard: "opDiscardHunk" } as const);
      const label = t(opKey[action]);
      const ok = await applyPatch(root, patch, action !== "discard", reverse, label);
      if (ok) {
        setFreshFrom(reload());
        setSel({ text, map: new Map(), anchor: null });
      }
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  // ---- render helpers
  const gutterClick = (h: number, i: number) => (e: MouseEvent) => {
    if (!staging) return;
    e.preventDefault();
    toggleLine(h, i, e.shiftKey);
  };

  const renderHunkRow = (h: number, key: string, side?: "old" | "new") => {
    const hunk = file.hunks[h];
    const title =
      side === "old"
        ? `@@ -${hunk.oldStart},${hunk.oldCount} @@`
        : side === "new"
          ? `@@ +${hunk.newStart},${hunk.newCount} @@ ${hunk.section}`
          : `@@ -${hunk.oldStart},${hunk.oldCount} +${hunk.newStart},${hunk.newCount} @@ ${hunk.section}`;
    const n = selMap.get(h)?.size ?? 0;
    const hunksView = range === "hunks";
    // split layout: the hunk header is drawn in both panes — expand on the left, actions on the right
    const actions = hunksView && side !== "old" && showActions && (staging || stagingDisabledReason);
    const hidden = hunksView && side !== "new" ? hiddenAbove(file.hunks, h) : 0;
    const dis = busy || stale || !staging;
    const tip = stagingDisabledReason ?? undefined;
    return (
      <div key={key} className={`dv-row dv-hunk-row${hunksView ? "" : " dv-sep"}`} style={{ height: hunksView ? HUNK_ROW_H : lineH }}>
        {hidden > 0 && (
          <button className="dv-expand" onClick={onExpand} title={t("expandTip", { n: hidden, step: EXPAND_STEP })} aria-label={t("expandTip", { n: hidden, step: EXPAND_STEP })}>
            <ChevronsUpDown size={14} />
            <span>{t("hiddenLines", { n: hidden })}</span>
          </button>
        )}
        <div className="dv-hunk-title">{title}</div>
        {actions && (
          <div className="dv-hunk-actions">
            {target.source === "unstaged" ? (
              <>
                <button className="btn btn-sm btn-danger-soft" disabled={dis} title={tip} onClick={() => hunkAction(h, "discard")}>
                  {n ? t("discardLines", { n }) : t("discardHunk")}
                </button>
                <button className="btn btn-sm btn-ok" disabled={dis} title={tip} onClick={() => hunkAction(h, "stage")}>
                  {n ? t("stageLines", { n }) : t("stageHunk")}
                </button>
              </>
            ) : (
              <button className="btn btn-sm btn-danger-soft" disabled={dis} title={tip} onClick={() => hunkAction(h, "unstage")}>
                {n ? t("unstageLines", { n }) : t("unstageHunk")}
              </button>
            )}
          </div>
        )}
      </div>
    );
  };

  const unifiedW = 2 * dims.lnW + 18 + dims.colsAll * chW + 32;
  // both split panes share one width so their scroll ranges match and columns stay aligned while synced
  const splitW = dims.lnW + 18 + Math.max(dims.colsOld, dims.colsNew) * chW + 32;

  return (
    <VirtualScroller
      offsets={offsets}
      count={rows.length}
      handle={handle}
      changes={embed ? undefined : changes}
      embed={embed}
      className={`dv-body dv-layout-${layout} dv-range-${range}${showWs ? " dv-showws" : ""}`}
    >
      {({ first, last, offsetY }) => {
        const slice = rows.slice(first, last);
        if (layout !== "split") {
          return (
            <div className={`dv-pane${allUnified ? " dv-allsel" : ""}`} ref={unifiedRef}>
              <div className="dv-pane-inner" style={{ minWidth: unifiedW, marginTop: offsetY }}>
                {slice.map((r, k) => {
                  const key = String(first + k);
                  if (r.k === "hunk") return renderHunkRow(r.h, key);
                  if (r.k === "note") return noteRow(r, key);
                  if (r.k !== "line") return null;
                  const l = file.hunks[r.h].lines[r.i];
                  const selected = !!selMap.get(r.h)?.has(r.i);
                  const selectable = staging && l.type !== "ctx";
                  // unified: deleted lines are commented on the old side, the others on the new side
                  const cside: ReviewSide = l.type === "del" ? "old" : "new";
                  const cno = cside === "old" ? l.oldNo : l.newNo;
                  const marks = lineMark(cside, cno) + (l.type === "ctx" ? lineMark("old", l.oldNo) : "");
                  return (
                    <div
                      key={key}
                      className={`dv-row dv-${l.type}${selected ? " dv-selected" : ""}${marks}`}
                      style={{ height: lineH }}
                      data-cl={review && cno !== null ? `${uid}|${r.h}|${cside}|${cno}` : undefined}
                    >
                      <div
                        className={`dv-gutter${selectable ? " dv-selectable" : ""}`}
                        onMouseDown={selectable ? gutterClick(r.h, r.i) : undefined}
                        title={selectable ? t("selectLineTip") : undefined}
                      >
                        <span className="dv-ln" style={{ width: dims.lnW }}>{l.oldNo ?? ""}</span>
                        <span className="dv-ln" style={{ width: dims.lnW }}>{l.newNo ?? ""}</span>
                        <span className="dv-mark">{l.type === "add" ? "+" : l.type === "del" ? "-" : ""}</span>
                        {addBtn(r.h, cside, cno)}
                      </div>
                      <div className="dv-code">
                        <Code
                          text={l.text}
                          tokens={tokensFor(r.h, r.i, l)}
                          range={words[r.h].get(r.i)}
                          wordClass={l.type === "add" ? "dv-word-add" : "dv-word-del"}
                          ws={showWs}
                        />
                        {l.noNewlineAtEnd && <NoEol />}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          );
        }
        const side = (which: "old" | "new") => (
          <div
            className={`dv-pane dv-pane-${which}${(which === "old" ? allOld : allNew) ? " dv-allsel" : ""}`}
            ref={which === "old" ? oldRef : newRef}
            onScroll={(e) => syncPaneScroll(e.currentTarget)}
          >
            <div className="dv-pane-inner" style={{ minWidth: splitW, marginTop: offsetY }}>
              {slice.map((r, k) => {
                const key = String(first + k);
                if (r.k === "hunk") return renderHunkRow(r.h, key, which);
                if (r.k === "note") return noteRow(r, key, which);
                if (r.k !== "pair") return null;
                const idx = which === "old" ? r.l : r.r;
                if (idx < 0) return <div key={key} className="dv-row dv-filler" style={{ height: lineH }} />;
                const l = file.hunks[r.h].lines[idx];
                const no = which === "old" ? l.oldNo : l.newNo;
                const selected = !!selMap.get(r.h)?.has(idx);
                const selectable = staging && l.type !== "ctx";
                return (
                  <div
                    key={key}
                    className={`dv-row dv-${l.type}${selected ? " dv-selected" : ""}${lineMark(which, no)}`}
                    style={{ height: lineH }}
                    data-cl={review && no !== null ? `${uid}|${r.h}|${which}|${no}` : undefined}
                  >
                    <div
                      className={`dv-gutter${selectable ? " dv-selectable" : ""}`}
                      onMouseDown={selectable ? gutterClick(r.h, idx) : undefined}
                      title={selectable ? t("selectLineTip") : undefined}
                    >
                      <span className="dv-ln" style={{ width: dims.lnW }}>{no ?? ""}</span>
                      <span className="dv-mark">{l.type === "add" ? "+" : l.type === "del" ? "-" : ""}</span>
                      {addBtn(r.h, which, no)}
                    </div>
                    <div className="dv-code">
                      <Code
                        text={l.text}
                        tokens={tokensFor(r.h, idx, l)}
                        range={words[r.h].get(idx)}
                        wordClass={l.type === "add" ? "dv-word-add" : "dv-word-del"}
                        ws={showWs}
                      />
                      {l.noNewlineAtEnd && <NoEol />}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        );
        return (
          <div className="dv-split">
            {side("old")}
            <div className="dv-split-divider" />
            {side("new")}
          </div>
        );
      }}
    </VirtualScroller>
  );
}

function NoEol() {
  return (
    <span className="dv-noeol" title={m.t("noEol")}>
      ⏎̸
    </span>
  );
}
