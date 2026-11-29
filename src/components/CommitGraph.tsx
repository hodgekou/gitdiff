// Commit graph: virtualized table (BRANCH/TAG | GRAPH | MESSAGE | AUTHOR | DATE | SHA) with the
// lane graph drawn on a canvas covering only the visible rows of the GRAPH column.
import "../styles/graph.css";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent } from "react";
import { Archive, GitCommitHorizontal, Loader2, Pencil } from "lucide-react";
import type { Commit, StashInfo } from "../api/git";
import { computeGraph, type GraphLayout } from "../lib/graph";
import { refMemo } from "../lib/refMemo";
import { scrollStep, stepWindow } from "../lib/rowWindow";
import { subscribeTheme } from "../lib/theme";
import { laneColor } from "../lib/colors";
import { compactDate, formatDate, shortSha } from "../lib/format";
import { useRepos, repos, type Selection } from "../store/repo";
import { useSettings, type Columns } from "../store/settings";
import { showMenu } from "./ui";
import { buildItems, changeCount, groupRefs, itemMatches, selectionKey, type GraphItem, type RefGroup } from "./graph/model";
import { drawGraph, fitLaneWidth, graphWidthFor, visibleLanes, LANE_W, MIN_LANE_W } from "./graph/draw";
import { RefCell } from "./graph/RefCell";
import { rowMenu } from "./graph/menus";
import { cssVar, fontOf, refCellWidth, textWidth, widestText } from "./graph/measure";
import { autoFitWidth, baseColumns, dragWidth, fitColumns, settleColumns, type ColKey } from "../lib/columns";
import { useT } from "../i18n";
import { m } from "../i18n/locales/graph";

const OVERSCAN = 8;
/** The rendered row window moves in steps of this many rows (re-render once per step, not per scroll event). */
const SCROLL_STEP = 8;
/** Rows scanned when auto-fitting the author / date column (names and dates repeat a lot). */
const AUTOFIT_SCAN = 5000;
const EMPTY_COMMITS: Commit[] = [];
const EMPTY_STASHES: StashInfo[] = [];
const EMPTY_GROUPS = new Map<string, RefGroup[]>();
/** scrollTop per repo, so switching tabs keeps the position */
const scrollMemory = new Map<string, number>();
/**
 * Items + lane layout per commits array (the store keeps the array while the log is unchanged): switching
 * back to a tab reuses them instead of recomputing a 50k-row layout. Freed with the array.
 */
