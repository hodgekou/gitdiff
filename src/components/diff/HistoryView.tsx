// "History": commits touching the file (left) and the selected commit's diff of it (right).
import { useEffect, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import { LoaderCircle } from "lucide-react";
import { git, errMsg, type HistoryEntry } from "../../api/git";
import type { DiffTarget } from "../../store/repo";
import type { DiffMode } from "../../store/settings";
import { avatarUrl } from "../../lib/avatar";
import { formatDate, relativeTime, shortSha } from "../../lib/format";
import { Splitter } from "../ui";
import DiffBody, { type DiffNav } from "./DiffBody";
import { useT } from "../../i18n";
import { m } from "../../i18n/locales/diff";

export default function HistoryView({
  root,
  target,
  mode,
  showWs,
  ignoreWs,
  navRef,
}: {
  root: string;
  target: DiffTarget;
  mode: DiffMode;
  showWs: boolean;
  ignoreWs: boolean;
  navRef: RefObject<DiffNav | null>;
}) {
  const t = useT(m);
  const path = target.status === "D" && target.oldPath ? target.oldPath : target.path;
  const [state, setState] = useState<{ path: string; list: HistoryEntry[] | null; error: string | null } | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [width, setWidth] = useState(320);
  const listRef = useRef<HTMLDivElement>(null);
  const dragBase = useRef<number | null>(null);

  useEffect(() => {
    let alive = true;
    git
      .fileHistory(root, path, 500, target.source === "commit" ? target.sha ?? null : null)
      .then((list) => {
        if (!alive) return;
        setState({ path, list, error: null });
        setSelected((cur) => (cur && list.some((e) => e.sha === cur) ? cur : (target.source === "commit" && list.some((e) => e.sha === target.sha) ? target.sha! : list[0]?.sha ?? null)));
      })
      .catch((e) => alive && setState({ path, list: null, error: errMsg(e) }));
    return () => {
      alive = false;
    };
  }, [root, path]); // eslint-disable-line react-hooks/exhaustive-deps -- target only seeds the first selection

  const cur = state && state.path === path ? state : null;
  if (!cur) {
    return (
      <div className="empty">
        <LoaderCircle size={18} className="spin" />
        &nbsp;{t("loading")}
      </div>
    );
  }
  if (cur.error || !cur.list) return <div className="dv-message dv-error">{t("historyFailed", { error: cur.error ?? "" })}</div>;
  if (cur.list.length === 0) return <div className="dv-message">{t("noHistory")}</div>;

  const list = cur.list;
  const idx = Math.max(0, list.findIndex((e) => e.sha === selected));
  const entry = list[idx];

  const onKey = (e: KeyboardEvent) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    if (e.altKey || e.metaKey || e.ctrlKey || e.shiftKey) return; // ⌥/Alt+↑↓ = previous / next change
    e.preventDefault();
    const n = Math.min(list.length - 1, Math.max(0, idx + (e.key === "ArrowDown" ? 1 : -1)));
    setSelected(list[n].sha);
    listRef.current?.children[n]?.scrollIntoView({ block: "nearest" });
  };

  const commitTarget: DiffTarget = {
    source: "commit",
    path: entry.path,
    oldPath: entry.oldPath,
    status: entry.status,
    sha: entry.sha,
    parent: entry.parents[0] ?? null,
  };

  return (
    <div className="dv-history">
      <div className="dv-history-list" style={{ width }} ref={listRef} tabIndex={0} onKeyDown={onKey}>
        {list.map((e) => (
          <div
            key={e.sha}
            className={`dv-history-item${e.sha === entry.sha ? " active" : ""}`}
            onClick={() => setSelected(e.sha)}
            title={`${e.subject}\n${e.author} <${e.email}>\n${formatDate(e.time)}\n${e.sha}`}
          >
            <img className="dv-avatar-lg" src={avatarUrl(e.email || e.author)} alt="" />
            <div className="dv-history-text">
              <div className="dv-history-subject ellipsis">{e.subject}</div>
              <div className="dv-history-meta ellipsis">
                <span>{e.author}</span>
                <span>{relativeTime(e.time)}</span>
                <span className="mono">{shortSha(e.sha)}</span>
                {e.status !== "M" && <span className={`st st-${e.status}`}>{e.status}</span>}
              </div>
            </div>
          </div>
        ))}
      </div>
      <Splitter
        dir="x"
        onDrag={(d) => {
          if (dragBase.current === null) dragBase.current = width;
          setWidth(Math.min(700, Math.max(200, dragBase.current + d)));
        }}
        onEnd={() => (dragBase.current = null)}
      />
      <div className="dv-history-diff">
        <div className="dv-history-head">
          <img className="dv-avatar" src={avatarUrl(entry.email || entry.author)} alt="" />
          <span className="dv-history-head-subject ellipsis">{entry.subject}</span>
          <span className="muted">{entry.author}</span>
          <span className="muted">{formatDate(entry.time)}</span>
          <span className="mono muted">{shortSha(entry.sha)}</span>
          {entry.oldPath && entry.oldPath !== entry.path && (
            <span className="muted ellipsis">
              {entry.oldPath} → {entry.path}
            </span>
          )}
        </div>
        <DiffBody root={root} target={commitTarget} mode={mode} showWs={showWs} ignoreWs={ignoreWs} staging={false} navRef={navRef} />
      </div>
    </div>
  );
}
