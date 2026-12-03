// "清理分支" dialog (sidebar bottom button, Local / Remote section menus): fetch --prune, list the
// branches merged into master / main (also by squash / rebase), without commits for a chosen time, or
// whose upstream was deleted on the remote, delete the selected ones.
// Mounted once in App; opened with openBranchCleanup(root, tab).
import { useEffect, useMemo, useRef, useState } from "react";
import { create } from "zustand";
import { AlertTriangle, ChevronDown, ChevronRight, Cloud, Laptop, LoaderCircle, Lock } from "lucide-react";
import { errMsg, git, type CleanupBranch, type CleanupScan } from "../api/git";
import { useRepos } from "../store/repo";
import * as ops from "../store/ops";
import { loadSsh } from "../store/ssh";
import {
  ageSince,
  classify,
  contentOnly,
  defaultSelection,
  DEFAULT_STALE_PERIOD,
  groupByRemote,
  ownRemote,
  STALE_PERIODS,
  staleCutoff,
  type CleanupRow,
  type SkipReason,
  type StalePeriod,
} from "../lib/branchCleanup";
import { formatDay } from "../lib/format";
import { Modal } from "./SettingsDialog";
import { useT } from "../i18n";
import { m } from "../i18n/locales/cleanup";
import "../styles/cleanup.css";

type Tab = "local" | "remote";
const useCleanup = create<{ req: { root: string; tab: Tab; id: number } | null }>(() => ({ req: null }));
let nextId = 1;
export const openBranchCleanup = (root: string, tab: Tab = "local") => useCleanup.setState({ req: { root, tab, id: nextId++ } });
const closeCleanup = () => useCleanup.setState({ req: null });

export default function BranchCleanupHost() {
  const req = useCleanup((s) => s.req);
  return req ? <CleanupDialog key={req.id} root={req.root} initialTab={req.tab} /> : null;
}

/** The last chosen stale period, kept while the app runs. */
let lastPeriod: StalePeriod = DEFAULT_STALE_PERIOD;
/** Longest first, as offered. */
const PERIOD_ORDER: readonly StalePeriod[] = [...STALE_PERIODS].reverse();
const PERIOD_LABEL: Record<StalePeriod, "period3d" | "period1w" | "period1m" | "period3m"> = { "3d": "period3d", "1w": "period1w", "1m": "period1m", "3m": "period3m" };
const AGE_LABEL = { month: "chipStale", week: "chipStaleWeeks", day: "chipStaleDays" } as const;

type Phase = "fetching" | "scanning" | "ready" | "deleting" | "done" | "error";
const SKIP_LABEL: Record<SkipReason, "skipBase" | "skipProtected" | "skipHead" | "skipWorktree" | "skipHeadUpstream"> = {
  base: "skipBase",
  protected: "skipProtected",
  head: "skipHead",
  worktree: "skipWorktree",
  headUpstream: "skipHeadUpstream",
};

