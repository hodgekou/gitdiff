// Column widths of the commit graph table (pure: no React / DOM, unit-tested in columns.test.ts).
//
// Layout: REF | GRAPH | MESSAGE (flex) | AUTHOR | DATE | SHA. The stored widths (settings `columns`)
// are what the user dragged; the effective widths are derived from them for the current viewport:
//
// - The user's width wins. A column is only narrowed automatically when the message column would
//   otherwise drop below MIN_MESSAGE, and never the column that is being dragged (it is clamped only
//   as a last resort, so a drag hits a wall instead of pushing SHA out of the viewport).
// - GRAPH has an "auto" mode while its stored width is the shipped default (AUTO_GRAPH): it then fits
//   all lanes up to AUTO_GRAPH_CAP (further only as far as the lanes need at the compressed lane
//   width). A user-set width is never grown; if it is narrower than the lanes need, the renderer
//   compresses lanes and then clips them (fade + "+N" marker).
// - After a drag, `settleColumns` persists every auto-narrowed width, so the layout the user saw while
//   dragging stays put on release (otherwise the shrink order could immediately undo the drag).
import { DEFAULTS, type Columns } from "./settingsSchema.ts";

export type ColKey = keyof Columns;

/** Smallest width a column can be dragged to. */
export const MIN_COL = 40;
/** Largest width a column can be dragged to (the settings schema accepts up to 2000). */
export const MAX_COL = 800;
/** The graph can need more than MAX_COL with many lanes; it may be dragged / auto-fitted up to here. */
export const MAX_GRAPH = 2000;
/** The message column keeps at least this many pixels while other columns can still give way. */
export const MIN_MESSAGE = 220;
/** Stored graph width that means "auto" (the shipped default: users who never dragged it). */
export const AUTO_GRAPH = DEFAULTS.columns.graph;
/** Auto mode fits all lanes at the preferred lane width up to this many pixels. */
export const AUTO_GRAPH_CAP = 320;
/** Auto-fit width cap for the ref column (long branch names are truncated with an ellipsis). */
export const MAX_REF_AUTO = 360;
/** Auto-fit width cap for author / date / sha. */
export const MAX_TEXT_AUTO = 320;
const MIN_GRAPH = 48;

export interface FitInput {
  /** stored widths (settings `columns`) */
  user: Columns;
  /** width available to the row (scroll container client width) */
  width: number;
  /** graph width that shows every lane at the preferred lane width */
  graphNeeded: number;
  /** graph width that shows every lane at the minimum (compressed) lane width */
  graphCompressed: number;
  /** column currently being dragged (never narrowed automatically) */
  active?: ColKey | null;
  /** hidden columns: they take no width (and are never persisted, see settleColumns) */
  hidden?: readonly ColKey[];
  /** fixed width taken by columns outside `Columns` (the WORKTREE column) */
  reserved?: number;
  /** the flexible message column is hidden: it needs no minimum */
  noMessage?: boolean;
}

/** Graph width in auto mode: all lanes, up to the cap (beyond it only as far as compressed lanes need). */
export function autoGraphWidth(graphNeeded: number, graphCompressed: number): number {
  return Math.max(MIN_GRAPH, Math.min(graphNeeded, Math.max(AUTO_GRAPH_CAP, graphCompressed), MAX_GRAPH));
}

export const isAutoGraph = (c: Columns) => c.graph === AUTO_GRAPH;

/** Widths before fitting to the viewport: the stored ones, with the graph resolved in auto mode. */
export function baseColumns(user: Columns, graphNeeded: number, graphCompressed: number): Columns {
  return { ...user, graph: isAutoGraph(user) ? autoGraphWidth(graphNeeded, graphCompressed) : user.graph };
}

/**
 * Narrowing order when the message column would drop below MIN_MESSAGE: author / date / sha give up
 * their slack first, then the ref column (a truncated branch name), then the hard minimums, then the
 * graph (clipped lanes hide commit nodes, which is worse than truncated text).
 */
const SHRINK: [ColKey, number][] = [
  ["author", 80],
  ["date", 96],
  ["sha", 56],
  ["ref", 120],
  ["author", 64],
  ["date", 80],
  ["ref", 90],
  ["sha", 48],
  ["graph", MIN_GRAPH],
];

/** Effective column widths for the viewport. */
export function fitColumns({ user, width, graphNeeded, graphCompressed, active = null, hidden = [], reserved = 0, noMessage = false }: FitInput): Columns {
  const out = baseColumns(user, graphNeeded, graphCompressed);
  for (const k of hidden) out[k] = 0;
  const deficit = () => out.ref + out.graph + out.author + out.date + out.sha + reserved + (noMessage ? 0 : MIN_MESSAGE) - width;
  for (const [k, min] of SHRINK) {
    const d = deficit();
    if (d <= 0) return out;
    if (k === active || out[k] <= min) continue; // (a hidden column is 0 wide: nothing to give)
    out[k] = Math.max(min, out[k] - d);
  }
  // Everything else is at its minimum: the dragged column stops growing here.
  const d = deficit();
  if (active && d > 0 && !hidden.includes(active)) out[active] = Math.max(MIN_COL, out[active] - d);
  return out;
}

/**
 * Widths to persist when a drag ends: the dragged column's effective width, plus every column the
 * fit narrowed, so the released layout is exactly the one shown during the drag. Columns the fit
 * didn't touch keep their stored value (in particular an auto graph stays auto), and so do hidden
 * columns (their 0 is not a width the user chose).
 */
export function settleColumns(user: Columns, fitted: Columns, base: Columns, active: ColKey, hidden: readonly ColKey[] = []): Columns {
  const out = { ...user };
  for (const k of Object.keys(out) as ColKey[]) {
    if (hidden.includes(k)) continue;
    if (k === active || fitted[k] < base[k]) out[k] = avoidAuto(k, fitted[k]);
  }
  return out;
}

/** A user-set graph width must not collide with the auto sentinel (it would flip to auto mode). */
function avoidAuto(k: ColKey, w: number): number {
  return k === "graph" && w === AUTO_GRAPH ? w + 1 : w;
}

/** Stored width while dragging a column edge by `dx` px from `startW` (its effective width at drag start). */
export function dragWidth(k: ColKey, startW: number, dx: number, edge: "left" | "right"): number {
  const max = k === "graph" ? MAX_GRAPH : MAX_COL;
  const w = Math.round(edge === "right" ? startW + dx : startW - dx);
  return avoidAuto(k, Math.max(MIN_COL, Math.min(max, w)));
}

/** Width for a double-click auto-fit, given the content width the column needs. */
export function autoFitWidth(k: ColKey, contentW: number): number {
  const max = k === "graph" ? MAX_GRAPH : k === "ref" ? MAX_REF_AUTO : MAX_TEXT_AUTO;
  return avoidAuto(k, Math.max(MIN_COL, Math.min(max, Math.ceil(contentW))));
}
