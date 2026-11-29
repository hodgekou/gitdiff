// Left panel: local/remote branches, stashes, tags, submodules. Collapses into an icon rail.
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  Archive, Check, ChevronDown, ChevronRight, Cloud, CloudOff, Eye, EyeOff, Folder, FolderOpen, GitBranch, Globe,
  Laptop, Layers, PanelLeftClose, PanelLeftOpen, Search, Tag, X,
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
  REF_MIME, dropMenu, localMenu, remoteMenu, remoteNodeMenu, setRefsHidden, showAllRefs, stashMenu, tagMenu,
} from "./sidebar/menus";
import "../styles/sidebar.css";

type SectionKey = "local" | "remote" | "stashes" | "tags" | "submodules";
const SECTIONS_KEY = "gitdiff.sidebar.sections.v1";

function loadSections(): Partial<Record<SectionKey, boolean>> {
  try {
    const raw = localStorage.getItem(SECTIONS_KEY);
    const v = raw ? JSON.parse(raw) : {};
    return v && typeof v === "object" ? v : {};
  } catch {
    return {};
  }
}
function saveSections(v: Partial<Record<SectionKey, boolean>>) {
  try {
    localStorage.setItem(SECTIONS_KEY, JSON.stringify(v));
  } catch {
    /* storage unavailable */
  }
}

/** Filter text and folded folders, remembered per repo across tab switches (module memory, not persisted). */
interface PanelMemory { filter: string; folded: Set<string> }
const panelMemory = new Map<string, PanelMemory>();
function memoryOf(root: string): PanelMemory {
  // Forget repos whose tab was closed.
  const open = new Set(useRepos.getState().tabs);
  for (const k of panelMemory.keys()) if (!open.has(k) && k !== root) panelMemory.delete(k);
  let m = panelMemory.get(root);
  if (!m) panelMemory.set(root, (m = { filter: "", folded: new Set() }));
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
  return g;
}

export default function Sidebar() {
  const root = useRepos((s) => s.active);
  const state = useRepos((s) => (s.active ? s.repos[s.active]?.state ?? null : null));
  const collapsed = useSettings((s) => s.sidebarCollapsed);
  if (!root) return null;
  return collapsed ? <Rail state={state} /> : <Panel key={root} root={root} state={state} />;
}

