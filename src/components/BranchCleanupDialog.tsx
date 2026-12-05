// "清理分支和 worktree" dialog (sidebar bottom button, Local / Remote / Worktrees section menus): fetch
// --prune, list the branches merged into the chosen base (also by squash / rebase), without commits
// for a chosen time, or whose upstream was deleted on the remote, and the worktrees they are checked
// out in (plus detached and missing ones); delete the selected ones.
// Mounted once in App; opened with openBranchCleanup(root, tab).
import { Fragment, useEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import { create } from "zustand";
import { AlertTriangle, ChevronDown, ChevronRight, Cloud, FolderGit2, Laptop, LoaderCircle, Lock } from "lucide-react";
import { errMsg, git, type BaseCandidate, type CleanupBranch, type CleanupScan, type WorktreeCheck } from "../api/git";
import { useRepos } from "../store/repo";
import { useSettings } from "../store/settings";
import * as ops from "../store/ops";
import * as wops from "../store/worktreeOps";
import { loadSsh } from "../store/ssh";
import {
  ageSince,
  classify,
  contentOnly,
  DEFAULT_SKIPS,
  defaultSelection,
  groupByRemote,
  ownRemote,
  shortName,
  STALE_PERIODS,
  detachedRisk,
  followsBranch,
  worktreeContext,
  worktreeKey,
  worktreeRows,
  type CleanupRow,
  type SkipReason,
  type StalePeriod,
  type WorktreeRow,
  type WorktreeSkip,
} from "../lib/branchCleanup";
import { baseName, familyKey, samePath } from "../lib/worktree";
import { opLabel } from "../lib/operation";
import { formatDay } from "../lib/format";
import { Modal } from "./SettingsDialog";
import { useT } from "../i18n";
import { m } from "../i18n/locales/cleanup";
import "../styles/cleanup.css";

type Tab = "local" | "remote" | "worktree";
const useCleanup = create<{ req: { root: string; tab: Tab; id: number } | null }>(() => ({ req: null }));
let nextId = 1;
export const openBranchCleanup = (root: string, tab: Tab = "local") => useCleanup.setState({ req: { root, tab, id: nextId++ } });
const closeCleanup = () => useCleanup.setState({ req: null });

export default function BranchCleanupHost() {
  const req = useCleanup((s) => s.req);
  return req ? <CleanupDialog key={req.id} root={req.root} initialTab={req.tab} /> : null;
}

/** Longest first, as offered. */
const PERIOD_ORDER: readonly StalePeriod[] = [...STALE_PERIODS].reverse();
const PERIOD_LABEL: Record<StalePeriod, "period3d" | "period1w" | "period1m" | "period3m"> = { "3d": "period3d", "1w": "period1w", "1m": "period1m", "3m": "period3m" };
const AGE_LABEL = { month: "chipStale", week: "chipStaleWeeks", day: "chipStaleDays" } as const;

type Phase = "fetching" | "scanning" | "ready" | "deleting" | "done" | "error";
const SKIP_LABEL: Record<SkipReason, "skipBase" | "skipProtected" | "skipHead" | "skipUser" | "skipWorktree" | "skipHeadUpstream"> = {
  base: "skipBase",
  protected: "skipProtected",
  head: "skipHead",
  user: "skipUser",
  worktree: "skipWorktree",
  headUpstream: "skipHeadUpstream",
};
const EMPTY_CHECKS: WorktreeCheck[] = [];

function CleanupDialog({ root, initialTab }: { root: string; initialTab: Tab }) {
  const t = useT(m);
  const state = useRepos((s) => s.repos[root]?.state ?? null);
  const info = useRepos((s) => s.repos[root]?.info ?? null);
  const repoKey = info ? familyKey(info) : root;
  const savedBase = useSettings((s) => s.cleanupBase[repoKey] ?? null);
  const savedSkips = useSettings((s) => s.cleanupSkips[repoKey]);
  const skips = useMemo(() => new Set(savedSkips ?? DEFAULT_SKIPS), [savedSkips]);
  const [phase, setPhase] = useState<Phase>("fetching");
  const [error, setError] = useState<string | null>(null);
  const [fetchOk, setFetchOk] = useState(true);
  /** the base's remote was fetched too (else the base is as last fetched) */
  const [baseFresh, setBaseFresh] = useState(true);
  const [scan, setScan] = useState<CleanupScan | null>(null);
  const [checks, setChecks] = useState<WorktreeCheck[]>(EMPTY_CHECKS);
  const [rules, setRules] = useState({ merged: true, stale: true, gone: true, period: useSettings.getState().cleanupPeriod as StalePeriod, worktrees: true });
  /** delete the remote copies of the deleted local branches */
  const [copies, setCopies] = useState(true);
  /** every remote's branches: fetched and listed the first time the Remote tab is shown */
  const [remotePhase, setRemotePhase] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const [remoteError, setRemoteError] = useState<string | null>(null);
  const [total, setTotal] = useState(0);
  const setPeriod = (period: StalePeriod) => {
    // remembered for the next time (settings: kept across restarts)
    useSettings.getState().set({ cleanupPeriod: period });
    setRules((r) => ({ ...r, stale: true, period }));
  };
  const [tab, setTab] = useState<Tab>(initialTab);
  /** explicit branch choices (full ref) */
  const [overrides, setOverrides] = useState<Map<string, boolean>>(new Map());
  /** explicit worktree choices (worktreeKey: path, HEAD, branch, missing) */
  const [wtOverrides, setWtOverrides] = useState<Map<string, boolean>>(new Map());
  /** expanded remote groups (all collapsed at first) */
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [progress, setProgress] = useState(0);
  const [results, setResults] = useState<Map<string, ops.CleanupOutcome>>(new Map());
  const [now] = useState(() => new Date());

  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  /** Scan the branches against `base` (null = the remembered or automatic one), then check the worktrees. */
  const load = async (fetched: boolean, allRemotes: boolean, base: string | null) => {
    const s = await git.cleanupScan(root, fetched, allRemotes, base);
    const c = await git.cleanupWorktrees(root, s.baseRef?.sha ?? null);
    return { s, c };
  };

  /** the opening fetch (own remotes and the base's), shared by effect re-runs (StrictMode) */
  const fetchRequest = useRef<Promise<{ ok: boolean; baseFetched: boolean }> | null>(null);
  useEffect(() => {
    let live = true;
    // The scan asks SSH which remotes are the user's own (cached ~10 min): probe while fetching.
    void loadSsh();
    void (async () => {
      try {
        fetchRequest.current ??= ops.fetchForCleanup(root, false, savedBase);
        const { ok: fetched, baseFetched } = await fetchRequest.current;
        if (!live) return;
        setFetchOk(fetched);
        setBaseFresh(baseFetched);
        setPhase("scanning");
        const { s, c } = await load(fetched, false, savedBase);
        if (!live) return;
        setScan(s);
        setChecks(c);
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
    // the remembered base is read once, when the dialog opens
  }, [root]);

  // Every remote is fetched only once the Remote tab is shown (after the opening scan, so the two
  // fetches never run at once); the local list stays usable meanwhile.
  const remoteStarted = useRef(false);
  useEffect(() => {
    if (tab !== "remote" || phase !== "ready" || !scan || scan.allRemotes || remoteStarted.current) return;
    remoteStarted.current = true;
    setRemotePhase("loading");
    const base = scan.baseRef?.full ?? null;
    void (async () => {
      try {
        const { ok: fetched, baseFetched } = await ops.fetchForCleanup(root, true, base);
        if (!fetched) {
          // keep the opening scan (own remotes, already fetched); the Remote tab says why it's empty
          if (!mounted.current) return;
          setRemotePhase("ready");
          return;
        }
        const { s, c } = await load(true, true, base);
        if (!mounted.current) return;
        setBaseFresh(baseFetched);
        setScan(s);
        setChecks(c);
        setRemotePhase("ready");
      } catch (e) {
        if (!mounted.current) return;
        remoteStarted.current = false;
        setRemoteError(errMsg(e));
        setRemotePhase("error");
      }
    })();
  }, [tab, phase, scan, root]);

  /** Another base: fetch its remote, compare again, and start the selection over. */
  const changeBase = async (full: string) => {
    if (!scan || full === scan.baseRef?.full) return;
    // remembered as chosen, even when it is today's automatic pick: that can change later
    useSettings.getState().setCleanupBase(repoKey, full);
    setPhase("fetching");
    try {
      const { ok: fetched, baseFetched } = await ops.fetchForCleanup(root, scan.allRemotes, full);
      if (!mounted.current) return;
      setPhase("scanning");
      const { s, c } = await load(fetched, scan.allRemotes && fetched, full);
      if (!mounted.current) return;
      setFetchOk(fetched);
      setBaseFresh(baseFetched);
      setScan(s);
      setChecks(c);
      setOverrides(new Map());
      setWtOverrides(new Map());
      setPhase("ready");
    } catch (e) {
      if (!mounted.current) return;
      setError(errMsg(e));
      setPhase("error");
    }
  };

  const setSkipped = (b: CleanupBranch, on: boolean) => {
    const name = shortName(b);
    const next = new Set(skips);
    if (on) next.add(name);
    else next.delete(name);
    useSettings.getState().setCleanupSkips(repoKey, [...next]);
  };

  // Context from the scan: the protections must not shift under the user's selection.
  const ctx = useMemo(
    () => ({
      headBranch: state?.head.branch ?? null,
      headUpstream: scan?.headUpstream ?? null,
      worktrees: worktreeContext(checks),
      skips,
      now,
    }),
    [scan, checks, skips],
  );
  // Without "check all remotes" the scan holds only the user's own remotes, not listed as such.
  const rows = useMemo(() => {
    if (!scan) return { local: [], remote: [] };
    const r = classify(scan, ctx, rules);
    return scan.allRemotes ? r : { local: r.local, remote: [] };
  }, [scan, ctx, rules]);
  const wtRows = useMemo(() => worktreeRows(checks, rows.local, rules, now), [checks, rows, rules, now]);
  const deletable = useMemo(() => [...rows.local, ...rows.remote].filter((r) => r.skip === null), [rows]);
  // The remote the user pushes to; other remotes are usually shared and start unselected.
  const own = useMemo(() => (scan ? ownRemote(scan.remotes, scan.pushRemote) : null), [scan]);

  const branchPicked = useMemo(() => defaultSelection(deletable, own, overrides, rules), [deletable, own, overrides, rules]);
  const wtShown = wtRows.filter((w) => w.skip === null);
  const wtKept = wtRows.filter((w) => w.skip !== null);
  /** a linked worktree follows its branch until chosen on its own */
  const wtSelected = (w: WorktreeRow) => wtOverrides.get(worktreeKey(w.check)) ?? (followsBranch(w) ? branchPicked.has(w.link!) : w.byDefault);
  const chosenWt = wtShown.filter(wtSelected);
  const chosenWtPaths = new Set(chosenWt.map((w) => w.check.path));
  // A branch checked out in a worktree goes only with that worktree.
  const chosen = deletable.filter((r) => branchPicked.has(r.branch.full) && (!r.worktree || chosenWtPaths.has(r.worktree)));
  const selected = new Set(chosen.map((r) => r.branch.full));
  /** remote copies of the chosen local branches (not chosen themselves, nor unticked on the Remote tab) */
  const chosenCopies = useMemo(() => {
    if (!copies) return [];
    const picked = new Set(chosen.map((r) => r.branch.full));
    const out = new Map<string, { copy: CleanupBranch; local: CleanupRow }>();
    for (const r of chosen) {
      const c = r.remoteCopy;
      if (c && !picked.has(c.full) && overrides.get(c.full) !== false) out.set(c.full, { copy: c, local: r });
    }
    return [...out.values()];
  }, [chosen, copies, overrides]);
  const nLocal = chosen.filter((r) => r.branch.kind === "local").length;
  const nRemote = chosen.length - nLocal + chosenCopies.length;
  const nUnmerged = chosen.filter((r) => !r.merged).length;
  const nDetachedRisk = chosenWt.filter(detachedRisk).length;
  const nItems = chosen.length + chosenCopies.length + chosenWt.length;
  const busy = phase === "deleting";
  const locked = phase !== "ready";
  /** the scan is replaced when the remotes arrive: no deleting from the old one meanwhile */
  const remoteLoading = remotePhase === "loading";

  const close = () => {
    if (!busy) closeCleanup();
  };
  const rowOf = useMemo(() => new Map(deletable.map((r) => [r.branch.full, r])), [deletable]);
  /** Tick / untick branches; their worktrees follow them again (ticked or unticked with the
   *  branch), and a missing one's record is cleared only for a branch ticked by hand. */
  const setBranches = (list: CleanupRow[], on: boolean) => {
    setOverrides((cur) => {
      const next = new Map(cur);
      for (const r of list) next.set(r.branch.full, on);
      return next;
    });
    setWtOverrides((cur) => {
      const next = new Map(cur);
      for (const r of list) {
        const w = r.worktree ? wtRows.find((x) => x.check.path === r.worktree) : undefined;
        if (!w) continue;
        if (followsBranch(w) || !on) next.delete(worktreeKey(w.check));
        // a missing one's record only for a branch ticked on its own, not by Select all
        else if (list.length === 1) next.set(worktreeKey(w.check), true);
      }
      return next;
    });
  };
  /** Tick / untick worktrees; unticking one unticks the branch that needs it removed. */
  const setWorktrees = (list: WorktreeRow[], on: boolean) => {
    setWtOverrides((cur) => {
      const next = new Map(cur);
      for (const w of list) next.set(worktreeKey(w.check), on);
      return next;
    });
    if (!on) {
      setOverrides((cur) => {
        const next = new Map(cur);
        for (const w of list) if (w.link && rowOf.has(w.link)) next.set(w.link, false);
        return next;
      });
    }
  };

  const start = async () => {
    const list: CleanupBranch[] = [...chosen.map((r) => r.branch), ...chosenCopies.map((c) => c.copy)];
    if (!list.length && !chosenWt.length) return;
    const baseFull = scan?.baseRef?.full ?? null;
    const items: ops.CleanupWorktreeItem[] = chosenWt.map((w) => ({
      path: w.check.path,
      expect: {
        head: w.check.head,
        branch: w.check.branch,
        missing: w.check.prunable,
        // shown without a warning because the base holds its commit: it still must
        within: !w.check.branch && w.merged ? baseFull : null,
      },
    }));
    setPhase("deleting");
    setProgress(0);
    setTotal(list.length + items.length);
    const b = scan?.baseRef ?? null;
    const worktrees = new Map(chosen.flatMap((r) => (r.worktree ? [[r.branch.full, r.worktree] as const] : [])));
    const contentOnlySet = new Set(chosen.filter((r) => contentOnly(r, rules)).map((r) => r.branch.full));
    for (const c of chosenCopies) if (contentOnly(c.local, rules)) contentOnlySet.add(c.copy.full);
    const copyOf = new Map(chosenCopies.map((c) => [c.copy.full, c.local.branch.full] as const));
    const guard = { contentOnly: contentOnlySet, base: b ? { remote: b.remote, name: b.name, sha: b.sha } : null, worktrees, copies: copyOf };
    const out = await ops.deleteBranchesBulk(root, list, setProgress, guard, items);
    if (!mounted.current) return;
    setResults(new Map(out.map((o) => [o.full, o])));
    setPhase("done");
  };

  const toggleGroup = (key: string) =>
    setExpanded((cur) => {
      const next = new Set(cur);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  const stop = (e: MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
  };
  /** Select-all header over a list. */
  const listHead = (on: number, n: number, set: (on: boolean) => void) => (
    <div className="bc-head">
      <label>
        <input
          type="checkbox"
          checked={n > 0 && on === n}
          ref={(el) => {
            if (el) el.indeterminate = on > 0 && on < n;
          }}
          disabled={locked || n === 0}
          onChange={(e) => set(e.target.checked)}
        />
        {t("selectAll")}
      </label>
      <span className="spacer" />
      <span>{t("candidates", { on, n })}</span>
    </div>
  );
  const lock = <Lock size={14} aria-hidden className="bc-lock" />;
  const keptRow = (r: CleanupRow) => {
    const user = r.skip === "user";
    return (
      <div key={r.branch.full} className="bc-row kept">
        {lock}
        <span className="bc-name ellipsis" title={r.branch.name}>
          {r.branch.name}
        </span>
        <span className="bc-reason ellipsis">{r.skip === "worktree" && r.blocker ? worktreeReason(r.blocker) : r.skip && t(SKIP_LABEL[r.skip])}</span>
        <span className="bc-date">{formatDay(r.branch.time)}</span>
        <span className="bc-act">
          {user && (
            <button className="bc-link" disabled={locked} title={t("unskipTip", { name: shortName(r.branch) })} onClick={() => setSkipped(r.branch, false)}>
              {t("unskip")}
            </button>
          )}
        </span>
      </div>
    );
  };
  const worktreeReason = (c: WorktreeCheck) => {
    const s: WorktreeSkip | null = c.isMain
      ? "main"
      : c.isCurrent
        ? "current"
        : c.bare
          ? "bare"
          : c.locked
            ? "locked"
            : c.state === "op" || c.state === "dirty" || c.state === "submodule" || c.state === "hidden" || c.state === "unknown"
              ? c.state
              : null;
    if (!s) return t("skipWorktree");
    return wtSkipText(s, c);
  };
  const wtSkipText = (s: WorktreeSkip, c: WorktreeCheck) => {
    switch (s) {
      case "main":
        return t("wtMain");
      case "current":
        return t("wtCurrent");
      case "bare":
        return t("wtBare");
      case "locked":
        return c.lockReason ? t("wtLockedReason", { reason: c.lockReason }) : t("wtLocked");
      case "op":
        return t("wtOp", { op: c.op ? opLabel(c.op) : "" });
      case "dirty":
        return c.changes > 0 ? t("wtDirty", { n: c.changes }) : t("wtDirtyMany");
      case "submodule":
        return t("wtSubmodule");
      case "hidden":
        return t("wtHidden");
      case "unknown":
        return t("wtUnknown");
    }
  };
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
          <button className="bc-caret" aria-expanded={open} aria-label={t(open ? "collapse" : "expand", { remote })} onClick={() => toggleGroup(remote)}>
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
            onChange={(e) => setBranches(del, e.target.checked)}
          />
          <button className="bc-group-name" onClick={() => toggleGroup(remote)}>
            <span className="ellipsis">{remote}</span>
          </button>
          <span className={`bc-note${isOwn ? " own" : ""}`}>{t(isOwn ? "ownRemote" : "otherRemote")}</span>
          <span className="spacer" />
          <span className="bc-group-count">{del.length ? t("groupCount", { on, n: del.length }) : t("keptOnly", { n: keep.length })}</span>
        </div>
        {open && (
          <>
            {del.map(row)}
            {keep.length > 0 && (
              <>
                <div className="bc-sub">{t("skipped")}</div>
                {keep.map(keptRow)}
              </>
            )}
          </>
        )}
      </div>
    );
  };
  const countOf = (kind: "local" | "remote") => {
    const all = deletable.filter((r) => r.branch.kind === kind);
    return `${all.filter((r) => selected.has(r.branch.full)).length}/${all.length}`;
  };
  const okCount = [...results.values()].filter((r) => r.ok).length;
  const resultCell = (res: ops.CleanupOutcome | undefined, fallback: string) =>
    res ? res.ok ? t("deleted") : <span className="ellipsis">{res.message}</span> : fallback;

  const row = (r: CleanupRow) => {
    const b = r.branch;
    const res = results.get(b.full);
    const age = ageSince(b.time, now);
    return (
      <label key={b.full} className={`bc-row${res?.ok ? " done" : ""}${res && !res.ok ? " failed" : ""}`} title={res?.message ?? b.name}>
        <input type="checkbox" checked={selected.has(b.full)} disabled={locked} onChange={(e) => setBranches([r], e.target.checked)} />
        <span className="bc-name ellipsis">{b.name}</span>
        <span className="bc-c">
          {r.merged ? (
            <span className="bc-chip ok" title={r.merged === "content" ? t("chipContentTip", { base: scan?.base ?? "" }) : undefined}>
              {t("chipMerged")}
            </span>
          ) : (
            <span className="bc-chip danger">{t("chipUnmerged")}</span>
          )}
        </span>
        <span className="bc-c">{r.stale && <span className="bc-chip warn">{t(AGE_LABEL[age.unit], { n: age.n })}</span>}</span>
        <span className="bc-c">
          {r.gone && (
            <span className="bc-chip warn" title={t("chipGoneTip", { upstream: b.upstream?.replace(/^refs\/remotes\//, "") ?? "" })}>
              {t("chipGone")}
            </span>
          )}
        </span>
        <span className="bc-c">
          {r.worktree && (
            <span className="bc-chip wt" title={t("chipWorktreeTip", { path: r.worktree })}>
              {t("chipWorktree")}
            </span>
          )}
        </span>
        <span className="bc-c">
          {copies && r.remoteCopy && (
            <span className="bc-chip" title={t("chipCopyTip", { name: r.remoteCopy.name })}>
              {t("chipCopy")}
            </span>
          )}
        </span>
        <span className="bc-date">{resultCell(res, formatDay(b.time))}</span>
        <span className="bc-act">
          {!res && (
            <button
              className="bc-skip"
              disabled={locked}
              title={t("skipTip", { name: shortName(b) })}
              onClick={(e) => {
                stop(e);
                setSkipped(b, true);
              }}
            >
              {t("skip")}
            </button>
          )}
        </span>
      </label>
    );
  };

  const wtSub = (w: WorktreeRow) => {
    const c = w.check;
    const sha = c.head?.slice(0, 7) ?? "";
    if (w.kind === "missing") {
      if (detachedRisk(w)) return { text: t("wtMissingDetachedRisk", { sha }), tip: t("wtDetachedRiskTip"), risk: true };
      return { text: c.branch ? `${c.branch} · ${t("wtMissing")}` : t("wtMissing"), tip: t("wtMissingTip"), risk: false };
    }
    if (w.kind === "detached")
      return w.merged ? { text: t("wtDetached", { sha }), tip: undefined, risk: false } : { text: t("wtDetachedRisk", { sha }), tip: t("wtDetachedRiskTip"), risk: true };
    const branch = c.branch ?? "";
    if (w.skip || !w.link) return { text: branch, tip: undefined, risk: false };
    return { text: t(selected.has(w.link) ? "wtLinked" : "wtOnly", { branch }), tip: undefined, risk: false };
  };
  const wtName = (w: WorktreeRow) => {
    const sub = wtSub(w);
    return (
      <span className="bc-wt-name" title={w.check.path}>
        <span className="ellipsis">{baseName(w.check.path)}</span>
        <span className={`bc-wt-sub ellipsis${sub.risk ? " risk" : ""}`} title={sub.tip}>
          {sub.text}
        </span>
      </span>
    );
  };
  const openTab = (path: string) => !!useRepos.getState().tabs.find((tb) => samePath(tb, path));
  const wtRow = (w: WorktreeRow) => {
    const c = w.check;
    const res = results.get(ops.worktreeOutcomeKey(c.path));
    const age = ageSince(c.time, now);
    return (
      <label key={c.path} className={`bc-row bc-wt${res?.ok ? " done" : ""}${res && !res.ok ? " failed" : ""}`} title={res?.message ?? c.path}>
        <input type="checkbox" checked={wtSelected(w)} disabled={locked} onChange={(e) => setWorktrees([w], e.target.checked)} />
        {wtName(w)}
        <span className="bc-c">
          {w.kind !== "missing" &&
            (w.merged ? <span className="bc-chip ok">{t("chipMerged")}</span> : <span className="bc-chip danger">{t("chipUnmerged")}</span>)}
        </span>
        <span className="bc-c">{w.stale && w.kind !== "missing" && <span className="bc-chip warn">{t(AGE_LABEL[age.unit], { n: age.n })}</span>}</span>
        <span className="bc-c">{w.kind === "missing" && <span className="bc-chip">{t("chipMissing")}</span>}</span>
        <span className="bc-c">
          {openTab(c.path) && (
            <span className="bc-chip" title={t("chipOpenTip")}>
              {t("chipOpen")}
            </span>
          )}
        </span>
        <span className="bc-date">{resultCell(res, c.time ? formatDay(c.time) : "—")}</span>
        <span className="bc-act" />
      </label>
    );
  };
  const goTo = (path: string) => {
    const wt = state?.worktrees?.find((w) => samePath(w.path, path));
    if (!wt) return;
    closeCleanup();
    void wops.goToWorktree(root, wt);
  };
  const wtKeptRow = (w: WorktreeRow) => {
    const c = w.check;
    const canOpen = w.skip === "dirty" || w.skip === "op" || w.skip === "unknown" || w.skip === "submodule" || w.skip === "hidden";
    return (
      <div key={c.path} className="bc-row bc-wt kept">
        {lock}
        {wtName(w)}
        <span className={`bc-reason ellipsis${w.skip === "dirty" || w.skip === "op" ? " warn" : ""}`}>{w.skip && wtSkipText(w.skip, c)}</span>
        <span className="bc-date">{c.time ? formatDay(c.time) : "—"}</span>
        <span className="bc-act">
          {canOpen && (
            <button className="bc-link" title={t("wtOpenTip")} onClick={() => goTo(c.path)}>
              {t("wtOpen")}
            </button>
          )}
        </span>
      </div>
    );
  };

  const list = tab === "local" ? rows.local : rows.remote;
  const shown = list.filter((r) => r.skip === null);
  const kept = list.filter((r) => r.skip !== null);
  const noRule = !rules.merged && !rules.stale && !rules.gone;
  const baseLabel = (c: BaseCandidate) => (c.remote ? t("baseRemote", { name: `${c.remote}/${c.name}` }) : t("baseLocal", { name: c.name }));
  const wtCount = `${chosenWt.length}/${wtShown.length}`;

  return (
    <Modal title={t("title")} onClose={close} width={720}>
      {phase === "fetching" || phase === "scanning" ? (
        <div className="bc-loading" role="status">
          <LoaderCircle size={16} className="spin" aria-hidden /> {t(phase === "fetching" ? "fetching" : "scanning")}
        </div>
      ) : phase === "error" || !scan ? (
        <div className="dialog-error" role="alert">
          {t("scanFailed", { error: error ?? "" })}
        </div>
      ) : (
        <>
          {(!fetchOk || (fetchOk && !baseFresh && rules.merged) || (scan.contentIncomplete && rules.merged)) && (
            <div className="bc-meta">
              {!fetchOk && (
                <span className="bc-warn">
                  <AlertTriangle size={14} aria-hidden /> {t("fetchFailed")}
                </span>
              )}
              {fetchOk && !baseFresh && rules.merged && scan.baseRef?.remote && (
                <span className="bc-warn">
                  <AlertTriangle size={14} aria-hidden /> {t("baseStale", { remote: scan.baseRef.remote })}
                </span>
              )}
              {scan.contentIncomplete && rules.merged && (
                <span className="bc-warn" title={t("contentIncompleteTip")}>
                  <AlertTriangle size={14} aria-hidden /> {t("contentIncomplete")}
                </span>
              )}
            </div>
          )}
          <div className="bc-sec">{t("secFilters")}</div>
          <div className="bc-rules">
            <div className="bc-rule">
              <label className="bc-rule-check" title={scan.baseRef ? t("baseTip") : t("noBase")}>
                <input type="checkbox" checked={rules.merged && !!scan.baseRef} disabled={locked || !scan.baseRef} onChange={(e) => setRules({ ...rules, merged: e.target.checked })} />
                <span className="bc-rule-title">{t("ruleMerged")}</span>
              </label>
              <select
                className="set-select bc-select mono"
                aria-label={t("baseLabel")}
                title={t("baseTip")}
                value={scan.baseRef?.full ?? ""}
                disabled={locked || remoteLoading || scan.baseCandidates.length === 0}
                onChange={(e) => void changeBase(e.target.value)}
              >
                {scan.baseCandidates.length === 0 && <option value="">{t("noBase")}</option>}
                {scan.baseCandidates.map((c) => (
                  <option key={c.full} value={c.full}>
                    {baseLabel(c)}
                  </option>
                ))}
              </select>
            </div>
            <div className="bc-rule">
              <label className="bc-rule-check">
                <input type="checkbox" checked={rules.stale} disabled={locked} onChange={(e) => setRules({ ...rules, stale: e.target.checked })} />
                <span className="bc-rule-title">{t("ruleStale")}</span>
              </label>
              <select className="set-select bc-select" aria-label={t("ruleStale")} value={rules.period} disabled={locked || !rules.stale} onChange={(e) => setPeriod(e.target.value as StalePeriod)}>
                {PERIOD_ORDER.map((p) => (
                  <option key={p} value={p}>
                    {t(PERIOD_LABEL[p])}
                  </option>
                ))}
              </select>
            </div>
            <div className="bc-rule">
              <label className="bc-rule-check" title={t("ruleGoneTip")}>
                <input type="checkbox" checked={rules.gone} disabled={locked} onChange={(e) => setRules({ ...rules, gone: e.target.checked })} />
                <span className="bc-rule-title">{t("ruleGone")}</span>
              </label>
            </div>
          </div>
          <div className="bc-sec">{t("secOnDelete")}</div>
          <div className="bc-rules">
            <div className="bc-rule">
              <label className="bc-rule-check" title={t(scan.contentRemotes.length ? "ruleCopiesTip" : "ruleCopiesNone", { remotes: scan.contentRemotes.join(", ") })}>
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
            {(["local", "remote", "worktree"] as const).map((k) => (
              <button key={k} role="tab" aria-selected={tab === k} className={tab === k ? "active" : ""} onClick={() => setTab(k)}>
                {k === "local" ? <Laptop size={15} aria-hidden /> : k === "remote" ? <Cloud size={15} aria-hidden /> : <FolderGit2 size={15} aria-hidden />}
                {t(k === "local" ? "tabLocal" : k === "remote" ? "tabRemote" : "tabWorktree")}
                {k === "worktree" ? <span className="bc-tab-count">{wtCount}</span> : (k === "local" || scan.allRemotes) && <span className="bc-tab-count">{countOf(k)}</span>}
              </button>
            ))}
          </div>
          <div className={`bc-list${tab === "worktree" ? " wt" : ""}`}>
            {tab === "worktree" ? (
              <>
                {wtShown.length ? (
                  <>
                    {listHead(chosenWt.length, wtShown.length, (on) => setWorktrees(wtShown, on))}
                    {wtShown.map(wtRow)}
                  </>
                ) : (
                  <div className="bc-empty">{t("nothingWorktree")}</div>
                )}
                {wtKept.length > 0 && (
                  <>
                    <div className="bc-head">{t("skipped")}</div>
                    {wtKept.map(wtKeptRow)}
                  </>
                )}
              </>
            ) : noRule ? (
              <div className="bc-empty">{t("noRule")}</div>
            ) : tab === "remote" ? (
              !scan.allRemotes ? (
                remotePhase === "error" ? (
                  <div className="dialog-error" role="alert">
                    {t("scanFailed", { error: remoteError ?? "" })}
                  </div>
                ) : remotePhase === "ready" ? (
                  <div className="bc-empty">
                    <AlertTriangle size={14} aria-hidden /> {t("remoteFetchFailed")}
                  </div>
                ) : (
                  <div className="bc-loading" role="status">
                    <LoaderCircle size={16} className="spin" aria-hidden /> {t("fetchingAll")}
                  </div>
                )
              ) : (
                list.length ? (
                  groupByRemote(list, own).map((g) => <Fragment key={g.remote}>{remoteGroup(g.remote, g.rows)}</Fragment>)
                ) : (
                  <div className="bc-empty">{t("nothing")}</div>
                )
              )
            ) : (
              <>
                {shown.length ? (
                  <>
                    {listHead(
                      shown.filter((r) => selected.has(r.branch.full)).length,
                      shown.length,
                      (on) => setBranches(shown, on),
                    )}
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
          </div>
        </>
      )}
      <div className="bc-foot">
        {phase === "ready" && (
          <div className="bc-summary">
            {t("summary", { local: nLocal, remote: nRemote, wt: chosenWt.length })}
            {nUnmerged > 0 && (
              <div className="bc-warn">
                <AlertTriangle size={14} aria-hidden /> {t("unmergedWarn", { n: nUnmerged })}
              </div>
            )}
            {nDetachedRisk > 0 && (
              <div className="bc-warn danger">
                <AlertTriangle size={14} aria-hidden /> {t("detachedWarn", { n: nDetachedRisk })}
              </div>
            )}
            {chosenWt.length > 0 && <div className="faint small">{t("worktreeNote")}</div>}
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
            <button className="btn btn-primary" onClick={close}>
              {t("close")}
            </button>
          ) : (
            <>
              <button className="btn" onClick={close} disabled={busy}>
                {t("cancel")}
              </button>
              <button className="btn btn-danger" disabled={phase !== "ready" || remoteLoading || nItems === 0} onClick={() => void start()}>
                {busy && <LoaderCircle size={15} className="spin" aria-hidden />}
                {phase === "ready" || busy ? t("delete", { n: busy ? total : nItems }) : t("deleteIdle")}
              </button>
            </>
          )}
        </div>
      </div>
    </Modal>
  );
}
