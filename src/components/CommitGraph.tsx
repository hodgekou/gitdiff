// Commit graph: virtualized table (BRANCH/TAG | GRAPH | MESSAGE | AUTHOR | DATE | SHA) with the
// lane graph drawn on a canvas covering only the visible rows of the GRAPH column.
import "../styles/graph.css";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent } from "react";
import { Archive, GitCommitHorizontal, Loader2, Pencil } from "lucide-react";
import type { Commit, StashInfo } from "../api/git";
import { computeGraph } from "../lib/graph";
import { laneColor } from "../lib/colors";
import { compactDate, formatDate, shortSha } from "../lib/format";
import { useRepos, repos, type Selection } from "../store/repo";
import { useSettings, type Columns } from "../store/settings";
import { showMenu } from "./ui";
import { buildItems, changeCount, groupRefs, itemMatches, selectionKey, type GraphItem, type RefGroup } from "./graph/model";
import { drawGraph, fitLaneWidth, graphWidthFor, visibleLanes, LANE_W, MIN_LANE_W } from "./graph/draw";
import { RefCell } from "./graph/RefCell";
import { rowMenu } from "./graph/menus";

const OVERSCAN = 8;
const MIN_COL = 40;
const EMPTY_COMMITS: Commit[] = [];
const EMPTY_STASHES: StashInfo[] = [];
const EMPTY_GROUPS = new Map<string, RefGroup[]>();
/** scrollTop per repo, so switching tabs keeps the position */
const scrollMemory = new Map<string, number>();

function readRowH(): number {
  const v = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--row-h"));
  return v > 0 ? v : 28;
}