const layoutMemo = refMemo<Commit[], { items: GraphItem[]; layout: GraphLayout }>();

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
  const t = useT(m);
  const repo = useRepos((s) => s.repos[root]);
  const userCols = useSettings((s) => s.columns);
  const hiddenList = useSettings((s) => s.hiddenRefs[root]);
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
  const { items, layout } = useMemo(
    () =>
      layoutMemo(commits, `${stashSig}|${hasWip}|${headSha}`, () => {
        const items = buildItems(commits, stashes, hasWip, headSha);
        return { items, layout: computeGraph(items.map((i) => i.node)) };
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [commits, stashSig, hasWip, headSha],
  );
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
  // Only the scroll step is state: scrolling within a step changes nothing that is rendered.
  const [step, setStep] = useState(() => scrollStep(scrollMemory.get(root) ?? 0, rowH, SCROLL_STEP));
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

  // Redraw (and re-read --bg) when the theme changes: data-theme attribute or the OS color scheme. The
  // attribute is observed rather than the setting, because App applies it in an effect after this render.
  useEffect(() => subscribeTheme(() => setThemeTick((t) => t + 1)), []);
  /** --bg for the current theme, read once per theme instead of getComputedStyle on every draw */
  const bgCache = useRef<{ tick: number; bg: string } | null>(null);

  // ------------------------------------------------------------ columns
  // Effective widths for the viewport (lib/columns.ts): the user's widths win; columns only give way
  // when the message column would get too narrow, never the one being dragged.
  const [dragCol, setDragCol] = useState<ColKey | null>(null);
  const graphNeeded = graphWidthFor(layout.maxWidth, LANE_W);
  const graphCompressed = graphWidthFor(layout.maxWidth, MIN_LANE_W);
  const cols = useMemo(
    () => fitColumns({ user: userCols, width: viewW, graphNeeded, graphCompressed, active: dragCol }),
    [userCols, viewW, graphNeeded, graphCompressed, dragCol],
  );
  // Latest values for the (stable) resize callbacks.
  const live = useRef({ cols, viewW, graphNeeded, graphCompressed, items, refsBySha });
  useLayoutEffect(() => {
    live.current = { cols, viewW, graphNeeded, graphCompressed, items, refsBySha };
  });

  const resize = useMemo<ResizeApi>(() => {
    const store = () => useSettings.getState();
    /** Persist `col` (and every column the fit had to narrow for it) as the user's widths. */
    const settle = (col: ColKey) => {
      const { viewW: width, graphNeeded: needed, graphCompressed: compressed } = live.current;
      const user = store().columns;
      const base = baseColumns(user, needed, compressed);
      const fitted = fitColumns({ user, width, graphNeeded: needed, graphCompressed: compressed, active: col });
      store().set({ columns: settleColumns(user, fitted, base, col) });
    };
    return {
      startWidth: (col) => live.current.cols[col],
      move: (col, w) => {
        setDragCol(col);
        const cur = store().columns;
        if (cur[col] !== w) store().set({ columns: { ...cur, [col]: w } });
      },
      end: (col) => {
        settle(col);
        setDragCol(null);
      },
      autoFit: (col) => {
        const w = autoFitWidth(col, contentWidth(col, scroller.current, live.current));
        store().set({ columns: { ...store().columns, [col]: w } });
        settle(col);
      },
    };
  }, []);
  // Lanes are compressed (down to MIN_LANE_W) before any is clipped; clipped lanes get a marker.
  const laneW = fitLaneWidth(cols.graph, layout.maxWidth);
  const hiddenLanes = layout.maxWidth - visibleLanes(cols.graph, laneW, layout.maxWidth);

  const { start, end } = stepWindow(step, viewH, rowH, items.length, SCROLL_STEP, OVERSCAN);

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
    if (bgCache.current?.tick !== themeTick)
      bgCache.current = { tick: themeTick, bg: getComputedStyle(cv).getPropertyValue("--bg").trim() || "#ffffff" };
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
      bg: bgCache.current.bg,
      laneW,
    });
  }, [start, end, items, layout, selectedIndex, isDimmed, hasRefs, cols.graph, laneW, rowH, dpr, themeTick]);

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
        <Header cols={cols} scrollbarW={0} hiddenLanes={0} resize={resize} />
        {repo.loading ? (
          <div className="empty">
            <Loader2 size={18} className="spin" />
            &nbsp;{t("loading")}
          </div>
        ) : (
          <div className="empty cg-empty">
            <GitCommitHorizontal size={40} strokeWidth={1.2} />
            <div className="cg-empty-title">{t("emptyTitle")}</div>
            <div className="small">{t("emptyHint")}</div>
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
      <Header cols={cols} scrollbarW={scrollbarW} hiddenLanes={hiddenLanes} resize={resize} />
      <div
        className="cg-body"
        ref={scroller}
        tabIndex={0}
        onScroll={(e) => {
          const t = e.currentTarget.scrollTop;
          scrollMemory.set(root, t);
          setStep(scrollStep(t, rowH, SCROLL_STEP));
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
                {loadingMore && <Loader2 size={14} className="spin" />}
                {t("loadMore")}
              </button>
              <span className="faint small">{t("shownCount", { n: commits.length })}</span>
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
  const t = useT(m);
  let message, author = "", date = "", shortDate = "", sha = "", title: string | undefined;
  if (item.kind === "wip") {
    message = (
      <>
        <span className="cg-wip-label">{t("wipLabel")}</span>
        <span className="cg-wip-count" title={t("wipFiles", { n: wipCount })}>
          <Pencil size={14} />
          {wipCount}
        </span>
      </>
    );
  } else if (item.kind === "stash") {
    const s = item.stash;
    message = (
      <>
        <Archive size={15} className="cg-stash-icon" />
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
        title={item.kind === "commit" ? t("dateTitle", { author: formatDate(item.commit.time), committer: date }) : undefined}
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

interface ResizeApi {
  /** effective width of `col` when a drag starts */
  startWidth: (col: ColKey) => number;
  /** new stored width while dragging */
  move: (col: ColKey, w: number) => void;
  /** drag finished (only called if the pointer actually moved) */
  end: (col: ColKey) => void;
  /** double-click on the handle: fit the column to its content */
  autoFit: (col: ColKey) => void;
}

function Header({ cols, scrollbarW, hiddenLanes, resize }: { cols: Columns; scrollbarW: number; hiddenLanes: number; resize: ResizeApi }) {
  const t = useT(m);
  return (
    <div className="cg-header" style={{ paddingRight: scrollbarW }}>
      <div className="cg-hcell" style={{ width: cols.ref }}>
        <span className="cg-hlabel">{t("colRef")}</span>
        <ColResizer col="ref" edge="right" label={t("colRef")} api={resize} />
      </div>
      <div className="cg-hcell" style={{ width: cols.graph }}>
        <span className="cg-hcontent">
          <span className="cg-hlabel">{t("colGraph")}</span>
          {hiddenLanes > 0 && (
            <span className="cg-lanes-hidden" title={t("lanesHidden", { n: hiddenLanes })}>
              +{hiddenLanes}
            </span>
          )}
        </span>
        <ColResizer col="graph" edge="right" label={t("colGraph")} api={resize} />
      </div>
      <div className="cg-hcell cg-hmsg">
        <span className="cg-hlabel">{t("colMessage")}</span>
      </div>
      <div className="cg-hcell" style={{ width: cols.author }}>
        <ColResizer col="author" edge="left" label={t("colAuthor")} api={resize} />
        <span className="cg-hlabel">{t("colAuthor")}</span>
      </div>
      <div className="cg-hcell" style={{ width: cols.date }}>
        <ColResizer col="date" edge="left" label={t("colDate")} api={resize} />
        <span className="cg-hlabel">{t("colDate")}</span>
      </div>
      <div className="cg-hcell" style={{ width: cols.sha }}>
        <ColResizer col="sha" edge="left" label={t("colSha")} api={resize} />
        <span className="cg-hlabel">{t("colSha")}</span>
      </div>
    </div>
  );
}

/**
 * Drag handle on a column edge. Columns left of the (flexible) message column resize from
 * their right edge, columns right of it from their left edge. Pointer capture keeps the drag
 * alive when the pointer leaves the handle (or the window); double-click auto-fits the column.
 */
function ColResizer({ col, edge, label, api }: { col: ColKey; edge: "left" | "right"; label: string; api: ResizeApi }) {
  const t = useT(m);
  return (
    <div
      className={`cg-resizer cg-resizer-${edge}`}
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      title={t("resizeHint")}
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => {
        e.stopPropagation();
        api.autoFit(col);
      }}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        e.stopPropagation();
        const el = e.currentTarget;
        const startX = e.clientX;
        const startW = api.startWidth(col);
        let moved = false;
        let done = false;
        const move = (ev: PointerEvent) => {
          const dx = ev.clientX - startX;
          if (!moved && dx === 0) return; // a click (or the first half of a double-click) changes nothing
          moved = true;
          api.move(col, dragWidth(col, startW, dx, edge));
        };
        const finish = () => {
          if (done) return;
          done = true;
          el.removeEventListener("pointermove", move);
          el.removeEventListener("pointerup", finish);
          el.removeEventListener("pointercancel", finish);
          el.removeEventListener("lostpointercapture", finish);
          document.body.classList.remove("dragging-x");
          el.classList.remove("dragging");
          if (moved) api.end(col);
        };
        try {
          el.setPointerCapture(e.pointerId);
        } catch {
          /* pointer already released */
        }
        document.body.classList.add("dragging-x");
        el.classList.add("dragging");
        el.addEventListener("pointermove", move);
        el.addEventListener("pointerup", finish);
        el.addEventListener("pointercancel", finish);
        el.addEventListener("lostpointercapture", finish);
      }}
    />
  );
}

/** Content width of a column for double-click auto-fit. */
function contentWidth(
  col: ColKey,
  body: HTMLElement | null,
  { graphNeeded, items, refsBySha }: { graphNeeded: number; items: GraphItem[]; refsBySha: Map<string, RefGroup[]> },
): number {
  if (col === "graph") return graphNeeded;
  const cellFont = (sel: string) => {
    const el = body?.querySelector(sel);
    return el ? fontOf(el) : fontOf(document.body);
  };
  if (col === "ref") {
    const pill = body?.querySelector(".cg-pill-name");
    const pillFont = pill ? fontOf(pill) : `500 12px ${cssVar("--font-mono") || "monospace"}`;
    const more = body?.querySelector(".cg-pill-more");
    return refCellWidth(refsBySha.values(), pillFont, more ? fontOf(more) : pillFont);
  }
  const scan = items.slice(0, AUTOFIT_SCAN);
  const PAD = 16; // .cg-cell horizontal padding
  if (col === "author") {
    return widestText(scan.map((it) => (it.kind === "commit" ? it.commit.author : "")), cellFont(".cg-author"), PAD);
  }
  if (col === "date") {
    const time = (it: GraphItem) => (it.kind === "commit" ? it.commit.commitTime : it.kind === "stash" ? it.stash.time : 0);
    return widestText(scan.map((it) => (time(it) ? compactDate(time(it)) : "")), cellFont(".cg-date"), PAD);
  }
  const first = items.find((it) => it.kind === "commit");
  return textWidth(first?.kind === "commit" ? shortSha(first.commit.sha) : "0000000", cellFont(".cg-sha")) + PAD;
}
