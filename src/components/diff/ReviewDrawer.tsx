// The comments drawer ("修改意见"): the worktree's line comments of the current scope (or all of them),
// a preview of the Markdown that is copied for an AI, copy, and delete.
import { useEffect, useMemo, useRef } from "react";
import { X } from "lucide-react";
import { rootKey, scopeKey, scopeLabel, sortComments, whereText, type ReviewComment } from "../../lib/review";
import { copyReview, reviewText, useReview, useRootComments } from "../../store/review";
import { confirmDialog } from "../ui";
import { useT } from "../../i18n";
import { m } from "../../i18n/locales/review";
import { m as dm } from "../../i18n/locales/diff";

export default function ReviewDrawer({
  root,
  scopes,
  onJump,
}: {
  root: string;
  /** scope keys of what the diff view shows now (in list order) */
  scopes: readonly string[];
  onJump: (c: ReviewComment) => void;
}) {
  const t = useT(m);
  const open = useReview((s) => s.drawerOpen);
  const listAll = useReview((s) => s.listAll);
  const withCode = useReview((s) => s.withCode);
  const failed = useReview((s) => s.failed);
  const setOpts = useReview((s) => s.set);
  const setDrawer = useReview((s) => s.setDrawer);
  const comments = useRootComments(root);
  const inScope = useMemo(() => comments.filter((c) => scopes.includes(scopeKey(c.scope))), [comments, scopes]);
  const shown = useMemo(() => sortComments(listAll ? comments : inScope, scopes), [listAll, comments, inScope, scopes]);
  // the comments a copy failed to put on the clipboard (only for the worktree it came from), as they are now:
  // a deleted one is gone from the text, an edited one shows its new text
  const failedHere = useMemo(() => {
    if (!failed || rootKey(failed.root) !== rootKey(root)) return null;
    const ids = new Set(failed.ids);
    const list = comments.filter((c) => ids.has(c.id));
    return list.length ? reviewText(root, list, failed.scopeOrder) : null;
  }, [failed, root, comments, withCode]);
  // the diff shows something else now: the failed copy is no longer what the drawer is about
  const scopesKey = scopes.join("\n");
  const firstScopes = useRef(scopesKey);
  useEffect(() => {
    if (firstScopes.current === scopesKey) return;
    firstScopes.current = scopesKey;
    if (useReview.getState().failed) setOpts({ failed: null });
  }, [scopesKey, setOpts]);
  const text = useMemo(() => (open ? (failedHere ?? reviewText(root, shown, scopes)) : ""), [open, failedHere, root, shown, scopes, withCode]);
  const pre = useRef<HTMLPreElement>(null);

  // copying failed: show the text selected, ready for ⌘C
  useEffect(() => {
    if (!failedHere || !pre.current) return;
    const r = document.createRange();
    r.selectNodeContents(pre.current);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(r);
    pre.current.scrollIntoView({ block: "nearest" });
  }, [failedHere]);

  if (!open) return null;

  const del = async () => {
    const ok = await confirmDialog({ title: t("deleteTitle"), message: t("deleteConfirm", { n: shown.length }), okText: t("deleteOk"), danger: true });
    if (ok) useReview.getState().remove(root, shown.map((c) => c.id));
  };

  let lastGroup = "";
  return (
    <aside className="rv-drawer" aria-label={t("drawerTitle")}>
      <div className="rv-head">
        <span className="rv-title">{t("drawerTitle")}</span>
        {comments.length > 0 && <span className="muted">{t("drawerCount", { n: comments.length })}</span>}
        <span className="spacer" />
        <button className="icon-btn" aria-label={dm.t("close")} title={`${dm.t("close")} (Esc)`} onClick={() => setDrawer(false)}>
          <X size={16} />
        </button>
      </div>
      <div className="rv-note">{t("drawerNote")}</div>
      <div className="rv-seg">
        <div className="seg dv-seg" role="group">
          <button className={!listAll ? "active" : ""} aria-pressed={!listAll} onClick={() => setOpts({ listAll: false, failed: null })}>
            {t("scopeCurrent")} <span className="muted">{inScope.length}</span>
          </button>
          <button className={listAll ? "active" : ""} aria-pressed={listAll} onClick={() => setOpts({ listAll: true, failed: null })}>
            {t("scopeAll")} <span className="muted">{comments.length}</span>
          </button>
        </div>
      </div>
      <div className="rv-list">
        {shown.length === 0 ? (
          <div className="rv-empty">{comments.length ? t("emptyCurrent", { n: comments.length }) : t("emptyAll")}</div>
        ) : (
          shown.map((c) => {
            const g = scopeKey(c.scope) + "\0" + c.path;
            const head =
              g !== lastGroup ? (
                <div className="rv-file">
                  <span className="ellipsis">{c.path}</span>
                  <span className="rv-scope">{scopeLabel(c.scope)}</span>
                </div>
              ) : null;
            lastGroup = g;
            const other = !scopes.includes(scopeKey(c.scope));
            return (
              <div key={c.id}>
                {head}
                <button className="rv-item" onClick={() => onJump(c)}>
                  <span className="rv-where">
                    {whereText(c)}
                    {other && ` · ${t("otherScope")}`}
                  </span>
                  <span className="rv-body">{c.body}</span>
                </button>
              </div>
            );
          })
        )}
      </div>
      <div className="rv-foot">
        <details open={!!failedHere || undefined}>
          <summary>{t("preview")}</summary>
          <pre className="rv-preview" ref={pre}>
            {text}
          </pre>
        </details>
        <label className="rv-opt">
          <input type="checkbox" checked={withCode} onChange={(e) => setOpts({ withCode: e.target.checked, failed: null })} />
          {t("withCode")}
        </label>
        <div className="rv-acts">
          <button className="btn btn-primary btn-sm" disabled={!shown.length} onClick={() => void copyReview(root, shown, scopes)}>
            {shown.length ? t("copyN", { n: shown.length }) : t("copyNone")}
          </button>
          <span className="spacer" />
          <button className="btn btn-sm" disabled={!shown.length} onClick={() => void del()}>
            {t("deleteThese")}
          </button>
        </div>
      </div>
    </aside>
  );
}
