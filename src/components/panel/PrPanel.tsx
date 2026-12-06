// Right-hand panel for a selected Pull Request: viewed progress, dynamic File Type Filter
// (with Global/Project Settings button), Path/Tree toggle, and filtered file list.
import { useMemo, useState } from "react";
import {
  Check,
  ChevronDown,
  ChevronRight,
  Eye,
  Filter,
  Folder,
  LoaderCircle,
  RefreshCw,
  Settings,
} from "lucide-react";
import { analyzePrFiles, cycleChip, isFilterActive, matchesPrFilter, type PrFilterState } from "../../lib/prFilter";
import { splitPath } from "../../lib/format";
import { useRepos } from "../../store/repo";
import { useSettings } from "../../store/settings";
import { prFileDiffTarget, usePrStore } from "../../store/pr";
import { entryKey, usePublishDiffList, type DiffList } from "../../store/diffList";
import { dirGroupOrder } from "../../lib/tree";
import PrFilterSettingsDialog from "./PrFilterSettingsDialog";
import RoleChips from "./RoleChips";
import { useT } from "../../i18n";
import { m } from "../../i18n/locales/pr";
import "../../styles/pr.css";

export default function PrPanel({ root, number }: { root: string; number: number }) {
  const t = useT(m);
  const [fltOpen, setFltOpen] = useState(true);
  const [hideViewed, setHideViewed] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);

  const listMode = useSettings((s) => s.fileListMode);
  const setSettings = useSettings((s) => s.set);
  const globalCfg = useSettings((s) => s.prFilterGlobal);
  const projectCfg = useSettings((s) => s.prFilterProjects[root]);
  const activeCfg = projectCfg ?? globalCfg;
  const isProject = !!projectCfg;

  const repoPr = usePrStore((s) => s.byRepo[root]);
  const fetchPr = usePrStore((s) => s.fetchPr);
  const setFilter = usePrStore((s) => s.setFilter);
  const resetFilter = usePrStore((s) => s.resetFilter);
  const toggleViewed = usePrStore((s) => s.toggleViewed);
  const openPrFile = usePrStore((s) => s.openPrFile);

  const activeFile = useRepos((s) => {
    const c = s.repos[root]?.center;
    return c?.kind === "diff" ? c.target.path : null;
  });

  const pr = repoPr?.prs.find((p) => p.number === number) ?? null;
  const diff = repoPr?.diffs[number] ?? null;
  const fetching = !!repoPr?.fetching[number];
  const fetchError = repoPr?.fetchError[number] ?? null;
  const commitScope = repoPr?.commitScope[number] ?? null;
  const filterState: PrFilterState = repoPr?.filters[number] ?? { role: {}, ext: {}, glob: "" };
  const viewed = repoPr?.viewed ?? {};

  const scopedFiles = useMemo(() => {
    if (!diff) return [];
    if (commitScope) return repoPr?.commitFiles[commitScope] ?? diff.files;
    return diff.files;
  }, [diff, commitScope, repoPr?.commitFiles]);

  const summary = useMemo(
    () => analyzePrFiles(scopedFiles.map((f) => f.path), activeCfg.rules),
    [scopedFiles, activeCfg.rules],
  );

  const visibleFiles = useMemo(
    () =>
      scopedFiles.filter((f) => {
        if (!matchesPrFilter(f.path, filterState, activeCfg.rules)) return false;
        if (hideViewed && viewed[`${number}\0${f.path}`] && f.path !== activeFile) return false;
        return true;
      }),
    [scopedFiles, filterState, activeCfg.rules, hideViewed, viewed, number, activeFile],
  );

  const treeGroups = useMemo(() => {
    if (listMode !== "tree") return null;
    const map = new Map<string, typeof visibleFiles>();
    for (const f of visibleFiles) {
      const [dir] = splitPath(f.path);
      const key = dir.replace(/\/$/, "") || "/";
      const arr = map.get(key) ?? [];
      arr.push(f);
      map.set(key, arr);
    }
    return [...map.entries()].sort(([a], [b]) => a.localeCompare(b));
  }, [listMode, visibleFiles]);

  // the diff view's "All files" mode shows what this list shows (hidden viewed files stay hidden there,
  // also the open one), in the same order
  const published = useMemo<DiffList | null>(() => {
    if (!diff) return null;
    const files = scopedFiles.filter(
      (f) => matchesPrFilter(f.path, filterState, activeCfg.rules) && !(hideViewed && viewed[`${number}\0${f.path}`]),
    );
    const ordered = listMode === "tree" ? dirGroupOrder(files, (f) => f.path) : files;
    return {
      key: `pr:${number}:${commitScope ?? ""}:${diff.headSha}`,
      title: `PR #${number}`,
      entries: ordered.map((f) => ({
        key: entryKey("commit", f.path),
        group: "commit" as const,
        target: prFileDiffTarget(diff, f, commitScope),
        pr: number,
        viewed: !!viewed[`${number}\0${f.path}`],
      })),
    };
  }, [diff, scopedFiles, filterState, activeCfg.rules, hideViewed, viewed, number, listMode, commitScope]);
  usePublishDiffList(root, published);

  if (fetching && !diff) {
    return (
      <div className="pr-panel-loading">
        <LoaderCircle size={18} className="spin" />
        <div className="pr-panel-loading-title">{t("fetchingFromRemote")}</div>
        <div className="pr-panel-loading-sub">{t("fetchingPr", { n: number })}</div>
      </div>
    );
  }
  if (fetchError && !diff) {
    return (
      <div className="pr-panel-loading">
        <div className="pr-panel-loading-sub">{t("fetchFailed", { error: fetchError })}</div>
        {pr && (
          <button className="pr-bar-btn" onClick={() => void fetchPr(root, pr)}>
            <RefreshCw size={12} />
            <span>{t("retryFetch")}</span>
          </button>
        )}
      </div>
    );
  }
  if (!diff) {
    return (
      <div className="pr-panel-loading">
        <LoaderCircle size={18} className="spin" />
        <div className="pr-panel-loading-title">{t("fetchingFromRemote")}</div>
        <div className="pr-panel-loading-sub">{t("fetchingPr", { n: number })}</div>
      </div>
    );
  }

  const totalAdd = diff.files.reduce((a, f) => a + f.additions, 0);
  const totalDel = diff.files.reduce((a, f) => a + f.deletions, 0);
  const visAdd = visibleFiles.reduce((a, f) => a + f.additions, 0);
  const visDel = visibleFiles.reduce((a, f) => a + f.deletions, 0);
  const viewedCount = diff.files.filter((f) => viewed[`${number}\0${f.path}`]).length;
  const active = isFilterActive(filterState);

  const applyPreset = (kind: "all" | "noise" | "source" | "test") => {
    if (kind === "all") setFilter(root, number, { role: {}, ext: {}, glob: "" });
    else if (kind === "noise") setFilter(root, number, { role: { test: -1, mock: -1, generated: -1 }, ext: {}, glob: "" });
    else if (kind === "source") setFilter(root, number, { role: { source: 1 }, ext: {}, glob: "" });
    else setFilter(root, number, { role: { test: 1 }, ext: {}, glob: "" });
  };

  const activePreset = !active
    ? "all"
    : !filterState.glob &&
        Object.keys(filterState.ext).length === 0 &&
        Object.keys(filterState.role).length === 3 &&
        filterState.role.test === -1 &&
        filterState.role.mock === -1 &&
        filterState.role.generated === -1
      ? "noise"
      : !filterState.glob &&
          Object.keys(filterState.ext).length === 0 &&
          Object.keys(filterState.role).length === 1 &&
          filterState.role.source === 1
        ? "source"
        : !filterState.glob &&
            Object.keys(filterState.ext).length === 0 &&
            Object.keys(filterState.role).length === 1 &&
            filterState.role.test === 1
          ? "test"
          : "";

  const renderFileRow = (f: (typeof visibleFiles)[number], tree: boolean) => {
    const isViewed = !!viewed[`${number}\0${f.path}`];
    const [dir, name] = splitPath(f.path);
    return (
      <div
        key={f.path}
        className={`pr-file-row${tree ? " tree" : ""}${activeFile === f.path ? " selected" : ""}${isViewed ? " viewed" : ""}`}
        title={f.oldPath ? `${f.oldPath} → ${f.path}` : f.path}
        onClick={() => openPrFile(root, number, f)}
      >
        <span className={`st st-${f.status}`}>{f.status}</span>
        <span className="pr-file-path">
          {!tree && dir && <span className="pr-file-dir">{dir}</span>}
          {name}
        </span>
        <span className="pr-add">+{f.additions}</span>
        <span className="pr-del">−{f.deletions}</span>
        <input
          type="checkbox"
          checked={isViewed}
          title={t("markViewed")}
          onClick={(e) => e.stopPropagation()}
          onChange={() => toggleViewed(root, number, f.path)}
        />
      </div>
    );
  };

  return (
    <div className="pr-panel">
      <div className="pr-panel-head">
        <b>{t("filesChanged", { n: scopedFiles.length })}</b>
        <span className="pr-num-tag">#{number}</span>
        <span className="spacer" />
        <span className="pr-add">+{totalAdd}</span>
        <span className="pr-del">−{totalDel}</span>
      </div>

      <div className="pr-prog">
        <span>{t("viewedProgress", { done: viewedCount, total: diff.files.length })}</span>
        <div className="pr-prog-bar">
          <i style={{ width: diff.files.length ? `${(viewedCount / diff.files.length) * 100}%` : "0%" }} />
        </div>
      </div>

      <div className="pr-flt">
        <div className="pr-flt-head" onClick={() => setFltOpen((v) => !v)}>
          <Filter size={12} />
          <span>{t("filterTitle")}</span>
          <span
            className={`pr-scope-badge${isProject ? " project" : ""}`}
            title={t(isProject ? "scopeProjectTip" : "scopeGlobalTip")}
          >
            {t(isProject ? "scopeProject" : "scopeGlobal")}
          </span>
          <span className="spacer" />
          {active && (
            <button
              className="pr-flt-reset"
              onClick={(e) => {
                e.stopPropagation();
                resetFilter(root, number);
              }}
            >
              {t("resetFilter")}
            </button>
          )}
          <button
            className="icon-btn"
            style={{ width: 22, height: 22 }}
            title={t("filterSettingsTip")}
            aria-label={t("filterSettingsTip")}
            onClick={(e) => {
              e.stopPropagation();
              setSettingsOpen(true);
            }}
          >
            <Settings size={13} />
          </button>
          {fltOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        </div>

        {fltOpen && (
          <div className="pr-flt-body">
            <div className="pr-presets">
              <button className={activePreset === "all" ? "active" : ""} onClick={() => applyPreset("all")}>
                {t("presetAll")}
              </button>
              <button className={activePreset === "noise" ? "active" : ""} onClick={() => applyPreset("noise")}>
                {t("presetNoNoise")}
              </button>
              <button className={activePreset === "source" ? "active" : ""} onClick={() => applyPreset("source")}>
                {t("presetSource")}
              </button>
              <button className={activePreset === "test" ? "active" : ""} onClick={() => applyPreset("test")}>
                {t("presetTests")}
              </button>
            </div>

            <div className="pr-flt-label">{t("roleHeading")}</div>
            <RoleChips
              counts={summary.roleCounts}
              state={filterState.role}
              onChange={(role) => setFilter(root, number, { ...filterState, role })}
            />

            <div className="pr-flt-label">{t("extHeading")}</div>
            <div className="pr-chips">
              {summary.extCounts.map(({ ext, count }) => {
                const st = filterState.ext[ext];
                return (
                  <button
                    key={ext}
                    className={`pr-chip${st === 1 ? " inc" : st === -1 ? " exc" : ""}`}
                    onClick={() =>
                      setFilter(root, number, { ...filterState, ext: cycleChip(filterState.ext, ext) })
                    }
                  >
                    {st === 1 && <Check size={11} />}
                    {st === -1 && <span>⊘</span>}
                    <span>{ext.startsWith(".") ? `*${ext}` : ext}</span>
                    <span className="pr-chip-cnt">{count}</span>
                  </button>
                );
              })}
            </div>

            <input
              className="pr-glob"
              value={filterState.glob}
              placeholder={t("globPlaceholder")}
              onChange={(e) => setFilter(root, number, { ...filterState, glob: e.target.value })}
            />
            <div className="pr-flt-tip">{t("filterTip")}</div>
          </div>
        )}
      </div>

      <div className="pr-list-bar">
        <span>
          <b>{visibleFiles.length}</b>/{scopedFiles.length}
        </span>
        <span className="pr-add">+{visAdd}</span>
        <span className="pr-del">−{visDel}</span>
        <span className="spacer" />
        <button
          className={`icon-btn${hideViewed ? " active" : ""}`}
          style={{ width: 22, height: 22, color: hideViewed ? "var(--ok)" : undefined }}
          title={t("hideViewed")}
          onClick={() => setHideViewed((v) => !v)}
        >
          <Eye size={13} />
        </button>
        <div className="seg">
          <button
            className={listMode === "path" ? "active" : ""}
            style={{ height: 22, padding: "0 7px", fontSize: 11 }}
            onClick={() => setSettings({ fileListMode: "path" })}
          >
            Path
          </button>
          <button
            className={listMode === "tree" ? "active" : ""}
            style={{ height: 22, padding: "0 7px", fontSize: 11 }}
            onClick={() => setSettings({ fileListMode: "tree" })}
          >
            Tree
          </button>
        </div>
      </div>

      <div className="pr-files">
        {visibleFiles.length === 0 ? (
          <div className="empty" style={{ padding: 20 }}>
            <span>{t("noMatchingFiles")}</span>
            <button className="pr-bar-btn" onClick={() => resetFilter(root, number)}>
              {t("clearFilter")}
            </button>
          </div>
        ) : treeGroups ? (
          treeGroups.map(([dir, files]) => (
            <div key={dir}>
              <div className="pr-dir-row">
                <Folder size={13} />
                <span className="ellipsis">{dir}</span>
              </div>
              {files.map((f) => renderFileRow(f, true))}
            </div>
          ))
        ) : (
          visibleFiles.map((f) => renderFileRow(f, false))
        )}
      </div>

      {settingsOpen && <PrFilterSettingsDialog root={root} onClose={() => setSettingsOpen(false)} />}
    </div>
  );
}
