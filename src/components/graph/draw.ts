// Canvas renderer for the graph column. Draws only the rows [start, end) into a canvas
// whose top edge sits at row `start`. Lines are orthogonal (vertical within a lane,
// horizontal just above / below the node, see segmentPath) joined with small rounded corners.
import { segmentPath, type GraphLayout, type Segment } from "../../lib/graph";
import { alpha, laneColor } from "../../lib/colors";
import { avatarCanvas } from "../../lib/avatar";
import type { GraphItem } from "./model";

/** Preferred lane width. */
export const LANE_W = 22;
/** Lanes are compressed down to this width before any of them is clipped. */
export const MIN_LANE_W = 12;
export const NODE_R = 10;
export const PAD_X = 4;
const CORNER = 6;
const LINE_W = 2;
const DASH = [2, 3];
const DASH_PERIOD = 5;
/** width of the fade + "more lanes" marker strip at the right edge when lanes are clipped */
const CLIP_W = 12;

/** Graph column width needed for `lanes` lanes of width `laneW`. */
export const graphWidthFor = (lanes: number, laneW: number) => 2 * PAD_X + Math.max(1, lanes) * laneW;

/** Lane width for `lanes` lanes in a column `width` px wide: LANE_W when it fits, else compressed (≥ MIN_LANE_W). */
export function fitLaneWidth(width: number, lanes: number): number {
  const w = Math.floor((width - 2 * PAD_X) / Math.max(1, lanes));
  return Math.max(MIN_LANE_W, Math.min(LANE_W, w));
}

/** Number of lanes fully visible in a column `width` px wide (lanes beyond it are clipped). */
export function visibleLanes(width: number, laneW: number, lanes: number): number {
  if (graphWidthFor(lanes, laneW) <= width) return lanes;
  // keep the right-edge strip free for the clip marker
  return Math.max(0, Math.floor((width - PAD_X - CLIP_W) / laneW));
}

/** x of a lane's center, relative to the graph column. */
export const laneX = (lane: number, laneW = LANE_W) => PAD_X + lane * laneW + laneW / 2;

export interface DrawInput {
  canvas: HTMLCanvasElement;
  /** CSS size of the canvas */
  width: number;
  height: number;
  /** backing-store scale (devicePixelRatio, which includes the native webview zoom) */
  scale: number;
  rowH: number;
  start: number;
  end: number;
  items: GraphItem[];
  layout: GraphLayout;
  selected: number;
  isDimmed: (row: number) => boolean;
  hasRefs: (row: number) => boolean;
  /** theme background (fills hollow nodes) */
  bg: string;
  /** lane width in px (see fitLaneWidth) */
  laneW: number;
}

export function drawGraph(d: DrawInput) {
  const { canvas, width, height, scale, rowH, start, end, items, layout, laneW } = d;
  const pw = Math.max(1, Math.round(width * scale));
  const ph = Math.max(1, Math.round(height * scale));
  if (canvas.width !== pw) canvas.width = pw;
  if (canvas.height !== ph) canvas.height = ph;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  ctx.setTransform(scale, 0, 0, scale, 0, 0);
  ctx.clearRect(0, 0, width, height);
  const last = Math.min(end, layout.rows.length);
  const lx = (lane: number) => laneX(lane, laneW);
  const nodeR = Math.min(NODE_R, laneW / 2 - 1);
  const visible = visibleLanes(width, laneW, layout.maxWidth);
  const clipped = visible < layout.maxWidth;
  const clipX = clipped ? PAD_X + visible * laneW : width;

  // 1. row tints (node → right edge) and ref connector lines (left edge → node)
  for (let i = start; i < last; i++) {
    const row = layout.rows[i];
    const y0 = (i - start) * rowH;
    const x = Math.min(lx(row.lane), clipX);
    const color = laneColor(row.lane);
    const dim = d.isDimmed(i);
    ctx.globalAlpha = dim ? 0.4 : 1;
    ctx.fillStyle = alpha(color, i === d.selected ? 0.32 : 0.13);
    ctx.fillRect(x, y0 + 1, width - x, rowH - 2);
    if (d.hasRefs(i)) {
      // Continues the ref cell's .cg-pill-line; keep both at y ∈ [rowH/2, rowH/2 + 1] (see graph.css).
      ctx.strokeStyle = alpha(color, 0.7);
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(0, y0 + rowH / 2 + 0.5);
      ctx.lineTo(x, y0 + rowH / 2 + 0.5);
      ctx.stroke();
    }
  }
  ctx.globalAlpha = 1;

  // 2. lines
  ctx.lineWidth = LINE_W;
  ctx.lineCap = "butt";
  for (let i = start; i < last; i++) {
    const y0 = (i - start) * rowH;
    for (const s of layout.rows[i].segments) drawSegment(ctx, s, y0, rowH, i * rowH, laneW);
  }
  ctx.setLineDash([]);

  // 3. nodes
  for (let i = start; i < last; i++) {
    const item = items[i];
    if (!item) continue;
    const row = layout.rows[i];
    if (row.lane >= visible) continue;
    ctx.globalAlpha = d.isDimmed(i) ? 0.4 : 1;
    drawNode(ctx, item, lx(row.lane), (i - start) * rowH + rowH / 2, nodeR, laneColor(row.lane), d.bg);
  }
  ctx.globalAlpha = 1;

  if (clipped) {
    // Lanes that don't fit even at MIN_LANE_W: fade the cut-off lines out over the right-edge strip and
    // mark every row whose node is in a hidden lane with a ▸ in its lane color, so no commit disappears
    // silently (the header shows "+N").
    const grad = ctx.createLinearGradient(clipX, 0, width, 0);
    const hex = /^#[0-9a-f]{6}$/i.test(d.bg);
    grad.addColorStop(0, hex ? alpha(d.bg, 0.35) : "rgba(128, 128, 128, 0)");
    grad.addColorStop(1, d.bg);
    ctx.fillStyle = grad;
    ctx.fillRect(clipX, 0, width - clipX, height);
    for (let i = start; i < last; i++) {
      const row = layout.rows[i];
      const hidden = row.lane >= visible;
      const cy = (i - start) * rowH + rowH / 2;
      if (!hidden) continue;
      ctx.globalAlpha = d.isDimmed(i) ? 0.4 : 1;
      ctx.fillStyle = laneColor(row.lane);
      ctx.beginPath();
      ctx.moveTo(clipX + 2, cy - 5);
      ctx.lineTo(clipX + 8, cy);
      ctx.lineTo(clipX + 2, cy + 5);
      ctx.closePath();
      ctx.fill();
    }
    ctx.globalAlpha = 1;
  }
}