function CleanupDialog({ root, initialTab }: { root: string; initialTab: Tab }) {
  const t = useT(m);
  const state = useRepos((s) => s.repos[root]?.state ?? null);
  const [phase, setPhase] = useState<Phase>("fetching");
  const [error, setError] = useState<string | null>(null);
  const [fetchOk, setFetchOk] = useState(true);
  const [scan, setScan] = useState<CleanupScan | null>(null);
  const [rules, setRules] = useState({ merged: true, stale: true, gone: true, period: lastPeriod, worktrees: true });
  /** delete the remote copies of the deleted local branches */
  const [copies, setCopies] = useState(true);
  /** every remote's branches: fetched and listed the first time the Remote tab is shown */
  const [remotePhase, setRemotePhase] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const [remoteError, setRemoteError] = useState<string | null>(null);
  const [remoteFetchOk, setRemoteFetchOk] = useState(true);
  const [total, setTotal] = useState(0);
  const setPeriod = (period: StalePeriod) => {
    lastPeriod = period;
    setRules((r) => ({ ...r, stale: true, period }));
  };
  const [tab, setTab] = useState<Tab>(initialTab);
  const [overrides, setOverrides] = useState<Map<string, boolean>>(new Map());
  /** expanded remote groups (all collapsed at first) */
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [progress, setProgress] = useState(0);
  const [results, setResults] = useState<Map<string, ops.CleanupOutcome>>(new Map());
  const [now] = useState(() => new Date());

  /** the opening fetch (own remotes only), shared by effect re-runs (StrictMode) */
  const fetchRequest = useRef<Promise<boolean> | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    let live = true;
    // The scan asks SSH which remotes are the user's own (cached ~10 min): probe while fetching.
    void loadSsh();
    void (async () => {
      try {
        fetchRequest.current ??= ops.fetchForCleanup(root, false);
        const fetched = await fetchRequest.current;
        if (!live) return;
        setFetchOk(fetched);
        setPhase("scanning");
        const s = await git.cleanupScan(root, fetched, false);
        if (!live) return;
        setScan(s);
        setPhase("ready");
      } catch (e) {
        if (!live) return;
        setError(errMsg(e));
        setPhase("error");
      }
    })();
    return () => {
      live = false;
    };
  }, [root]);

  // Every remote is fetched only once the Remote tab is shown (after the opening scan, so the two
  // fetches never run at once); the local list stays usable meanwhile.
  const remoteStarted = useRef(false);
  useEffect(() => {
    if (tab !== "remote" || phase !== "ready" || !scan || scan.allRemotes || remoteStarted.current) return;
    remoteStarted.current = true;
    setRemotePhase("loading");
    void (async () => {
      try {
        const fetched = await ops.fetchForCleanup(root, true);
        const s = await git.cleanupScan(root, fetched, true);
        if (!mounted.current) return;
        setRemoteFetchOk(fetched);
        setScan(s);
        setRemotePhase("ready");
      } catch (e) {
        if (!mounted.current) return;
        remoteStarted.current = false;
        setRemoteError(errMsg(e));
        setRemotePhase("error");
      }
    })();
  }, [tab, phase, scan, root]);

  // Context from the state at scan time: the protections must not shift under the user's selection.
  const ctx = useMemo(() => {
    return {
      headBranch: state?.head.branch ?? null,
      headUpstream: scan?.headUpstream ?? null,
      worktrees: (state?.worktrees ?? []).flatMap((w) =>
        w.branch ? [{ branch: w.branch, path: w.path, head: w.head, removable: !w.isMain && !w.isCurrent && !w.locked && !w.bare }] : [],
      ),
      now,
    };
  }, [scan]);
  // Without "check all remotes" the scan holds only the user's own remotes, not listed as such.
  const rows = useMemo(() => {
    if (!scan) return { local: [], remote: [] };
    const r = classify(scan, ctx, rules);
    return scan.allRemotes ? r : { local: r.local, remote: [] };
  }, [scan, ctx, rules]);
  const deletable = useMemo(() => [...rows.local, ...rows.remote].filter((r) => r.skip === null), [rows]);
  // The remote the user pushes to; other remotes are usually shared and start unselected.
  const own = useMemo(() => (scan ? ownRemote(scan.remotes, scan.pushRemote) : null), [scan, ctx]);

  const selected = useMemo(() => defaultSelection(deletable, own, overrides, rules), [deletable, own, overrides, rules]);

  const chosen = deletable.filter((r) => selected.has(r.branch.full));
  /** remote copies of the chosen local branches (not chosen themselves) */
  const chosenCopies = useMemo(() => {
    if (!copies) return [];
    const picked = new Set(chosen.map((r) => r.branch.full));
    const out = new Map<string, { copy: CleanupBranch; local: CleanupRow }>();
    for (const r of chosen) {
      if (r.remoteCopy && !picked.has(r.remoteCopy.full)) out.set(r.remoteCopy.full, { copy: r.remoteCopy, local: r });
    }
    return [...out.values()];
  }, [chosen, copies]);
  const nLocal = chosen.filter((r) => r.branch.kind === "local").length;
  const nRemote = chosen.length - nLocal + chosenCopies.length;
  const nUnmerged = chosen.filter((r) => !r.merged).length;
  const nWorktrees = chosen.filter((r) => r.worktree).length;
  const busy = phase === "deleting";
  const locked = phase !== "ready";
  /** the scan is replaced when the remotes arrive: no deleting from the old one meanwhile */
  const remoteLoading = remotePhase === "loading";

  const close = () => {
    if (!busy) closeCleanup();
  };
  const toggle = (full: string, on: boolean) =>
    setOverrides((cur) => new Map(cur).set(full, on));

  const start = async () => {
    const list: CleanupBranch[] = [...chosen.map((r) => r.branch), ...chosenCopies.map((c) => c.copy)];
    if (!list.length) return;
    setPhase("deleting");
    setProgress(0);
    setTotal(list.length);
    const bases = new Map<string, { name: string; sha: string }>();
    if (scan?.base) {
      for (const b of scan.branches) {
        if (b.kind === "remote" && b.remote && b.name === `${b.remote}/${scan.base}`) bases.set(b.remote, { name: scan.base, sha: b.sha });
      }
    }
    const worktrees = new Map(chosen.flatMap((r) => (r.worktree ? [[r.branch.full, r.worktree] as const] : [])));
    const contentOnlySet = new Set(chosen.filter((r) => contentOnly(r, rules)).map((r) => r.branch.full));
    for (const c of chosenCopies) if (contentOnly(c.local, rules)) contentOnlySet.add(c.copy.full);
    const copyOf = new Map(chosenCopies.map((c) => [c.copy.full, c.local.branch.full] as const));
    const guard = { contentOnly: contentOnlySet, bases, worktrees, copies: copyOf };
    const out = await ops.deleteBranchesBulk(root, list, setProgress, guard);
    setResults(new Map(out.map((o) => [o.full, o])));
    setPhase("done");
  };

  const list = tab === "local" ? rows.local : rows.remote;
  const shown = list.filter((r) => r.skip === null);
  const kept = list.filter((r) => r.skip !== null);
  const setMany = (list: CleanupRow[], on: boolean) =>
    setOverrides((cur) => {
      const next = new Map(cur);
      for (const r of list) next.set(r.branch.full, on);
      return next;
    });
  const toggleGroup = (key: string) =>
    setExpanded((cur) => {
      const next = new Set(cur);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  /** The select-all header of the local list. */
  const localHead = (group: CleanupRow[]) => {
    const on = group.filter((r) => selected.has(r.branch.full)).length;
    return (
      <div className="bc-head">
        <label>
          <input
            type="checkbox"
            checked={on === group.length}
            ref={(el) => {
              if (el) el.indeterminate = on > 0 && on < group.length;
            }}
            disabled={locked}
            onChange={(e) => setMany(group, e.target.checked)}
          />
          {t("selectAll")}
        </label>
        <span className="spacer" />
        <span>{t("candidates", { n: group.length })}</span>
      </div>
    );
  };
  const keptRow = (r: CleanupRow) => (
    <div key={r.branch.full} className="bc-row kept">
      <Lock size={14} aria-hidden />
      <span className="bc-name ellipsis">{r.branch.name}</span>
      <span className="bc-chips">{r.skip && t(SKIP_LABEL[r.skip])}</span>
      <span className="bc-date">{formatDay(r.branch.time)}</span>
    </div>
  );
  /** One remote: a collapsible header (caret, select-all checkbox, name, note, selected count) over its rows. */
  const remoteGroup = (remote: string, rowsOf: CleanupRow[]) => {
    const del = rowsOf.filter((r) => r.skip === null);
    const keep = rowsOf.filter((r) => r.skip !== null);
    const on = del.filter((r) => selected.has(r.branch.full)).length;
    const open = expanded.has(remote);
    const isOwn = remote === own;
    return (
      <div key={remote} className="bc-group">
        <div className="bc-head bc-group-head">
          <button
            className="bc-caret"
            aria-expanded={open}
            aria-label={t(open ? "collapse" : "expand", { remote })}
            onClick={() => toggleGroup(remote)}
          >
            {open ? <ChevronDown size={15} aria-hidden /> : <ChevronRight size={15} aria-hidden />}
          </button>
          <input
            type="checkbox"
            aria-label={t("selectRemote", { remote })}
            checked={del.length > 0 && on === del.length}
            ref={(el) => {
              if (el) el.indeterminate = on > 0 && on < del.length;
            }}
            disabled={locked || del.length === 0}
            onChange={(e) => setMany(del, e.target.checked)}
          />
          <button className="bc-group-name" onClick={() => toggleGroup(remote)}>
            <span className="ellipsis">{remote}</span>
          </button>
          <span className={`bc-note${isOwn ? " own" : ""}`}>{t(isOwn ? "ownRemote" : "otherRemote")}</span>
          <span className="spacer" />
          <span className="bc-group-count">
            {del.length ? t("groupCount", { on, n: del.length }) : t("keptOnly", { n: keep.length })}
          </span>
        </div>
        {open && (
          <div className="bc-group-body">
            {del.map(row)}
            {keep.length > 0 && (
              <>
                <div className="bc-sub">{t("skipped")}</div>
                {keep.map(keptRow)}
              </>
            )}
          </div>
        )}
      </div>
    );
  };
  const countOf = (kind: Tab) => {
    const all = deletable.filter((r) => r.branch.kind === kind);
    return `${all.filter((r) => selected.has(r.branch.full)).length}/${all.length}`;
  };
  const mergedCount = (kind: Tab) => (scan?.base ? scan.branches.filter((b) => b.kind === kind && b.merged).length : 0);
  const goneCount = scan ? scan.branches.filter((b) => b.kind === "local" && b.gone).length : 0;
  const okCount = [...results.values()].filter((r) => r.ok).length;

  const row = (r: CleanupRow) => {
    const b = r.branch;
    const res = results.get(b.full);
    const age = ageSince(b.time, now);
    return (
      <label key={b.full} className={`bc-row${res?.ok ? " done" : ""}${res && !res.ok ? " failed" : ""}`} title={res?.message ?? b.name}>
        <input type="checkbox" checked={selected.has(b.full)} disabled={locked} onChange={(e) => toggle(b.full, e.target.checked)} />
        <span className="bc-name ellipsis">{b.name}</span>
        <span className="bc-chips">
          {r.merged && (
            <span className="bc-chip ok" title={r.merged === "content" ? t("chipContentTip", { base: scan?.base ?? "" }) : undefined}>
              {t("chipMerged")}
            </span>
          )}
          {r.stale && <span className="bc-chip warn">{t(AGE_LABEL[age.unit], { n: age.n })}</span>}
          {r.gone && (
            <span className="bc-chip warn" title={t("chipGoneTip", { upstream: b.upstream?.replace(/^refs\/remotes\//, "") ?? "" })}>
              {t("chipGone")}
            </span>
          )}
          {r.worktree && (
            <span className="bc-chip" title={t("chipWorktreeTip", { path: r.worktree })}>
              {t("chipWorktree")}
            </span>
          )}
          {copies && r.remoteCopy && (
            <span className="bc-chip" title={t("chipCopyTip", { name: r.remoteCopy.name })}>
              {t("chipCopy")}
            </span>
          )}
          {!r.merged && <span className="bc-chip danger">{t("chipUnmerged")}</span>}
        </span>
        <span className="bc-date">{res ? (res.ok ? t("deleted") : <span className="ellipsis">{res.message}</span>) : formatDay(b.time)}</span>
      </label>
    );
  };

  return (
    <Modal title={t("title")} onClose={close} width={640}>
      {phase === "fetching" || phase === "scanning" ? (
        <div className="bc-loading" role="status">
          <LoaderCircle size={16} className="spin" aria-hidden /> {t(phase === "fetching" ? "fetching" : "scanning")}
        </div>
      ) : phase === "error" || !scan ? (
        <div className="dialog-error" role="alert">{t("scanFailed", { error: error ?? "" })}</div>
      ) : (
        <>
          <div className="bc-meta">
            <span title={scan.base ? t(scan.contentRemotes.length ? "contentRemotes" : "contentRemotesNone", { remotes: scan.contentRemotes.join(", ") }) : undefined}>
              {scan.base ? t("baseLine", { base: scan.base }) : t("noBase")}
            </span>
            {!fetchOk && (
              <span className="bc-warn">
                <AlertTriangle size={14} aria-hidden /> {t("fetchFailed")}
              </span>
            )}
            {scan.contentIncomplete && rules.merged && (
              <span className="bc-warn" title={t("contentIncompleteTip")}>
                <AlertTriangle size={14} aria-hidden /> {t("contentIncomplete")}
              </span>
            )}
          </div>
          <div className="bc-rules">
            <div className="bc-rule">
              <label className="bc-rule-check">
                <input type="checkbox" checked={rules.merged && !!scan.base} disabled={locked || !scan.base} onChange={(e) => setRules({ ...rules, merged: e.target.checked })} />
                <span className="bc-rule-title">{scan.base ? t("ruleMerged", { base: scan.base }) : t("ruleMergedNoBase")}</span>
              </label>
              <span className="bc-rule-desc">
                {scan.allRemotes ? t("ruleMergedDesc", { local: mergedCount("local"), remote: mergedCount("remote") }) : t("ruleMergedDescLocal", { local: mergedCount("local") })}
              </span>
            </div>
            <div className="bc-rule">
              <label className="bc-rule-check">
                <input type="checkbox" checked={rules.stale} disabled={locked} onChange={(e) => setRules({ ...rules, stale: e.target.checked })} />
                <span className="bc-rule-title">{t("ruleStale")}</span>
              </label>
              <select
                className="set-select bc-select"
                aria-label={t("ruleStale")}
                value={rules.period}
                disabled={locked || !rules.stale}
                onChange={(e) => setPeriod(e.target.value as StalePeriod)}
              >
                {PERIOD_ORDER.map((p) => (
                  <option key={p} value={p}>
                    {t(PERIOD_LABEL[p])}
                  </option>
                ))}
              </select>
              <span className="bc-rule-desc">{t("ruleStaleDesc", { date: formatDay(staleCutoff(now, rules.period)) })}</span>
            </div>
            <div className="bc-rule">
              <label className="bc-rule-check" title={t("ruleGoneTip")}>
                <input type="checkbox" checked={rules.gone} disabled={locked} onChange={(e) => setRules({ ...rules, gone: e.target.checked })} />
                <span className="bc-rule-title">{t("ruleGone")}</span>
              </label>
              <span className="bc-rule-desc">{t("ruleGoneDesc", { local: goneCount })}</span>
            </div>
            <div className="bc-rule">
              <label
                className="bc-rule-check"
                title={t(scan.contentRemotes.length ? "ruleCopiesTip" : "ruleCopiesNone", { remotes: scan.contentRemotes.join(", ") })}
              >
                <input type="checkbox" checked={copies && scan.contentRemotes.length > 0} disabled={locked || !scan.contentRemotes.length} onChange={(e) => setCopies(e.target.checked)} />
                <span className="bc-rule-title">{t("ruleCopies")}</span>
              </label>
            </div>
            <div className="bc-rule">
              <label className="bc-rule-check" title={t("ruleWorktreesTip")}>
                <input type="checkbox" checked={rules.worktrees} disabled={locked} onChange={(e) => setRules({ ...rules, worktrees: e.target.checked })} />
                <span className="bc-rule-title">{t("ruleWorktrees")}</span>
              </label>
            </div>
          </div>
          <div className="bc-tabs" role="tablist">
            {(["local", "remote"] as const).map((k) => (
              <button key={k} role="tab" aria-selected={tab === k} className={tab === k ? "active" : ""} onClick={() => setTab(k)}>
                {k === "local" ? <Laptop size={15} aria-hidden /> : <Cloud size={15} aria-hidden />}
                {t(k === "local" ? "tabLocal" : "tabRemote")}
                {(k === "local" || scan.allRemotes) && <span className="bc-tab-count">{countOf(k)}</span>}
              </button>
            ))}
          </div>
          <div className="bc-list">
            {!rules.merged && !rules.stale && !rules.gone ? (
              <div className="bc-empty">{t("noRule")}</div>
            ) : (
              <>
                {tab === "remote" ? (
                  !scan.allRemotes ? (
                    remotePhase === "error" ? (
                      <div className="dialog-error" role="alert">{t("scanFailed", { error: remoteError ?? "" })}</div>
                    ) : remoteLoading ? (
                      <div className="bc-loading" role="status">
                        <LoaderCircle size={16} className="spin" aria-hidden /> {t("fetchingAll")}
                      </div>
                    ) : (
                      <div className="bc-empty">{t("remoteOff")}</div>
                    )
                  ) : (
                    <>
                      {!remoteFetchOk && (
                        <div className="bc-warn">
                          <AlertTriangle size={14} aria-hidden /> {t("fetchFailed")}
                        </div>
                      )}
                      {list.length ? groupByRemote(list, own).map((g) => remoteGroup(g.remote, g.rows)) : <div className="bc-empty">{t("nothing")}</div>}
                    </>
                  )
                ) : (
                  <>
                    {shown.length ? (
                      <>
                        {localHead(shown)}
                        {shown.map(row)}
                      </>
                    ) : (
                      <div className="bc-empty">{t("nothing")}</div>
                    )}
                    {kept.length > 0 && (
                      <>
                        <div className="bc-head">{t("skipped")}</div>
                        {kept.map(keptRow)}
                      </>
                    )}
                  </>
                )}
              </>
            )}
          </div>
        </>
      )}
      <div className="bc-foot">
        {phase === "ready" && (
          <div className="bc-summary">
            {t("summary", { local: nLocal, remote: nRemote })}
            {nUnmerged > 0 && (
              <div className="bc-warn">
                <AlertTriangle size={14} aria-hidden /> {t("unmergedWarn", { n: nUnmerged })}
              </div>
            )}
            {nWorktrees > 0 && <div className="faint small">{t("worktreeNote", { n: nWorktrees })}</div>}
            {nRemote > 0 && <div className="faint small">{t("remoteWarn")}</div>}
          </div>
        )}
        {phase === "deleting" && (
          <div className="bc-summary">
            {t("deleting", { done: progress, total })}
            <div className="bc-progress">
              <i style={{ width: `${total ? (progress / total) * 100 : 0}%` }} />
            </div>
          </div>
        )}
        {phase === "done" && <div className="bc-summary">{t("doneSummary", { ok: okCount, fail: results.size - okCount })}</div>}
        {phase !== "ready" && phase !== "deleting" && phase !== "done" && <span className="spacer" />}
        <div className="dialog-buttons">
          {phase === "done" || phase === "error" ? (
            <button className="btn btn-primary" onClick={close}>{t("close")}</button>
          ) : (
            <>
              <button className="btn" onClick={close} disabled={busy}>{t("cancel")}</button>
              <button className="btn btn-danger" disabled={phase !== "ready" || remoteLoading || chosen.length === 0} onClick={() => void start()}>
                {busy && <LoaderCircle size={15} className="spin" aria-hidden />}
                {phase === "ready" || busy ? t("delete", { n: busy ? total : chosen.length + chosenCopies.length }) : t("deleteIdle")}
              </button>
            </>
          )}
        </div>
      </div>
    </Modal>
  );
}
