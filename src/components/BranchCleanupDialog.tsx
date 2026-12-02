// "清理分支" dialog (sidebar bottom button, Local / Remote section menus): fetch --prune, list the
// branches merged into master / main or without commits for 3 months, delete the selected ones.
// Mounted once in App; opened with openBranchCleanup(root, tab).
import { useEffect, useMemo, useState } from "react";
import { create } from "zustand";
import { AlertTriangle, ChevronDown, ChevronRight, Cloud, Laptop, LoaderCircle, Lock } from "lucide-react";
import { errMsg, git, type CleanupBranch, type CleanupScan } from "../api/git";
import { useRepos } from "../store/repo";
import * as ops from "../store/ops";
import { classify, defaultSelection, groupByRemote, monthsSince, ownRemote, staleCutoff, type CleanupRow, type SkipReason } from "../lib/branchCleanup";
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
  const [rules, setRules] = useState({ merged: true, stale: true });
  const [tab, setTab] = useState<Tab>(initialTab);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  /** expanded remote groups (all collapsed at first) */
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [progress, setProgress] = useState(0);
  const [results, setResults] = useState<Map<string, ops.CleanupOutcome>>(new Map());
  const [now] = useState(() => new Date());

  useEffect(() => {
    let live = true;
    void (async () => {
      const fetched = await ops.fetchForCleanup(root);
      if (!live) return;
      setFetchOk(fetched);
      setPhase("scanning");
      try {
        const s = await git.cleanupScan(root);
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

  // Context from the state at scan time: the protections must not shift under the user's selection.
  const ctx = useMemo(() => {
    const head = state?.refs.find((r) => r.kind === "local" && r.isHead) ?? null;
    return {
      headBranch: state?.head.branch ?? null,
      headUpstream: head?.upstream ?? null,
      headUpstreamRemote: head?.upstreamRemote ?? null,
      worktreeBranches: (state?.worktrees ?? []).map((w) => w.branch).filter((b): b is string => !!b),
      now,
    };
  }, [scan]);
  const rows = useMemo(() => (scan ? classify(scan, ctx, rules) : { local: [], remote: [] }), [scan, ctx, rules]);
  const deletable = useMemo(() => [...rows.local, ...rows.remote].filter((r) => r.skip === null), [rows]);
  // The remote the user pushes to; other remotes are usually shared and start unselected.
  const own = useMemo(() => (scan ? ownRemote(scan.remotes, ctx.headUpstreamRemote, scan.pushDefault) : null), [scan, ctx]);

  // Newly matching branches start selected (rules changed / scan arrived): local ones and the own remote's.
  useEffect(() => {
    if (phase === "ready") setSelected(defaultSelection(deletable, own));
  }, [deletable, own, phase === "ready"]);

  const chosen = deletable.filter((r) => selected.has(r.branch.full));
  const nLocal = chosen.filter((r) => r.branch.kind === "local").length;
  const nRemote = chosen.length - nLocal;
  const nUnmerged = chosen.filter((r) => !r.merged).length;
  const busy = phase === "deleting";
  const locked = phase !== "ready";

  const close = () => {
    if (!busy) closeCleanup();
  };
  const toggle = (full: string, on: boolean) =>
    setSelected((cur) => {
      const next = new Set(cur);
      if (on) next.add(full);
      else next.delete(full);
      return next;
    });

  const start = async () => {
    const list: CleanupBranch[] = chosen.map((r) => r.branch);
    if (!list.length) return;
    setPhase("deleting");
    setProgress(0);
    const out = await ops.deleteBranchesBulk(root, list, setProgress);
    setResults(new Map(out.map((o) => [o.full, o])));
    setPhase("done");
  };

  const list = tab === "local" ? rows.local : rows.remote;
  const shown = list.filter((r) => r.skip === null);
  const kept = list.filter((r) => r.skip !== null);
  const setMany = (list: CleanupRow[], on: boolean) =>
    setSelected((cur) => {
      const next = new Set(cur);
      for (const r of list) {
        if (on) next.add(r.branch.full);
        else next.delete(r.branch.full);
      }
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
  const mergedCount = (kind: Tab) => (scan ? scan.branches.filter((b) => b.kind === kind && b.merged).length : 0);
  const okCount = [...results.values()].filter((r) => r.ok).length;

  const row = (r: CleanupRow) => {
    const b = r.branch;
    const res = results.get(b.full);
    const months = monthsSince(b.time, now);
    return (
      <label key={b.full} className={`bc-row${res?.ok ? " done" : ""}${res && !res.ok ? " failed" : ""}`} title={res?.message ?? b.name}>
        <input type="checkbox" checked={selected.has(b.full)} disabled={locked} onChange={(e) => toggle(b.full, e.target.checked)} />
        <span className="bc-name ellipsis">{b.name}</span>
        <span className="bc-chips">
          {r.merged && <span className="bc-chip ok">{t("chipMerged")}</span>}
          {r.stale && <span className="bc-chip warn">{t("chipStale", { n: months })}</span>}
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
            {scan.base ? t("baseLine", { base: scan.base }) : t("noBase")}
            {!fetchOk && (
              <span className="bc-warn">
                <AlertTriangle size={14} aria-hidden /> {t("fetchFailed")}
              </span>
            )}
          </div>
          <div className="bc-rules">
            <label className={`dialog-choice${rules.merged && scan.base ? " active" : ""}`}>
              <input type="checkbox" checked={rules.merged && !!scan.base} disabled={locked || !scan.base} onChange={(e) => setRules({ ...rules, merged: e.target.checked })} />
              <span>
                <b>{scan.base ? t("ruleMerged", { base: scan.base }) : t("ruleMergedNoBase")}</b>
                <span className="bc-rule-desc">{t("ruleMergedDesc", { local: mergedCount("local"), remote: mergedCount("remote") })}</span>
              </span>
            </label>
            <label className={`dialog-choice${rules.stale ? " active" : ""}`}>
              <input type="checkbox" checked={rules.stale} disabled={locked} onChange={(e) => setRules({ ...rules, stale: e.target.checked })} />
              <span>
                <b>{t("ruleStale")}</b>
                <span className="bc-rule-desc">{t("ruleStaleDesc", { date: formatDay(staleCutoff(now)) })}</span>
              </span>
            </label>
          </div>
          <div className="bc-tabs" role="tablist">
            {(["local", "remote"] as const).map((k) => (
              <button key={k} role="tab" aria-selected={tab === k} className={tab === k ? "active" : ""} onClick={() => setTab(k)}>
                {k === "local" ? <Laptop size={15} aria-hidden /> : <Cloud size={15} aria-hidden />}
                {t(k === "local" ? "tabLocal" : "tabRemote")}
                <span className="bc-tab-count">{countOf(k)}</span>
              </button>
            ))}
          </div>
          <div className="bc-list">
            {!rules.merged && !rules.stale ? (
              <div className="bc-empty">{t("noRule")}</div>
            ) : (
              <>
                {tab === "remote" ? (
                  list.length ? groupByRemote(list, own).map((g) => remoteGroup(g.remote, g.rows)) : <div className="bc-empty">{t("nothing")}</div>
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
            {nRemote > 0 && <div className="faint small">{t("remoteWarn")}</div>}
          </div>
        )}
        {phase === "deleting" && (
          <div className="bc-summary">
            {t("deleting", { done: progress, total: chosen.length })}
            <div className="bc-progress">
              <i style={{ width: `${chosen.length ? (progress / chosen.length) * 100 : 0}%` }} />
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
              <button className="btn btn-danger" disabled={phase !== "ready" || chosen.length === 0} onClick={() => void start()}>
                {busy && <LoaderCircle size={15} className="spin" aria-hidden />}
                {t("delete", { n: chosen.length })}
              </button>
            </>
          )}
        </div>
      </div>
    </Modal>
  );
}