// ---------------------------------------------------------------- collapsed rail
function Rail({ state }: { state: RepoState | null }) {
  const set = useSettings((s) => s.set);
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
    saveSections({ ...loadSections(), [key]: false });
    pendingScroll = key;
    set({ sidebarCollapsed: false });
  };
  const items: { key: SectionKey; icon: ReactNode; count: number; title: string }[] = [
    { key: "local", icon: <Laptop size={20} />, count: g.local.length, title: "本地分支" },
    { key: "remote", icon: <Cloud size={20} />, count: g.remote.length, title: "远程分支" },
    { key: "stashes", icon: <Archive size={20} />, count: state?.stashes.length ?? 0, title: "Stashes" },
    { key: "tags", icon: <Tag size={20} />, count: g.tags.length, title: "标签" },
  ];
  if (state?.submodules.length) items.push({ key: "submodules", icon: <Layers size={20} />, count: state.submodules.length, title: "子模块" });
  return (
    <div className="sb-rail">
      <button className="sb-rail-toggle" title="展开侧边栏" onClick={() => set({ sidebarCollapsed: false })}>
        <PanelLeftOpen size={20} />
      </button>
      {items.map((it) => (
        <button key={it.key} className="sb-rail-item" title={`${it.title} (${it.count})`} onClick={() => expand(it.key)}>
          {it.icon}
          <span>{it.count}</span>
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
  const set = useSettings((s) => s.set);
  const hiddenList = useSettings((s) => s.hiddenRefs[root]);
  // Panel is keyed by root: state starts from this repo's memory and is written back on change.
  const [filter, setFilterState] = useState(() => memoryOf(root).filter);
  const [sections, setSections] = useState(loadSections);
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
  const filtered = useMemo(() => {
    const match = (s: string) => !needle || s.toLowerCase().includes(needle);
    return {
      match,
      local: g.local.filter((r) => match(r.name)),
      remote: g.remote.filter((r) => match(r.name)),
      tags: g.tags.filter((r) => match(r.name)),
      stashes: (state?.stashes ?? []).filter((s) => match(s.message) || match(`stash@{${s.index}}`)),
      submodules: (state?.submodules ?? []).filter(match),
    };
  }, [g, state, needle]);
  const { local, remote, tags, stashes, submodules } = filtered;

  const { visibleCount, total } = useMemo(() => {
    const all = [...g.local, ...g.remote, ...g.tags];
    return { visibleCount: all.filter((r) => !hidden.has(r.full)).length, total: all.length };
  }, [g, hidden]);
  const hiddenCount = total - visibleCount;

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

  const toggleSection = useCallback((k: SectionKey) => {
    setSections((cur) => {
      const next = { ...cur, [k]: !cur[k] };
      saveSections(next);
      return next;
    });
  }, []);
  const isOpen = (k: SectionKey) => !!needle || !sections[k];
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
  const tagRows = useMemo(() => {
    const out: SbRow[] = [];
    if (tagsOpen) flattenTree(buildTree(tags, (r) => r.name), 0, "tags", folderOpen, out);
    return out;
  }, [tagsOpen, tags, folderOpen]);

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
        <button className="icon-btn" title="收起侧边栏" aria-label="收起侧边栏" onClick={() => set({ sidebarCollapsed: true })}>
          <PanelLeftClose size={18} />
        </button>
        <span className="sb-viewing" title={hiddenCount ? `${hiddenCount} 个引用已在提交图中隐藏` : "全部引用可见"}>
          Viewing <b>{visibleCount}/{total}</b>
        </span>
        <span className="spacer" />
        <button className="sb-showall" disabled={hiddenCount === 0} onClick={() => showAllRefs(root)}>
          Show All
        </button>
      </div>
      <div className="sb-filter">
        <input
          ref={filterRef}
          value={filter}
          spellCheck={false}
          maxLength={200}
          aria-label="过滤分支、标签和 stash"
          placeholder={`过滤 (${isMac ? "⌘⌥F" : formatKeys(["mod", "alt", "F"])})`}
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
          <button className="sb-filter-x" title="清空" aria-label="清空过滤" onClick={() => setFilter("")}>
            <X size={15} />
          </button>
        ) : (
          <Search size={15} className="sb-filter-icon" />
        )}
      </div>
      <div className="sb-scroll" ref={scrollRef}>
        <Section k="local" icon={<Laptop size={16} />} title="LOCAL" count={countLabel(local, g.local)} open={localOpen} onToggle={toggleSection}>
          {localRows.length ? <RowList rows={localRows} render={renderRow} /> : <Empty filtered={!!needle} />}
        </Section>
        <Section k="remote" icon={<Cloud size={16} />} title="REMOTE" count={countLabel(remote, g.remote)} open={remoteOpen} onToggle={toggleSection}>
          {remoteRows.length ? <RowList rows={remoteRows} render={renderRow} /> : <Empty filtered={!!needle} />}
        </Section>
        <Section k="stashes" icon={<Archive size={16} />} title="STASHES" count={String(stashes.length)} open={isOpen("stashes")} onToggle={toggleSection}>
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
        <Section k="tags" icon={<Tag size={16} />} title="TAGS" count={countLabel(tags, g.tags)} open={tagsOpen} onToggle={toggleSection}>
          {tagRows.length ? <RowList rows={tagRows} render={renderRow} /> : <Empty filtered={!!needle} />}
        </Section>
        {(state?.submodules.length ?? 0) > 0 && (
          <Section k="submodules" icon={<Layers size={16} />} title="SUBMODULES" count={String(submodules.length)} open={isOpen("submodules")} onToggle={toggleSection}>
            {submodules.map((p) => (
              <div
                key={p}
                className="sb-row"
                style={{ paddingLeft: indent(0) }}
                title={`${p}\n双击在新标签页打开`}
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
  return <div className="sb-empty">{filtered ? "无匹配" : "无"}</div>;
}

function Section({
  k, icon, title, count, open, onToggle, children,
}: {
  k: SectionKey; icon: ReactNode; title: string; count: string; open: boolean; onToggle: (k: SectionKey) => void; children: ReactNode;
}) {
  return (
    <div className="sb-section" data-section={k}>
      <div className="sb-section-head" role="button" aria-expanded={open} onClick={() => onToggle(k)}>
        {open ? <ChevronDown size={15} className="sb-caret" /> : <ChevronRight size={15} className="sb-caret" />}
        {icon}
        <span className="sb-section-title">{title}</span>
        <span className="spacer" />
        <span className="sb-section-count">{count}</span>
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
      <span className="sb-count">{count}</span>
      <button
        className={`sb-eye${allHidden ? " on" : ""}`}
        title={allHidden ? "在提交图中显示全部" : "在提交图中隐藏全部"}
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
  const [over, setOver] = useState(false);
  const isBranch = ref.kind !== "tag";
  const acceptsDrop = ref.kind === "local";
  const menu = () => (ref.kind === "local" ? localMenu(root, ref, hidden) : ref.kind === "remote" ? remoteMenu(root, ref, hidden) : tagMenu(root, ref, hidden));
  const tip = [
    ref.name,
    ref.upstream ? `上游：${ref.upstream}${ref.gone ? "（已删除）" : ""}` : null,
    ref.ahead || ref.behind ? `领先 ${ref.ahead}，落后 ${ref.behind}` : null,
    shortSha(ref.sha),
    hidden ? "（已在提交图中隐藏）" : null,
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
        <span className="sb-gone" title="上游分支已被删除">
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
        title={hidden ? "在提交图中显示" : "在提交图中隐藏"}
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