function drawSegment(ctx: CanvasRenderingContext2D, s: Segment, y0: number, rowH: number, absY: number, laneW: number) {
  const pts = segmentPath(s).map(([lane, fy]) => [laneX(lane, laneW), y0 + fy * rowH] as const);
  ctx.strokeStyle = laneColor(s.color);
  if (s.dashed) {
    ctx.setLineDash(DASH);
    // keep the dash pattern continuous across rows (phase from the absolute y where the path starts)
    ctx.lineDashOffset = (absY + (pts[0][1] - y0)) % DASH_PERIOD;
  } else {
    ctx.setLineDash([]);
  }
  ctx.beginPath();
  ctx.moveTo(pts[0][0], pts[0][1]);
  for (let k = 1; k < pts.length; k++) {
    const [x, y] = pts[k];
    const nxt = pts[k + 1];
    if (nxt) {
      // rounded corner at this bend (pieces are orthogonal: length = |dx| + |dy|)
      const prev = pts[k - 1];
      const r = Math.min(CORNER, Math.abs(x - prev[0]) + Math.abs(y - prev[1]), Math.abs(nxt[0] - x) + Math.abs(nxt[1] - y));
      ctx.arcTo(x, y, nxt[0], nxt[1], r);
    } else {
      ctx.lineTo(x, y);
    }
  }
  ctx.stroke();
}

function drawNode(ctx: CanvasRenderingContext2D, item: GraphItem, x: number, cy: number, r: number, color: string, bg: string) {
  ctx.setLineDash([]);
  if (item.kind === "wip") {
    ctx.beginPath();
    ctx.arc(x, cy, r - 1, 0, Math.PI * 2);
    ctx.fillStyle = bg;
    ctx.fill();
    ctx.setLineDash([3, 2.5]);
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = color;
    ctx.stroke();
    ctx.setLineDash([]);
    return;
  }
  if (item.kind === "stash") {
    const h = Math.min(7, r - 1);
    ctx.beginPath();
    if (typeof ctx.roundRect === "function") ctx.roundRect(x - h, cy - h, h * 2, h * 2, 2);
    else ctx.rect(x - h, cy - h, h * 2, h * 2);
    ctx.fillStyle = bg;
    ctx.fill();
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = color;
    ctx.stroke();
    // lid of the box
    ctx.beginPath();
    ctx.moveTo(x - h, cy - h * 0.35);
    ctx.lineTo(x + h, cy - h * 0.35);
    ctx.moveTo(x - h * 0.35, cy + h * 0.2);
    ctx.lineTo(x + h * 0.35, cy + h * 0.2);
    ctx.stroke();
    return;
  }
  if (item.commit.parents.length > 1) {
    // merge commit: small filled dot (radius 6 covers the merge / converge junctions just above and
    // below the center at the default row height)
    ctx.beginPath();
    ctx.arc(x, cy, Math.min(6, r), 0, Math.PI * 2);
    ctx.fillStyle = color;
    ctx.fill();
    return;
  }
  // normal commit: lane-colored ring with the author's avatar inside (too small to see: plain dot)
  ctx.beginPath();
  ctx.arc(x, cy, r, 0, Math.PI * 2);
  ctx.fillStyle = color;
  ctx.fill();
  const ir = r - 2;
  if (ir < 4) return;
  ctx.save();
  ctx.beginPath();
  ctx.arc(x, cy, ir, 0, Math.PI * 2);
  ctx.clip();
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(avatarCanvas(item.commit.email || item.commit.author), x - ir, cy - ir, ir * 2, ir * 2);
  ctx.restore();
}
