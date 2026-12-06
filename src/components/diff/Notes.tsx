// Line comments inside the diff rows: saved comments, unsaved drafts and the editor, shown below the
// lines they are about (DiffBody renders them as rows of measured height).
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { Pencil } from "lucide-react";
import { MAX_BODY, rootKey, scopeLabel, whereText, type ReviewComment } from "../../lib/review";
import { relativeTime } from "../../lib/format";
import { copyReview, draftKey, liveText, useReview, type ReviewDraft, type ReviewEditor } from "../../store/review";
import { formatKeys } from "../shortcuts";
import { useT } from "../../i18n";
import { m } from "../../i18n/locales/review";

export type NoteItem =
  /** `lost`: no place in the lines shown — the code moved / changed, or the lines are not shown (context) */
  | { kind: "comment"; c: ReviewComment; lost?: "moved" | "hidden" }
  | { kind: "draft"; d: ReviewDraft; key: string }
  | { kind: "editor"; e: ReviewEditor };

/** Measured heights of comment rows, by row id. */
export function useNoteHeight() {
  const [heights, setHeights] = useState<Record<string, number>>({});
  const report = useCallback((id: string, px: number) => setHeights((h) => (h[id] === px ? h : { ...h, [id]: px })), []);
  return [heights, report] as const;
}

/** Height to assume before a comment row was measured. */
export function estimateNote(items: readonly NoteItem[]): number {
  let h = 18;
  for (const it of items) {
    if (it.kind === "editor") h += 156;
    else if (it.kind === "draft") h += 40;
    else h += 58 + Math.min(10, Math.ceil(it.c.body.length / 90)) * 20 + (it.lost === "moved" ? 24 + 18 * Math.min(it.c.snap.length, 8) : 0);
  }
  return h;
}

const editComment = (root: string, c: ReviewComment) =>
  useReview.getState().open({
    root,
    scope: c.scope,
    path: c.path,
    oldPath: c.oldPath,
    side: c.side,
    kind: c.kind,
    start: c.start,
    end: c.end,
    snap: c.snap,
    before: c.before,
    after: c.after,
    id: c.id,
  });

/** All items of one comment row (one pane), measured. */
export function NoteThread({ id, root, items, onHeight }: { id: string; root: string; items: readonly NoteItem[]; onHeight: (id: string, px: number) => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const report = () => onHeight(id, Math.ceil(el.getBoundingClientRect().height));
    report();
    const ro = new ResizeObserver(report);
    ro.observe(el);
    return () => ro.disconnect();
  }, [id, onHeight]);
  return (
    <div className="dv-note" ref={ref}>
      {items.map((it) =>
        it.kind === "comment" ? (
          <NoteCard key={it.c.id} root={root} c={it.c} lost={it.lost} />
        ) : it.kind === "draft" ? (
          <DraftPill key={it.key} d={it.d} />
        ) : (
          <NoteEditor key={draftKey(it.e)} e={it.e} />
        ),
      )}
    </div>
  );
}

function NoteCard({ root, c, lost }: { root: string; c: ReviewComment; lost?: "moved" | "hidden" }) {
  const t = useT(m);
  return (
    <div className={`dv-ncard${lost ? " dv-ncard-lost" : ""}`}>
      <div className="dv-nmeta">
        <b>{whereText(c)}</b>
        {lost && (
          <span className="dv-nlost" title={t(lost === "moved" ? "unplacedTip" : "hiddenTip")}>
            {t(lost === "moved" ? "unplaced" : "hiddenHere")}
          </span>
        )}
        <span>{relativeTime(Math.floor(c.created / 1000))}</span>
        <span className="dv-nacts">
          <button onClick={() => void copyReview(root, [c])}>{t("copy")}</button>
          <button onClick={() => editComment(root, c)}>{t("edit")}</button>
          <button onClick={() => useReview.getState().remove(root, [c.id])}>{t("delete")}</button>
        </span>
      </div>
      <div className="dv-nbody">{c.body}</div>
      {lost === "moved" && (
        <>
          <pre className="dv-nsnap">
            {t("savedCode")}
            {"\n"}
            {c.snap.join("\n")}
          </pre>
          <div className="dv-nhint">{t("unplacedHint")}</div>
        </>
      )}
    </div>
  );
}

function DraftPill({ d }: { d: ReviewDraft }) {
  const t = useT(m);
  const text = d.text.trim().replace(/\s+/g, " ");
  return (
    <div className="dv-ndraft">
      <Pencil size={13} />
      <span className="dv-ndraft-label">{t(d.editor.id ? "draftEdit" : "draftNew")}</span>
      <span className="dv-ndraft-text">{text}</span>
      <button className="btn btn-sm" onClick={() => useReview.getState().open(d.editor)}>
        {t("resume")}
      </button>
    </div>
  );
}

/** The editor that was focused last: rendering it again (scrolled back into view) must not steal focus. */
let focusedEditor: string | null = null;

function NoteEditor({ e }: { e: ReviewEditor }) {
  const t = useT(m);
  const key = draftKey(e);
  const [initial] = useState(() => {
    const st = useReview.getState();
    const draft = st.drafts[key]?.text;
    const body = e.id ? (st.byRoot[rootKey(e.root)] ?? []).find((c) => c.id === e.id)?.body : undefined;
    const live = liveText.get(key);
    return { text: live ?? draft ?? body ?? "", restored: live === undefined && draft !== undefined };
  });
  const ta = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const el = ta.current;
    if (!el || focusedEditor === key) return;
    focusedEditor = key;
    el.focus({ preventScroll: true });
    el.setSelectionRange(el.value.length, el.value.length);
  }, [key]);
  useEffect(() => () => {
    // closed (not just scrolled away): the next editor of the same range focuses again
    if (!useReview.getState().editor && focusedEditor === key) focusedEditor = null;
  }, [key]);

  const save = () => useReview.getState().save(ta.current?.value ?? "");
  const onKey = (ev: KeyboardEvent<HTMLTextAreaElement>) => {
    if (ev.nativeEvent.isComposing || ev.keyCode === 229) return;
    if (ev.key === "Enter" && (ev.metaKey || ev.ctrlKey)) {
      ev.preventDefault();
      save();
    } else if (ev.key === "Escape") {
      // only the editor closes (keeping the text): not the diff, not Zen mode
      ev.preventDefault();
      ev.stopPropagation();
      useReview.getState().close(ta.current?.value ?? "");
    }
  };
  return (
    <div className="dv-neditor">
      <div className="dv-nmeta dv-nmeta-editor">
        {t("editorMeta", { path: e.path, scope: scopeLabel(e.scope), where: whereText(e) })}
        {initial.restored && ` · ${t("draftRestored")}`}
      </div>
      <textarea
        ref={ta}
        className="dv-ntext"
        maxLength={MAX_BODY}
        defaultValue={initial.text}
        placeholder={t("placeholder")}
        onChange={(ev) => liveText.set(key, ev.target.value)}
        onKeyDown={onKey}
        spellCheck={false}
      />
      <div className="dv-nfoot">
        <span className="dv-nkeys">
          {t("saveHint", { keys: formatKeys(["mod", "Enter"]) })}　{t("escHint")}
        </span>
        <span className="spacer" />
        <button className="btn btn-sm" onClick={() => useReview.getState().close("")}>
          {t("discard")}
        </button>
        <button className="btn btn-sm btn-primary" onClick={save}>
          {t("save")}
        </button>
      </div>
    </div>
  );
}
