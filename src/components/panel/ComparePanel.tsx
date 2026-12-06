// Right-hand panel while two tags are compared (store/compare.ts): the commits between them and the
// changed files; a file opens in the regular, read-only DiffView (Zen mode included).
import { useMemo, useState } from "react";
import { AlertTriangle, ArrowRight, ChevronDown, ChevronRight, Folder, LoaderCircle, RefreshCw, Tag } from "lucide-react";
import type { PrFileChange } from "../../api/pr";
import { relativeTime, splitPath } from "../../lib/format";
import { useRepos } from "../../store/repo";
import { useSettings } from "../../store/settings";
import { compareFileTarget, useCompareStore } from "../../store/compare";
import { entryKey, usePublishDiffList, type DiffList } from "../../store/diffList";
import { dirGroupOrder } from "../../lib/tree";
import { useT } from "../../i18n";
import { m } from "../../i18n/locales/compare";
import { m as panelM } from "../../i18n/locales/panel";
import "../../styles/pr.css";
import "../../styles/compare.css";

export default function ComparePanel({ root, base, head }: { root: string; base: string; head: string }) {
  const t = useT(m);
  const tp = useT(panelM);
  const [commitsOpen, setCommitsOpen] = useState(false);
  const listMode = useSettings((s) => s.fileListMode);
  const setSettings = useSettings((s) => s.set);
  const cmp = useCompareStore((s) => s.byRepo[root]);
  const reload = useCompareStore((s) => s.reload);
  const openFile = useCompareStore((s) => s.openFile);
  const activeFile = useRepos((s) => {
    const c = s.repos[root]?.center;
    return c?.kind === "diff" ? c.target.path : null;
  });

  const current = cmp && cmp.base === base && cmp.head === head ? cmp : null;
  const data = current?.data ?? null;
  const files = data?.files ?? [];

  const treeGroups = useMemo(() => {
    if (listMode !== "tree") return null;
    const map = new Map<string, PrFileChange[]>();
    for (const f of files) {
      const key = splitPath(f.path)[0].replace(/\/$/, "") || "/";
      map.set(key, [...(map.get(key) ?? []), f]);
    }
    return [...map.entries()].sort(([a], [b]) => a.localeCompare(b));
  }, [listMode, files]);

  // the diff view's "All files" mode shows exactly what this panel lists, in the same order
  const published = useMemo<DiffList | null>(() => {
    if (!data) return null;
    const ordered = listMode === "tree" ? dirGroupOrder(files, (f) => f.path) : files;
    return {
      key: `compare:${base}:${head}:${data.baseSha}:${data.headSha}`,
      title: `${base} → ${head}`,
      entries: ordered.map((f) => ({ key: entryKey("commit", f.path), group: "commit" as const, target: compareFileTarget(data, f) })),
    };
  }, [data, files, listMode, base, head]);
  usePublishDiffList(root, published);

  if (!data) {
    return (
      <div className="pr-panel-loading">
        {current?.error ? (
          <>
            <div className="pr-panel-loading-sub">{t("failed", { error: current.error })}</div>
            <button className="pr-bar-btn" onClick={() => void reload(root)}>
              <RefreshCw size={12} />
              <span>{t("retry")}</span>
            </button>
          </>
        ) : (
          <>
            <LoaderCircle size={18} className="spin" />
            <div className="pr-panel-loading-title">{t("loading")}</div>
            <div className="pr-panel-loading-sub">{t("loadingSub", { base, head })}</div>
          </>
        )}
      </div>
    );
  }

  const add = files.reduce((a, f) => a + f.additions, 0);
  const del = files.reduce((a, f) => a + f.deletions, 0);
  const loading = !!current?.loading;

  const fileRow = (f: PrFileChange, tree: boolean) => {
    const [dir, name] = splitPath(f.path);
    return (
      <div
        key={f.path}
        className={`pr-file-row${tree ? " tree" : ""}${activeFile === f.path ? " selected" : ""}`}
        title={f.oldPath ? `${f.oldPath} → ${f.path}` : f.path}
        onClick={() => openFile(root, f)}
      >
        <span className={`st st-${f.status}`}>{f.status}</span>
        <span className="pr-file-path">
          {!tree && dir && <span className="pr-file-dir">{dir}</span>}
          {name}
        </span>
        <span className="pr-add">+{f.additions}</span>
        <span className="pr-del">−{f.deletions}</span>
      </div>
    );
  };

  return (
    <div className="pr-panel cmp-panel">
      <div className="pr-panel-head">
        <Tag size={14} className="cmp-icon" aria-hidden />
        <span className="cmp-range ellipsis" title={`${data.base} (${data.baseSha.slice(0, 7)}) → ${data.head} (${data.headSha.slice(0, 7)})`}>
          <b>{data.base}</b>
          <ArrowRight size={12} aria-hidden />
          <b>{data.head}</b>
        </span>
        <span className="cmp-ro">{t("readOnly")}</span>
        <span className="spacer" />
        <button
          className="icon-btn"
          style={{ width: 24, height: 24 }}
          title={t("refresh")}
          aria-label={t("refresh")}
          disabled={loading}
          onClick={() => void reload(root)}
        >
          <RefreshCw size={13} className={loading ? "spin" : undefined} />
        </button>
      </div>

      {current?.error && (
        <div className="cmp-warn cmp-error" role="alert" title={current.error}>
          <AlertTriangle size={13} aria-hidden />
          <span className="ellipsis">{t("reloadFailed")}</span>
          <span className="spacer" />
          <button className="cmp-link" disabled={loading} onClick={() => void reload(root)}>
            {t("retry")}
          </button>
        </div>
      )}

      {data.fetchError && current?.remote && (
        <div className="cmp-warn" title={data.fetchError}>
          <AlertTriangle size={13} aria-hidden />
          <span className="ellipsis">{t("fetchFailed", { remote: current.remote })}</span>
        </div>
      )}

      <div className="cmp-commits">
        <button className="cmp-commits-head" aria-expanded={commitsOpen} onClick={() => setCommitsOpen((v) => !v)}>
          {commitsOpen ? <ChevronDown size={13} aria-hidden /> : <ChevronRight size={13} aria-hidden />}
          <span>
            {data.commits.length < data.totalCommits
              ? t("commitsCapped", { shown: data.commits.length, n: data.totalCommits })
              : t("commits", { n: data.totalCommits })}
          </span>
        </button>
        {commitsOpen && (
          <div className="cmp-commit-list">
            {data.commits.length === 0 ? (
              <div className="cmp-empty">{t("noCommits", { base: data.base, head: data.head })}</div>
            ) : (
              data.commits.map((c) => (
                <div key={c.sha} className="cmp-commit" title={`${c.sha}\n${c.author} <${c.email}>\n${c.subject}`}>
                  <span className="cmp-sha">{c.sha.slice(0, 7)}</span>
                  <span className="cmp-subject ellipsis">{c.subject}</span>
                  <span className="cmp-time">{relativeTime(c.time)}</span>
                </div>
              ))
            )}
          </div>
        )}
      </div>

      <div className="pr-list-bar">
        <b>{t("filesChanged", { n: files.length })}</b>
        <span className="pr-add">+{add}</span>
        <span className="pr-del">−{del}</span>
        <span className="spacer" />
        <div className="seg">
          <button
            className={listMode === "path" ? "active" : ""}
            style={{ height: 22, padding: "0 7px", fontSize: 11 }}
            onClick={() => setSettings({ fileListMode: "path" })}
          >
            {tp("modePath")}
          </button>
          <button
            className={listMode === "tree" ? "active" : ""}
            style={{ height: 22, padding: "0 7px", fontSize: 11 }}
            onClick={() => setSettings({ fileListMode: "tree" })}
          >
            {tp("modeTree")}
          </button>
        </div>
      </div>

      <div className="pr-files">
        {files.length === 0 ? (
          <div className="cmp-empty">{t("noFiles")}</div>
        ) : treeGroups ? (
          treeGroups.map(([dir, group]) => (
            <div key={dir}>
              <div className="pr-dir-row">
                <Folder size={13} />
                <span className="ellipsis">{dir}</span>
              </div>
              {group.map((f) => fileRow(f, true))}
            </div>
          ))
        ) : (
          files.map((f) => fileRow(f, false))
        )}
      </div>
    </div>
  );
}
