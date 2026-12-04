// Left panel: worktrees, local/remote branches, stashes, tags, submodules. Collapses into an icon rail.
import { memo, useCallback, useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";
import {
  Archive, BrushCleaning, Check, ChevronDown, ChevronRight, Cloud, CloudOff, Eye, EyeOff, Folder, FolderOpen, GitBranch, GitPullRequest, Globe,
  FolderGit2, Laptop, Layers, PanelLeftClose, PanelLeftOpen, Plus, RefreshCw, Search, Tag, X,
} from "lucide-react";
import type { RefInfo, RepoState, StashInfo } from "../api/git";
import { useRepos } from "../store/repo";
import { useSettings } from "../store/settings";
import * as ops from "../store/ops";
import { buildTree, type TreeNode } from "../lib/tree";
import { relativeTime, shortSha } from "../lib/format";
import { showMenu } from "./ui";
import { isImeKey } from "../lib/keys";
import { useVisibleRows, VIRTUAL_MIN } from "./panel/FileList";
import { FOCUS_FILTER_EVENT, formatKeys, isMac } from "./shortcuts";
import {
  REF_MIME, dropMenu, localMenu, remoteMenu, remoteNodeMenu, localSectionMenu, remoteSectionMenu, setRefsHidden, showAllRefs, stashMenu, tagMenu,
} from "./sidebar/menus";
import { useT } from "../i18n";
import { m } from "../i18n/locales/sidebar";
import { m as wm } from "../i18n/locales/worktree";
import { WorktreeRow, worktreeSectionMenu } from "./sidebar/Worktrees";
import { PullRequestsSection } from "./sidebar/PullRequests";
import { usePrStore } from "../store/pr";
import {
  activePrCount,
  matchesPrQuery,
} from "../lib/prFilter";
import { m as prm } from "../i18n/locales/pr";
import { m as cm } from "../i18n/locales/cleanup";
import { openBranchCleanup } from "./BranchCleanupDialog";
import { addWorktree } from "../store/worktreeOps";
import { baseName } from "../lib/worktree";
import "../styles/sidebar.css";
import "../styles/pr.css";

type SectionKey = "worktrees" | "prs" | "local" | "remote" | "stashes" | "tags" | "submodules";

// Sections used to be opened / closed for all repositories at once and saved here; now every repository starts
// with all of them collapsed (see PanelMemory). Drop the old value.
try {
  localStorage.removeItem("gitdiff.sidebar.sections.v1");
} catch {
  /* storage unavailable */
}

/** Filter text, open sections and folded folders, remembered per repo across tab switches (module memory, not
 *  persisted): a repository opened in a new tab, or after a restart, starts with every section collapsed. */
interface PanelMemory { filter: string; open: Set<SectionKey>; folded: Set<string> }
const panelMemory = new Map<string, PanelMemory>();
function memoryOf(root: string): PanelMemory {
  // Forget repos whose tab was closed.
  const open = new Set(useRepos.getState().tabs);
  for (const k of panelMemory.keys()) if (!open.has(k) && k !== root) panelMemory.delete(k);
  let m = panelMemory.get(root);
  if (!m) panelMemory.set(root, (m = { filter: "", open: new Set(), folded: new Set() }));
  return m;
}

/** Section to scroll to after expanding from the rail. */
let pendingScroll: SectionKey | null = null;
/** Focus the filter once the panel mounts (⌘⌥F pressed while collapsed). */
let pendingFocus = false;

const indent = (depth: number) => 10 + depth * 14;

interface Groups {
  local: RefInfo[];
  remote: RefInfo[];
  tags: RefInfo[];
}
function groupRefs(state: RepoState | null): Groups {
  const g: Groups = { local: [], remote: [], tags: [] };
  for (const r of state?.refs ?? []) {
    if (r.kind === "local") g.local.push(r);
    else if (r.kind === "remote") {
      if (!r.name.endsWith("/HEAD")) g.remote.push(r);
    } else g.tags.push(r);
  }
  g.tags.sort((a, b) => {
    const byDate = (b.tagCreatedAt ?? -Infinity) - (a.tagCreatedAt ?? -Infinity);
    return byDate || a.name.localeCompare(b.name);
  });
  return g;
}

export default function Sidebar() {
  const root = useRepos((s) => s.active);
  const state = useRepos((s) => (s.active ? s.repos[s.active]?.state ?? null : null));
  const collapsed = useSettings((s) => s.sidebarCollapsed);
  if (!root) return null;
  return collapsed ? <Rail root={root} state={state} /> : <Panel key={root} root={root} state={state} />;
}

// ---------------------------------------------------------------- collapsed rail
function Rail({ root, state }: { root: string; state: RepoState | null }) {
  const t = useT(m);
  const wt = useT(wm);
  const prt = useT(prm);
  const set = useSettings((s) => s.set);
  const showCounts = useSettings((s) => s.sidebarCounts);
  const prCount = usePrStore((s) => (s.byRepo[root] ? activePrCount(s.byRepo[root].prs) : 0));
  const g = useMemo(() => groupRefs(state), [state]);
  useEffect(() => {
    const onFocus = () => {
      pendingFocus = true;
      set({ sidebarCollapsed: false });
    };
    window.addEventListener(FOCUS_FILTER_EVENT, onFocus);
    return () => window.removeEventListener(FOCUS_FILTER_EVENT, onFocus);
  }, [set]);
  const expand = (key: SectionKey) => {
    memoryOf(root).open.add(key);
    pendingScroll = key;
    set({ sidebarCollapsed: false });
  };
  const items: { key: SectionKey; icon: ReactNode; count: number; title: string }[] = [
    { key: "prs", icon: <GitPullRequest size={20} />, count: prCount, title: prt("railTitle") },
    { key: "local", icon: <Laptop size={20} />, count: g.local.length, title: t("railLocal") },
    { key: "remote", icon: <Cloud size={20} />, count: g.remote.length, title: t("railRemote") },
    { key: "stashes", icon: <Archive size={20} />, count: state?.stashes.length ?? 0, title: t("railStashes") },
    { key: "tags", icon: <Tag size={20} />, count: g.tags.length, title: t("railTags") },
  ];
  if (state?.submodules.length) items.push({ key: "submodules", icon: <Layers size={20} />, count: state.submodules.length, title: t("railSubmodules") });
  // only for repositories that use worktrees (the list is empty otherwise)
  if (state?.worktrees?.length) items.unshift({ key: "worktrees", icon: <FolderGit2 size={20} />, count: state.worktrees.length, title: wt("railTitle") });
  return (
    <div className="sb-rail">
      <button className="sb-rail-toggle" title={t("expandSidebar")} onClick={() => set({ sidebarCollapsed: false })}>
        <PanelLeftOpen size={20} />
      </button>
      {items.map((it) => (
        <button
          key={it.key}
          className={`sb-rail-item${showCounts ? "" : " no-count"}`}
          title={showCounts ? t("railItemTitle", { title: it.title, count: it.count }) : it.title}
          onClick={() => expand(it.key)}
        >
          {it.icon}
          {showCounts && <span>{it.count}</span>}
        </button>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------- expanded panel
/** One flattened row of a ref section (trees are flattened so long sections can be virtualized). */
type SbRow =
  | { kind: "ref"; key: string; ref: RefInfo; label: string; depth: number }
  | { kind: "folder"; key: string; name: string; path: string; depth: number; open: boolean }
  | { kind: "remote"; key: string; name: string; count: number; fulls: string[]; open: boolean };

const ROW_H = 28; // .sb-row height (CSS px)

/** Flatten a ref tree into rows; folders are collapsible. */
function flattenTree(nodes: TreeNode<RefInfo>[], depth: number, prefix: string, isOpen: (key: string) => boolean, out: SbRow[]) {
  for (const n of nodes) {
    if (n.item) {
      out.push({ kind: "ref", key: n.item.full, ref: n.item, label: n.name, depth });
      continue;
    }
    const key = `${prefix}:${n.path}`;
    const open = isOpen(key);
    out.push({ kind: "folder", key, name: n.name, path: n.path, depth, open });
    if (open) flattenTree(n.children, depth + 1, prefix, isOpen, out);
  }
}

function Panel({ root, state }: { root: string; state: RepoState | null }) {
  const t = useT(m);
  const ct = useT(cm);
  const wt = useT(wm);
  const prt = useT(prm);
  const prs = usePrStore((s) => s.byRepo[root]?.prs);
  const prLoading = usePrStore((s) => !!(s.byRepo[root]?.loading || s.byRepo[root]?.refreshing));
  const loadPrs = usePrStore((s) => s.loadPrs);
  const set = useSettings((s) => s.set);
  const hiddenList = useSettings((s) => s.hiddenRefs[root]);
  // Panel is keyed by root: state starts from this repo's memory and is written back on change.
  const [filter, setFilterState] = useState(() => memoryOf(root).filter);
  const [sections, setSections] = useState<Set<SectionKey>>(() => memoryOf(root).open);
  const [folded, setFoldedState] = useState<Set<string>>(() => memoryOf(root).folded);
  const setFilter = useCallback(
    (v: string) => {
      memoryOf(root).filter = v;
      setFilterState(v);
    },
    [root],
  );
  const [selKey, setSelKey] = useState<string | null>(null);
  const filterRef = useRef<HTMLInputElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);

  const hidden = useMemo(() => new Set(hiddenList ?? []), [hiddenList]);
  const g = useMemo(() => groupRefs(state), [state]);
  const byFull = useMemo(() => new Map((state?.refs ?? []).map((r) => [r.full, r])), [state]);
  const needle = filter.trim().toLowerCase();
  const prCount = useMemo(() => {
    if (!prs) return 0;
    return needle ? prs.filter((p) => matchesPrQuery(p, needle)).length : activePrCount(prs);
  }, [prs, needle]);
  const filtered = useMemo(() => {
    const match = (s: string) => !needle || s.toLowerCase().includes(needle);
    return {
      match,
      local: g.local.filter((r) => match(r.name)),
      remote: g.remote.filter((r) => match(r.name)),
      tags: g.tags.filter((r) => match(r.name)),
      stashes: (state?.stashes ?? []).filter((s) => match(s.message) || match(`stash@{${s.index}}`)),
      submodules: (state?.submodules ?? []).filter(match),
      worktrees: (state?.worktrees ?? []).filter((w) => match(baseName(w.path)) || match(w.branch ?? "")),
    };
  }, [g, state, needle]);
  const { local, remote, tags, stashes, submodules, worktrees } = filtered;

  const hiddenCount = useMemo(() => [...g.local, ...g.remote, ...g.tags].filter((r) => hidden.has(r.full)).length, [g, hidden]);

  // Forget the sidebar's own highlight when the graph selects something else. Subscribed outside render:
  // a graph selection change must not re-render the (possibly huge) panel.
  const live = useRef({ selKey, byFull, state });
  live.current = { selKey, byFull, state };
  useEffect(
    () =>
      useRepos.subscribe((s, prev) => {
        const sel = s.repos[root]?.selection ?? null;
        if (sel === (prev.repos[root]?.selection ?? null)) return;
        const { selKey: key, byFull: refs, state: st } = live.current;
        if (!key) return;
        const sha = sel?.kind === "commit" || sel?.kind === "stash" ? sel.sha : null;
        const ref = refs.get(key);
        const stash = key.startsWith("stash:") ? st?.stashes.find((x) => `stash:${x.sha}` === key) : undefined;
        if (sha !== (ref?.sha ?? stash?.sha)) setSelKey(null);
      }),
    [root],
  );

  useEffect(() => {
    const onFocus = () => {
      filterRef.current?.focus();
      filterRef.current?.select();
    };
    window.addEventListener(FOCUS_FILTER_EVENT, onFocus);
    if (pendingFocus) {
      pendingFocus = false;
      onFocus();
    }
    return () => window.removeEventListener(FOCUS_FILTER_EVENT, onFocus);
  }, []);
  useEffect(() => {
    if (!pendingScroll) return;
    const key = pendingScroll;
    pendingScroll = null;
    window.setTimeout(() => {
      const el = scrollRef.current?.querySelector(`[data-section="${key}"]`);
      el?.scrollIntoView({ block: "start" });
    }, 0);
  }, []);

  const toggleSection = useCallback(
    (k: SectionKey) => {
      setSections((cur) => {
        const next = new Set(cur);
        if (next.has(k)) next.delete(k);
        else next.add(k);
        memoryOf(root).open = next;
        return next;
      });
    },
    [root],
  );
  // While filtering every section is open, so matches are never hidden.
  const isOpen = (k: SectionKey) => !!needle || sections.has(k);
  const toggleFolder = useCallback(
    (key: string) => {
      setFoldedState((cur) => {
        const next = new Set(cur);
        if (next.has(key)) next.delete(key);
        else next.add(key);
        memoryOf(root).folded = next;
        return next;
      });
    },
    [root],
  );

  const selectRef = useCallback(
    (ref: RefInfo) => {
      setSelKey(ref.full);
      useRepos.getState().select(root, { kind: "commit", sha: ref.sha }, true);
    },
    [root],
  );
  const selectStash = (s: StashInfo) => {
    setSelKey(`stash:${s.sha}`);
    useRepos.getState().select(root, { kind: "stash", sha: s.sha, index: s.index }, true);
  };

  const countLabel = (shown: RefInfo[], all: RefInfo[]) => {
    if (needle) return `${shown.length}`;
    const h = all.filter((r) => hidden.has(r.full)).length;
    return h ? `${all.length - h}/${all.length}` : `${all.length}`;
  };

  // Row lists: memoized on their inputs only (not on selection / hidden flags, applied while rendering).
  const localOpen = isOpen("local");
  const remoteOpen = isOpen("remote");
  const tagsOpen = isOpen("tags");
  const folderOpen = useCallback((key: string) => !!needle || !folded.has(key), [needle, folded]);
  const localRows = useMemo(() => {
    const out: SbRow[] = [];
    if (localOpen) flattenTree(buildTree(local, (r) => r.name), 0, "local", folderOpen, out);
    return out;
  }, [localOpen, local, folderOpen]);
  const remoteRows = useMemo(() => {
    const out: SbRow[] = [];
    if (!remoteOpen) return out;
    const names = [...(state?.remotes ?? [])];
    for (const r of g.remote) if (r.remote && !names.includes(r.remote)) names.push(r.remote);
    for (const name of names) {
      const refs = remote.filter((r) => r.remote === name);
      if (needle && refs.length === 0 && !filtered.match(name)) continue;
      const key = `remote:${name}`;
      const open = folderOpen(key);
      const fulls = g.remote.filter((r) => r.remote === name).map((r) => r.full);
      out.push({ kind: "remote", key, name, count: refs.length, fulls, open });
      if (open) flattenTree(buildTree(refs, (r) => r.name.slice(name.length + 1)), 1, key, folderOpen, out);
    }
    return out;
  }, [remoteOpen, state, g, remote, needle, filtered, folderOpen]);
  const tagRows = useMemo<SbRow[]>(
    () => tagsOpen ? tags.map((ref) => ({ kind: "ref", key: ref.full, ref, label: ref.name, depth: 0 })) : [],
    [tagsOpen, tags],
  );

  const renderRow = (row: SbRow) => {
    if (row.kind === "ref") {
      return (
        <RefRow
          key={row.key}
          root={root}
          refInfo={row.ref}
          label={row.label}
          depth={row.depth}
          hidden={hidden.has(row.ref.full)}
          selected={selKey === row.ref.full}
          byFull={byFull}
          onSelect={selectRef}
        />
      );
    }
    if (row.kind === "folder") {
      return <FolderRow key={row.key} rowKey={row.key} name={row.name} path={row.path} depth={row.depth} open={row.open} onToggle={toggleFolder} />;
    }
    const allHidden = row.fulls.length > 0 && row.fulls.every((f) => hidden.has(f));
    return (
      <RemoteRow key={row.key} root={root} rowKey={row.key} name={row.name} count={row.count} fulls={row.fulls} allHidden={allHidden} open={row.open} onToggle={toggleFolder} />
    );
  };

  return (
    <div className="sidebar">
      <div className="sb-header">
        <button className="icon-btn" title={t("collapseSidebar")} aria-label={t("collapseSidebar")} onClick={() => set({ sidebarCollapsed: true })}>
          <PanelLeftClose size={18} />
        </button>
        <span className="spacer" />
        <button
          className="sb-showall"
          disabled={hiddenCount === 0}
          title={hiddenCount ? t(hiddenCount === 1 ? "viewingHiddenTipOne" : "viewingHiddenTip", { n: hiddenCount }) : t("viewingAllTip")}
          onClick={() => showAllRefs(root)}
        >
          {t("showAll")}
        </button>
      </div>
      <div className="sb-filter">
        <input
          ref={filterRef}
          value={filter}
          spellCheck={false}
          maxLength={200}
          aria-label={t("filterAria")}
          placeholder={t("filterPlaceholder", { keys: isMac ? "⌘⌥F" : formatKeys(["mod", "alt", "F"]) })}
          onChange={(e) => setFilter(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape" && !isImeKey(e)) {
              e.stopPropagation();
              setFilter("");
              filterRef.current?.blur();
            }
          }}
        />
        {filter ? (
          <button className="sb-filter-x" title={t("clear")} aria-label={t("clearFilter")} onClick={() => setFilter("")}>
            <X size={15} />
          </button>
        ) : (
          <Search size={15} className="sb-filter-icon" />
        )}
      </div>
      <div className="sb-scroll" ref={scrollRef}>
        <Section k="worktrees" icon={<FolderGit2 size={16} />} title={wt("section")} count={String(needle ? worktrees.length : state?.worktrees?.length ?? 0)} open={isOpen("worktrees")} onToggle={toggleSection}
          onContextMenu={(e) => showMenu(e, worktreeSectionMenu(root))}
          action={
            <button
              className="sb-section-action"
              title={wt("add")}
              aria-label={wt("add")}
              onClick={(e) => {
                e.stopPropagation();
                void addWorktree(root);
              }}
            >
              <Plus size={15} />
            </button>
          }
        >
          {worktrees.length ? (
            worktrees.map((w) => <WorktreeRow key={w.path} root={root} wt={w} paddingLeft={indent(0)} />)
          ) : (
            <div className="sb-empty">{needle ? t("emptyNoMatch") : wt("empty")}</div>
          )}
        </Section>
        <Section
          k="prs"
          icon={<GitPullRequest size={16} />}
          title={prt("section")}
          count={String(prCount)}
          open={isOpen("prs")}
          onToggle={toggleSection}
          action={
            <button
              className="sb-section-action"
              disabled={prLoading || !state?.remotes.length}
              title={prt("refresh")}
              aria-label={prt("refresh")}
              onClick={(e) => {
                e.stopPropagation();
                void loadPrs(root, true);
              }}
            >
              <RefreshCw size={14} className={prLoading ? "spin" : undefined} />
            </button>
          }
        >
          <PullRequestsSection root={root} needle={needle} />
        </Section>
        <Section k="local" icon={<Laptop size={16} />} title={t("sectionLocal")} count={countLabel(local, g.local)} open={localOpen} onToggle={toggleSection}
          onContextMenu={(e) => showMenu(e, localSectionMenu(root))}
        >
          {localRows.length ? <RowList rows={localRows} render={renderRow} /> : <Empty filtered={!!needle} />}
        </Section>
        <Section k="remote" icon={<Cloud size={16} />} title={t("sectionRemote")} count={countLabel(remote, g.remote)} open={remoteOpen} onToggle={toggleSection}
          onContextMenu={(e) => showMenu(e, remoteSectionMenu(root))}
          action={
            <button
              className="sb-section-action"
              title={t("addRemote")}
              aria-label={t("addRemote")}
              onClick={(e) => {
                e.stopPropagation();
                void ops.addRemote(root);
              }}
            >
              <Plus size={15} />
            </button>
          }
        >
          {remoteRows.length ? <RowList rows={remoteRows} render={renderRow} /> : <Empty filtered={!!needle} />}
        </Section>
        <Section k="stashes" icon={<Archive size={16} />} title={t("sectionStashes")} count={String(stashes.length)} open={isOpen("stashes")} onToggle={toggleSection}>
          {stashes.length ? (
            stashes.map((s) => (
              <div
                key={s.sha}
                className={`sb-row sb-stash${selKey === `stash:${s.sha}` ? " selected" : ""}`}
                style={{ paddingLeft: indent(0) }}
                title={`stash@{${s.index}} · ${shortSha(s.sha)} · ${relativeTime(s.time)}\n${s.message}`}
                onClick={() => selectStash(s)}
                onDoubleClick={() => void ops.stashApply(root, s.sha)}
                onContextMenu={(e) => {
                  selectStash(s);
                  showMenu(e, stashMenu(root, s));
                }}
              >
                <Archive size={16} className="sb-icon" />
                <span className="sb-stash-idx">{s.index}</span>
                <span className="sb-name ellipsis">{s.message}</span>
              </div>
            ))
          ) : (
            <Empty filtered={!!needle} />
          )}
        </Section>
        <Section k="tags" icon={<Tag size={16} />} title={t("sectionTags")} count={countLabel(tags, g.tags)} open={tagsOpen} onToggle={toggleSection}>
          {tagRows.length ? <RowList rows={tagRows} render={renderRow} /> : <Empty filtered={!!needle} />}
        </Section>
        {(state?.submodules.length ?? 0) > 0 && (
          <Section k="submodules" icon={<Layers size={16} />} title={t("sectionSubmodules")} count={String(submodules.length)} open={isOpen("submodules")} onToggle={toggleSection}>
            {submodules.map((p) => (
              <div
                key={p}
                className="sb-row"
                style={{ paddingLeft: indent(0) }}
                title={t("submoduleTip", { path: p })}
                onDoubleClick={() => {
                  const sep = root.includes("\\") && !root.includes("/") ? "\\" : "/";
                  void useRepos.getState().openRepo(`${root.replace(/[\\/]+$/, "")}${sep}${p}`);
                }}
              >
                <Layers size={16} className="sb-icon" />
                <span className="sb-name ellipsis">{p}</span>
              </div>
            ))}
          </Section>
        )}
      </div>
      <div className="sb-bottom">
        <button className="sb-cleanup" title={ct("openTip")} onClick={() => openBranchCleanup(root)}>
          <BrushCleaning size={16} aria-hidden />
          <span className="ellipsis">{ct("open")}</span>
        </button>
      </div>
    </div>
  );
}

/** Rows of one section; long lists (thousands of branches / tags) only render what is on screen. */
function RowList({ rows, render }: { rows: SbRow[]; render: (r: SbRow) => ReactNode }) {
  const listRef = useRef<HTMLDivElement>(null);
  const virtual = rows.length > VIRTUAL_MIN;
  const [first, last] = useVisibleRows(listRef, rows.length, ROW_H, virtual);
  if (!virtual) return <>{rows.map(render)}</>;
  return (
    <div ref={listRef} style={{ height: rows.length * ROW_H, position: "relative" }}>
      <div style={{ height: first * ROW_H }} />
      {rows.slice(first, last).map(render)}
    </div>
  );
}

function Empty({ filtered }: { filtered: boolean }) {
  const t = useT(m);
  return <div className="sb-empty">{filtered ? t("emptyNoMatch") : t("empty")}</div>;
}

function Section({
  k, icon, title, count, open, onToggle, action, onContextMenu, children,
}: {
  k: SectionKey; icon: ReactNode; title: string; count: string; open: boolean; onToggle: (k: SectionKey) => void;
  /** button shown in the header, before the count */
  action?: ReactNode; onContextMenu?: (e: ReactMouseEvent) => void; children: ReactNode;
}) {
  const showCounts = useSettings((s) => s.sidebarCounts);
  return (
    <div className="sb-section" data-section={k}>
      <div className="sb-section-head" role="button" aria-expanded={open} onClick={() => onToggle(k)} onContextMenu={onContextMenu}>
        {open ? <ChevronDown size={15} className="sb-caret" /> : <ChevronRight size={15} className="sb-caret" />}
        {icon}
        <span className="sb-section-title">{title}</span>
        <span className="spacer" />
        {action}
        {showCounts && <span className="sb-section-count">{count}</span>}
      </div>
      {open && <div className="sb-section-body">{children}</div>}
    </div>
  );
}

// ---------------------------------------------------------------- rows (memoized: props are stable)
const FolderRow = memo(function FolderRow({
  rowKey, name, path, depth, open, onToggle,
}: {
  rowKey: string; name: string; path: string; depth: number; open: boolean; onToggle: (key: string) => void;
}) {
  return (
    <div className="sb-row sb-folder" style={{ paddingLeft: indent(depth) }} onClick={() => onToggle(rowKey)} title={path}>
      {open ? <ChevronDown size={14} className="sb-caret" /> : <ChevronRight size={14} className="sb-caret" />}
      {open ? <FolderOpen size={16} className="sb-icon" /> : <Folder size={16} className="sb-icon" />}
      <span className="sb-name ellipsis">{name}</span>
    </div>
  );
});

const RemoteRow = memo(function RemoteRow({
  root, rowKey, name, count, fulls, allHidden, open, onToggle,
}: {
  root: string; rowKey: string; name: string; count: number; fulls: string[]; allHidden: boolean; open: boolean; onToggle: (key: string) => void;
}) {
  const t = useT(m);
  const showCounts = useSettings((s) => s.sidebarCounts);
  return (
    <div
      className={`sb-row sb-folder sb-remote${allHidden ? " hidden" : ""}`}
      style={{ paddingLeft: indent(0) }}
      onClick={() => onToggle(rowKey)}
      onContextMenu={(e) => showMenu(e, remoteNodeMenu(root, name, fulls, allHidden))}
    >
      {open ? <ChevronDown size={14} className="sb-caret" /> : <ChevronRight size={14} className="sb-caret" />}
      <Globe size={16} className="sb-icon" />
      <span className="sb-name ellipsis">{name}</span>
      {showCounts && <span className="sb-count">{count}</span>}
      <button
        className={`sb-eye${allHidden ? " on" : ""}`}
        title={allHidden ? t("showAllInGraph") : t("hideAllInGraph")}
        disabled={fulls.length === 0}
        onClick={(e) => {
          e.stopPropagation();
          setRefsHidden(root, fulls, !allHidden);
        }}
      >
        {allHidden ? <EyeOff size={15} /> : <Eye size={15} />}
      </button>
    </div>
  );
});

// ---------------------------------------------------------------- ref row
const RefRow = memo(function RefRow({
  root, refInfo: ref, label, depth, hidden, selected, byFull, onSelect,
}: {
  root: string; refInfo: RefInfo; label: string; depth: number; hidden: boolean; selected: boolean;
  byFull: Map<string, RefInfo>; onSelect: (r: RefInfo) => void;
}) {
  const t = useT(m);
  const [over, setOver] = useState(false);
  const isBranch = ref.kind !== "tag";
  const acceptsDrop = ref.kind === "local";
  const menu = () => (ref.kind === "local" ? localMenu(root, ref, hidden) : ref.kind === "remote" ? remoteMenu(root, ref, hidden) : tagMenu(root, ref, hidden));
  const tip = [
    ref.name,
    ref.upstream ? t("upstreamTip", { upstream: ref.upstream }) + (ref.gone ? t("upstreamGoneSuffix") : "") : null,
    ref.ahead || ref.behind ? t("aheadBehindTip", { ahead: ref.ahead, behind: ref.behind }) : null,
    shortSha(ref.sha),
    hidden ? t("hiddenInGraphTip") : null,
  ]
    .filter(Boolean)
    .join("\n");

  return (
    <div
      className={`sb-row sb-ref${ref.isHead ? " head" : ""}${hidden ? " hidden" : ""}${selected ? " selected" : ""}${over ? " drop-over" : ""}`}
      style={{ paddingLeft: indent(depth) + 12 }}
      title={tip}
      draggable={isBranch}
      onDragStart={(e) => {
        e.dataTransfer.setData(REF_MIME, ref.full);
        e.dataTransfer.setData("text/plain", ref.name);
        e.dataTransfer.effectAllowed = "copyMove";
      }}
      onDragOver={
        acceptsDrop
          ? (e) => {
              if (!e.dataTransfer.types.includes(REF_MIME)) return;
              e.preventDefault();
              e.dataTransfer.dropEffect = "move";
              if (!over) setOver(true);
            }
          : undefined
      }
      onDragLeave={acceptsDrop ? () => setOver(false) : undefined}
      onDrop={
        acceptsDrop
          ? (e) => {
              setOver(false);
              const src = byFull.get(e.dataTransfer.getData(REF_MIME));
              if (!src || src.full === ref.full || src.kind === "tag") return;
              e.preventDefault();
              showMenu(e, dropMenu(root, src, ref));
            }
          : undefined
      }
      onClick={() => onSelect(ref)}
      onDoubleClick={() => {
        if (isBranch && !ref.isHead) void ops.checkout(root, { ref });
      }}
      onContextMenu={(e) => {
        onSelect(ref);
        showMenu(e, menu());
      }}
    >
      {ref.isHead ? (
        <Check size={15} className="sb-icon sb-head-icon" />
      ) : ref.kind === "tag" ? (
        <Tag size={15} className="sb-icon" />
      ) : (
        <GitBranch size={15} className="sb-icon" />
      )}
      <span className="sb-name ellipsis">{label}</span>
      {ref.gone && (
        <span className="sb-gone" title={t("upstreamGone")}>
          <CloudOff size={14} />
        </span>
      )}
      {(ref.ahead > 0 || ref.behind > 0) && (
        <span className="sb-ab">
          {ref.ahead > 0 && `${ref.ahead}↑`}
          {ref.ahead > 0 && ref.behind > 0 && " "}
          {ref.behind > 0 && `${ref.behind}↓`}
        </span>
      )}
      <button
        className={`sb-eye${hidden ? " on" : ""}`}
        title={hidden ? t("showInGraph") : t("hideInGraph")}
        onClick={(e) => {
          e.stopPropagation();
          setRefsHidden(root, [ref.full], !hidden);
        }}
        onDoubleClick={(e) => e.stopPropagation()}
      >
        {hidden ? <EyeOff size={15} /> : <Eye size={15} />}
      </button>
    </div>
  );
});