/** window.devicePixelRatio, updated when it changes (native webview zoom, moving to another display). */
function useDevicePixelRatio(): number {
  const [dpr, setDpr] = useState(() => window.devicePixelRatio || 1);
  useEffect(() => {
    const mq = window.matchMedia(`(resolution: ${dpr}dppx)`);
    const on = () => setDpr(window.devicePixelRatio || 1);
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, [dpr]);
  return dpr;
}

function selectionOf(item: GraphItem): Selection {
  if (item.kind === "wip") return { kind: "wip" };
  if (item.kind === "stash") return { kind: "stash", sha: item.stash.sha, index: item.stash.index };
  return { kind: "commit", sha: item.commit.sha };
}

export default function CommitGraph() {
  const root = useRepos((s) => s.active);
  if (!root) return null;
  return <GraphView key={root} root={root} />;
}

function GraphView({ root }: { root: string }) {
  const repo = useRepos((s) => s.repos[root]);
  const userCols = useSettings((s) => s.columns);
  const hiddenList = useSettings((s) => s.hiddenRefs[root]);
  const theme = useSettings((s) => s.theme);
  const dpr = useDevicePixelRatio();

  const commits = repo?.commits ?? EMPTY_COMMITS;
  const state = repo?.state ?? null;
  const stashes = state?.stashes ?? EMPTY_STASHES;
  const headSha = state?.head.sha ?? null;
  const wipCount = changeCount(repo?.status ?? null);
  const hasWip = wipCount > 0;

  // Structure only depends on commits, stash shas, WIP presence and HEAD (status refreshes
  // often; the 50k-row layout must not be recomputed for every file change).
  const stashSig = stashes.map((s) => `${s.index}:${s.sha}`).join(",");
  const items = useMemo(
    () => buildItems(commits, stashes, hasWip, headSha),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [commits, stashSig, hasWip, headSha],
  );
  const layout = useMemo(() => computeGraph(items.map((i) => i.node)), [items]);
  const indexByKey = useMemo(() => new Map(items.map((it, i) => [it.key, i])), [items]);
  const refsBySha = useMemo(
    () => (state ? groupRefs(state.refs, new Set(hiddenList ?? [])) : EMPTY_GROUPS),
    [state, hiddenList],
  );

  const selectedIndex = indexByKey.get(selectionKey(repo?.selection ?? null) ?? "") ?? -1;
  const query = (repo?.search ?? "").trim().toLowerCase();
  const hasMore = commits.length > 0 && !!repo && commits.length >= repo.logLimit;
  const total = items.length + (hasMore ? 1 : 0);

  // ------------------------------------------------------------ viewport
  const [rowH] = useState(readRowH);
  const scroller = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [scrollTop, setScrollTop] = useState(() => scrollMemory.get(root) ?? 0);
  const [viewH, setViewH] = useState(600);
  const [scrollbarW, setScrollbarW] = useState(0);
  const [viewW, setViewW] = useState(1000);
  const [themeTick, setThemeTick] = useState(0);

  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    el.scrollTop = scrollMemory.get(root) ?? 0;
    const measure = () => {
      setViewH(el.clientHeight);
      setViewW(el.clientWidth);
      setScrollbarW(el.offsetWidth - el.clientWidth);
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [root, items.length === 0]);

  // Redraw when the OS color scheme flips (theme "system").
  useEffect(() => {
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const on = () => setThemeTick((t) => t + 1);
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, []);

  // Fit columns to the available width so the message column stays readable.
  const cols = useMemo(() => fitColumns(userCols, viewW, layout.maxWidth), [userCols, viewW, layout.maxWidth]);
  // Lanes are compressed (down to MIN_LANE_W) before any is clipped; clipped lanes get a marker.
  const laneW = fitLaneWidth(cols.graph, layout.maxWidth);
  const hiddenLanes = layout.maxWidth - visibleLanes(cols.graph, laneW, layout.maxWidth);

  const start = Math.max(0, Math.floor(scrollTop / rowH) - OVERSCAN);
  const end = Math.min(items.length, Math.ceil((scrollTop + viewH) / rowH) + OVERSCAN);

  const isDimmed = useCallback(
    (i: number) => query !== "" && !!items[i] && !itemMatches(items[i], query),
    [items, query],
  );
  const hasRefs = useCallback(
    (i: number) => items[i]?.kind === "commit" && refsBySha.has(items[i].key),
    [items, refsBySha],
  );

  // ------------------------------------------------------------ canvas
  useLayoutEffect(() => {
    const cv = canvas.current;
    if (!cv || end <= start) return;
    drawGraph({
      canvas: cv,
      width: cols.graph,
      height: (end - start) * rowH,
      // devicePixelRatio already includes the native webview zoom
      scale: dpr,
      rowH,
      start,
      end,
      items,
      layout,
      selected: selectedIndex,
      isDimmed,
      hasRefs,
      bg: getComputedStyle(cv).getPropertyValue("--bg").trim() || "#ffffff",
      laneW,
    });
  }, [start, end, items, layout, selectedIndex, isDimmed, hasRefs, cols.graph, laneW, rowH, dpr, theme, themeTick]);

  // ------------------------------------------------------------ scrolling helpers
  const ensureVisible = useCallback(
    (index: number, center: boolean) => {
      const el = scroller.current;
      if (!el || index < 0) return;
      const top = index * rowH;
      const view = el.clientHeight;
      if (top >= el.scrollTop && top + rowH <= el.scrollTop + view) return;
      el.scrollTop = center ? top - view / 2 + rowH / 2 : top < el.scrollTop ? top : top + rowH - view;
    },
    [rowH],
  );

  // The toolbar (search Enter, etc.) bumps scrollToken to bring the selection into view.
  const scrollToken = repo?.scrollToken ?? 0;
  const lastToken = useRef(scrollToken);
  useEffect(() => {
    if (lastToken.current === scrollToken) return;
    lastToken.current = scrollToken;
    ensureVisible(selectedIndex, true);
  }, [scrollToken, selectedIndex, ensureVisible]);

  const selectIndex = useCallback(
    (i: number) => {
      const it = items[i];
      if (it) repos().select(root, selectionOf(it));
    },
    [items, root],
  );

  // ------------------------------------------------------------ events (delegated)
  const rowIndexOf = (e: ReactMouseEvent) => {
    const el = (e.target as HTMLElement).closest<HTMLElement>("[data-row]");
    return el ? Number(el.dataset.row) : -1;
  };
  const onClick = (e: ReactMouseEvent) => {
    const i = rowIndexOf(e);
    if (i >= 0) selectIndex(i);
  };
  const onContextMenu = (e: ReactMouseEvent) => {
    const i = rowIndexOf(e);
    const it = items[i];
    if (!it) return;
    selectIndex(i);
    showMenu(e, rowMenu(root, it, refsBySha.get(it.key) ?? []));
  };
  const onKeyDown = (e: ReactKeyboardEvent) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    if (items.length === 0) return;
    e.preventDefault();
    const cur = selectedIndex;
    const next =
      cur < 0 ? 0 : Math.max(0, Math.min(items.length - 1, cur + (e.key === "ArrowDown" ? 1 : -1)));
    selectIndex(next);
    ensureVisible(next, false);
  };

  const [loadingMore, setLoadingMore] = useState(false);
  const loadMore = async () => {
    setLoadingMore(true);
    try {
      await repos().loadMore(root);
    } finally {
      setLoadingMore(false);
    }
  };

  if (!repo) return null;

  // ------------------------------------------------------------ empty states
  if (items.length === 0) {
    return (
      <div className="cg">
        <Header cols={cols} scrollbarW={0} hiddenLanes={0} />
        {repo.loading ? (
          <div className="empty">
            <Loader2 size={16} className="spin" />
            &nbsp;正在加载提交…
          </div>
        ) : (
          <div className="empty cg-empty">
            <GitCommitHorizontal size={40} strokeWidth={1.2} />
            <div className="cg-empty-title">这个仓库还没有任何提交</div>
            <div className="small">修改文件后在右侧暂存并提交，提交历史就会显示在这里。</div>
          </div>
        )}
      </div>
    );
  }

  const rows = [];
  for (let i = start; i < end; i++) {
    const it = items[i];
    rows.push(
      <Row
        key={it.key}
        root={root}
        index={i}
        item={it}
        top={i * rowH}
        rowH={rowH}
        cols={cols}
        color={laneColor(layout.rows[i].lane)}
        groups={it.kind === "commit" ? refsBySha.get(it.key) : undefined}
        selected={i === selectedIndex}
        dim={isDimmed(i)}
        wipCount={it.kind === "wip" ? wipCount : 0}
      />,
    );
  }

  return (
    <div className="cg">
      <Header cols={cols} scrollbarW={scrollbarW} hiddenLanes={hiddenLanes} />
      <div
        className="cg-body"
        ref={scroller}
        tabIndex={0}
        onScroll={(e) => {
          const t = e.currentTarget.scrollTop;
          scrollMemory.set(root, t);
          setScrollTop(t);
        }}
        onKeyDown={onKeyDown}
        onClick={onClick}
        onContextMenu={onContextMenu}
      >
        <div className="cg-inner" style={{ height: total * rowH }}>
          {rows}
          {end > start && (
            <canvas
              ref={canvas}
              className="cg-canvas"
              style={{ left: cols.ref, top: start * rowH, width: cols.graph, height: (end - start) * rowH }}
            />
          )}
          {hasMore && (
            <div className="cg-more" style={{ top: items.length * rowH, height: rowH }}>
              <button className="btn btn-sm" disabled={loadingMore} onClick={(e) => { e.stopPropagation(); void loadMore(); }}>
                {loadingMore && <Loader2 size={12} className="spin" />}
                加载更多提交
              </button>
              <span className="faint small">已显示 {commits.length} 个提交</span>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- row

interface RowProps {
  root: string;
  index: number;
  item: GraphItem;
  top: number;
  rowH: number;
  cols: Columns;
  color: string;
  groups: RefGroup[] | undefined;
  selected: boolean;
  dim: boolean;
  wipCount: number;
}

const Row = memo(function Row({ root, index, item, top, rowH, cols, color, groups, selected, dim, wipCount }: RowProps) {
  let message, author = "", date = "", shortDate = "", sha = "", title: string | undefined;
  if (item.kind === "wip") {
    message = (
      <>
        <span className="cg-wip-label">// WIP</span>
        <span className="cg-wip-count" title={`${wipCount} 个文件有改动`}>
          <Pencil size={12} />
          {wipCount}
        </span>
      </>
    );
  } else if (item.kind === "stash") {
    const s = item.stash;
    message = (
      <>
        <Archive size={13} className="cg-stash-icon" />
        <span className="ellipsis cg-stash-msg">{s.message}</span>
      </>
    );
    date = formatDate(s.time);
    shortDate = compactDate(s.time);
    sha = shortSha(s.sha);
    title = `stash@{${s.index}}: ${s.message}`;
  } else {
    const c = item.commit;
    message = <span className="ellipsis">{c.subject}</span>;
    author = c.author;
    date = formatDate(c.commitTime);
    shortDate = compactDate(c.commitTime);
    sha = shortSha(c.sha);
    title = c.subject;
  }
  const cls = `cg-row cg-${item.kind}${selected ? " selected" : ""}${dim ? " dim" : ""}`;
  const style: CSSProperties = { top, height: rowH };
  return (
    <div className={cls} data-row={index} style={style}>
      <div className="cg-cell cg-ref" style={{ width: cols.ref }}>
        {groups && groups.length > 0 && <RefCell root={root} groups={groups} color={color} />}
      </div>
      <div className="cg-cell cg-graph" style={{ width: cols.graph }} />
      <div className="cg-cell cg-msg" style={{ borderLeftColor: color }} title={title}>
        {message}
      </div>
      <div className="cg-cell cg-author ellipsis" style={{ width: cols.author }} title={author || undefined}>
        {author}
      </div>
      <div
        className="cg-cell cg-date ellipsis"
        style={{ width: cols.date }}
        title={item.kind === "commit" ? `作者时间 ${formatDate(item.commit.time)}\n提交时间 ${date}` : undefined}
      >
        {shortDate}
      </div>
      <div className="cg-cell cg-sha mono" style={{ width: cols.sha }}>
        {sha}
      </div>
    </div>
  );
});

// ---------------------------------------------------------------- header + column resizing

type ColKey = keyof Columns;

function Header({ cols, scrollbarW, hiddenLanes }: { cols: Columns; scrollbarW: number; hiddenLanes: number }) {
  return (
    <div className="cg-header" style={{ paddingRight: scrollbarW }}>
      <div className="cg-hcell" style={{ width: cols.ref }}>
        分支 / 标签
        <ColResizer col="ref" edge="right" />
      </div>
      <div className="cg-hcell" style={{ width: cols.graph }}>
        图谱
        {hiddenLanes > 0 && (
          <span className="cg-lanes-hidden" title={`还有 ${hiddenLanes} 条泳道放不下（右侧 ▸ 标出节点在其中的提交）。拖宽图谱列即可显示。`}>
            +{hiddenLanes}
          </span>
        )}
        <ColResizer col="graph" edge="right" />
      </div>
      <div className="cg-hcell cg-hmsg">提交信息</div>
      <div className="cg-hcell" style={{ width: cols.author }}>
        <ColResizer col="author" edge="left" />
        作者
      </div>
      <div className="cg-hcell" style={{ width: cols.date }}>
        <ColResizer col="date" edge="left" />
        提交时间
      </div>
      <div className="cg-hcell" style={{ width: cols.sha }}>
        <ColResizer col="sha" edge="left" />
        SHA
      </div>
    </div>
  );
}

/**
 * Drag handle on a column edge. Columns left of the (flexible) message column resize from
 * their right edge, columns right of it from their left edge.
 */
function ColResizer({ col, edge }: { col: ColKey; edge: "left" | "right" }) {
  return (
    <div
      className={`cg-resizer cg-resizer-${edge}`}
      onClick={(e) => e.stopPropagation()}
      onMouseDown={(e) => {
        e.preventDefault();
        e.stopPropagation();
        const startX = e.clientX;
        const startW = useSettings.getState().columns[col];
        const move = (ev: MouseEvent) => {
          const d = ev.clientX - startX;
          const w = Math.max(MIN_COL, Math.min(800, Math.round(edge === "right" ? startW + d : startW - d)));
          const cur = useSettings.getState().columns;
          if (cur[col] !== w) useSettings.getState().set({ columns: { ...cur, [col]: w } });
        };
        const up = () => {
          window.removeEventListener("mousemove", move);
          window.removeEventListener("mouseup", up);
          document.body.classList.remove("dragging-x");
        };
        document.body.classList.add("dragging-x");
        window.addEventListener("mousemove", move);
        window.addEventListener("mouseup", up);
      }}
    />
  );
}

const MIN_MESSAGE = 220;

/**
 * Effective column widths for the current viewport. The user's widths are kept when they
 * fit; otherwise the text columns give up space first (ref, author, date, sha) and the
 * graph shrinks last — lanes cut off hide commit nodes, which is worse than a truncated
 * branch name — so the message column keeps at least MIN_MESSAGE pixels.
 */
function fitColumns(c: Columns, width: number, lanes: number): Columns {
  // Grow the graph to fit its lanes at full width (up to max(user width, 320px)), and at least far
  // enough for all lanes at the compressed MIN_LANE_W; never below 48px.
  const full = graphWidthFor(lanes, LANE_W);
  const compressed = graphWidthFor(lanes, MIN_LANE_W);
  const out = { ...c, graph: Math.max(48, Math.min(full, Math.max(c.graph, 320, compressed))) };
  const fixed = () => out.ref + out.graph + out.author + out.date + out.sha;
  const shrink: [keyof Columns, number][] = [
    ["ref", 120],
    ["author", 80],
    ["date", 96],
    ["ref", 90],
    ["sha", 56],
    ["author", 64],
    ["date", 80],
    ["graph", 48],
  ];
  for (const [k, min] of shrink) {
    const deficit = fixed() + MIN_MESSAGE - width;
    if (deficit <= 0) break;
    out[k] = Math.max(min, out[k] - deficit);
  }
  return out;
}
