// Lane layout for the commit graph.
//
// Input: nodes ordered children-before-parents (git log --date-order), each with its
// parent shas. Output: for every row, the lane (column) of its node plus the line
// segments to draw inside that row. The renderer draws ORTHOGONAL lines only:
//
//   pass      ─ vertical through the whole row in `from` (a lane not touching this node)
//   top       ─ node lane, row top → node center (a child above continues into this node)
//   bottom    ─ node lane, node center → row bottom (to the first parent)
//   converge  ─ lane `from`, row top → CONVERGE_Y, then horizontal into the node lane `to`
//               (another child line that ends at this node)
//   merge     ─ horizontal from the node lane `from` to lane `to` at MERGE_Y, then down
//               to the row bottom (a secondary parent of a merge commit)
//
// Converge horizontals run ABOVE the node center and merge horizontals BELOW it, so a line
// ending at the node and a line leaving it never share a stroke (they used to, at the
// center, which made "lane 3 → node" and "node → lane 2" look like one line 3 → 2). Both
// heights are close enough to the center to meet the node lane inside the node circle.
// `segmentPath` is the single source of this geometry (renderer + layoutConflicts).
//
// Rules:
// - the first parent continues in the node's lane;
// - a secondary parent joins a lane already expecting it, otherwise takes the first free
//   lane to the right of the node (or a new lane at the end);
// - when several lanes expect the same commit, it sits in the leftmost one and the others
//   converge into it in that row;
// - lanes freed in a row are reused by later rows (never by the same row, so a converging
//   line and a new merge line can't look like one straight line).
// - `color` is the lane index whose color the segment uses (see laneColor()).

export interface GraphNode {
  sha: string;
  parents: string[];
  /** draw the edges from this node to its parents dashed (WIP / stash rows) */
  dashed?: boolean;
}

export type SegmentKind = "pass" | "top" | "bottom" | "converge" | "merge";

export interface Segment {
  kind: SegmentKind;
  /** lane where the segment starts (for pass/top/bottom: its only lane) */
  from: number;
  /** lane where the segment ends (equals `from` for vertical-only kinds) */
  to: number;
  /** lane index used to pick the color */
  color: number;
  dashed: boolean;
}

export interface GraphRow {
  /** column of the node */
  lane: number;
  segments: Segment[];
  /** number of lane columns touched by this row (max lane + 1) */
  width: number;
}

export interface GraphLayout {
  rows: GraphRow[];
  /** widest row */
  maxWidth: number;
}

interface Slot {
  sha: string;
  dashed: boolean;
}

export function computeGraph(nodes: readonly GraphNode[]): GraphLayout {
  const lanes: (Slot | null)[] = [];
  const rows: GraphRow[] = new Array(nodes.length);
  let maxWidth = 0;

  const firstFree = (from: number, reserved: Set<number>) => {
    for (let i = from; i < lanes.length; i++) if (lanes[i] === null && !reserved.has(i)) return i;
    return lanes.length;
  };

  for (let r = 0; r < nodes.length; r++) {
    const node = nodes[r];
    const segments: Segment[] = [];

    // Lanes waiting for this commit.
    const expecting: number[] = [];
    for (let i = 0; i < lanes.length; i++) if (lanes[i]?.sha === node.sha) expecting.push(i);

    let lane: number;
    const reserved = new Set<number>(); // freed in this row; not reusable until next row
    if (expecting.length > 0) {
      lane = expecting[0];
      segments.push({ kind: "top", from: lane, to: lane, color: lane, dashed: lanes[lane]!.dashed });
      for (let k = 1; k < expecting.length; k++) {
        const l = expecting[k];
        segments.push({ kind: "converge", from: l, to: lane, color: l, dashed: lanes[l]!.dashed });
        lanes[l] = null;
        reserved.add(l);
      }
    } else {
      lane = firstFree(0, reserved);
    }

    // Everything else just passes through.
    for (let i = 0; i < lanes.length; i++) {
      const s = lanes[i];
      if (s && i !== lane && s.sha !== node.sha) {
        segments.push({ kind: "pass", from: i, to: i, color: i, dashed: s.dashed });
      }
    }

    // Parents.
    const dashed = !!node.dashed;
    const seen = new Set<string>();
    const parents = node.parents.filter((p) => (seen.has(p) ? false : (seen.add(p), true)));
    if (parents.length > 0) {
      lanes[lane] = { sha: parents[0], dashed };
      segments.push({ kind: "bottom", from: lane, to: lane, color: lane, dashed });
    } else if (lane < lanes.length) {
      lanes[lane] = null;
    }
    for (let k = 1; k < parents.length; k++) {
      const p = parents[k];
      let target = lanes.findIndex((s, i) => i !== lane && s?.sha === p);
      if (target < 0) {
        target = firstFree(lane + 1, reserved);
        lanes[target] = { sha: p, dashed };
      }
      segments.push({ kind: "merge", from: lane, to: target, color: target, dashed });
    }

    while (lanes.length > 0 && lanes[lanes.length - 1] === null) lanes.pop();

    let width = lane + 1;
    for (const s of segments) width = Math.max(width, s.from + 1, s.to + 1);
    maxWidth = Math.max(maxWidth, width);
    rows[r] = { lane, segments, width };
  }

  return { rows, maxWidth };
}

// ---------------------------------------------------------------- geometry

/** Height (fraction of the row, from its top) of converge horizontals: above the node center. */
export const CONVERGE_Y = 0.3;
/** Height (fraction of the row, from its top) of merge horizontals: below the node center. */
export const MERGE_Y = 0.7;

/** A point of a segment's polyline: x in lanes, y as a fraction of the row height. */
export type PathPoint = readonly [lane: number, y: number];

/** Orthogonal polyline of a segment, in row-local coordinates (see the header comment). */
export function segmentPath(s: Segment): PathPoint[] {
  switch (s.kind) {
    case "pass":
      return [[s.from, 0], [s.from, 1]];
    case "top":
      return [[s.from, 0], [s.from, 0.5]];
    case "bottom":
      return [[s.from, 0.5], [s.from, 1]];
    case "converge":
      return [[s.from, 0], [s.from, CONVERGE_Y], [s.to, CONVERGE_Y]];
    case "merge":
      return [[s.from, MERGE_Y], [s.to, MERGE_Y], [s.to, 1]];
  }
}

// ---------------------------------------------------------------- self-check (tests / fuzz harness)

interface Piece {
  /** true: horizontal (y fixed, x from a to b), false: vertical (x fixed, y from a to b) */
  h: boolean;
  /** the fixed coordinate */
  c: number;
  a: number;
  b: number;
  /** commit the edge starts at, when known in this row (bottom / merge) */
  src: string | null;
  /** commit the edge leads to */
  dst: string;
  desc: string;
}

/**
 * Checks a layout geometrically and returns human-readable problems (empty = fine):
 * - every line ends at the commit it was heading for (lane bookkeeping is consistent);
 * - all pieces are horizontal or vertical (no diagonals);
 * - two pieces of different edges never overlap collinearly, and never touch except in a proper
 *   "+" crossing (interior point of both). Pieces that touch or overlap are fine only when they
 *   belong to edges that share their source or their target commit (lines converging into a node,
 *   an octopus fanning out of one, a merge line joining a lane already heading to that parent), or
 *   when they meet at the node itself.
 */
export function layoutConflicts(
  nodes: readonly GraphNode[],
  layout: GraphLayout,
  path: (s: Segment) => PathPoint[] = segmentPath,
): string[] {
  const problems: string[] = [];
  const laneDst: (string | null)[] = [];
  const eps = 1e-9;
  for (let r = 0; r < layout.rows.length; r++) {
    const node = nodes[r];
    const row = layout.rows[r];
    const seen = new Set<string>();
    const parents = node.parents.filter((p) => (seen.has(p) ? false : (seen.add(p), true)));
    const pieces: Piece[] = [];
    let mergeK = 1;
    const next = laneDst.slice();
    const arriving = new Set(row.segments.filter((s) => s.kind === "pass" || s.kind === "top" || s.kind === "converge").map((s) => s.from));
    laneDst.forEach((d, i) => {
      if (d && !arriving.has(i)) problems.push(`row ${r}: the line in lane ${i} (to ${d}) is not drawn`);
    });
    for (const s of row.segments) {
      let src: string | null = null;
      let dst: string;
      if (s.kind === "pass") {
        const d = laneDst[s.from];
        if (!d) problems.push(`row ${r}: pass in lane ${s.from} that carries no line`);
        dst = d ?? "?";
      } else if (s.kind === "top" || s.kind === "converge") {
        if (laneDst[s.from] !== node.sha) problems.push(`row ${r}: ${s.kind} from lane ${s.from} carries ${laneDst[s.from]}, not ${node.sha}`);
        dst = node.sha;
        if (s.to !== row.lane) problems.push(`row ${r}: ${s.kind} ends in lane ${s.to}, node is in ${row.lane}`);
        if (next[s.from] === node.sha) next[s.from] = null;
      } else if (s.kind === "bottom") {
        src = node.sha;
        dst = parents[0];
        next[s.from] = dst;
      } else {
        src = node.sha;
        dst = parents[mergeK++];
        if (laneDst[s.to] && laneDst[s.to] !== dst && laneDst[s.to] !== node.sha)
          problems.push(`row ${r}: merge into lane ${s.to}, which carries ${laneDst[s.to]}, not ${dst}`);
        next[s.to] = dst;
      }
      const pts = path(s);
      for (let k = 0; k + 1 < pts.length; k++) {
        const [x1, y1] = pts[k];
        const [x2, y2] = pts[k + 1];
        const desc = `${s.kind}${s.from === s.to ? s.from : s.from + ">" + s.to}`;
        if (x1 === x2 && y1 === y2) continue;
        if (x1 !== x2 && y1 !== y2) {
          problems.push(`row ${r}: diagonal piece in ${desc}`);
          continue;
        }
        if (y1 === y2) pieces.push({ h: true, c: y1, a: Math.min(x1, x2), b: Math.max(x1, x2), src, dst, desc });
        else pieces.push({ h: false, c: x1, a: Math.min(y1, y2), b: Math.max(y1, y2), src, dst, desc });
      }
    }
    for (let i = 0; i < next.length; i++) laneDst[i] = next[i];

    const related = (p: Piece, q: Piece) => p.dst === q.dst || (p.src !== null && p.src === q.src);
    for (let i = 0; i < pieces.length; i++)
      for (let j = i + 1; j < pieces.length; j++) {
        const p = pieces[i];
        const q = pieces[j];
        if (related(p, q)) continue;
        let touch: [number, number] | null = null; // touching point (lane, y)
        let what = "";
        if (p.h === q.h) {
          if (Math.abs(p.c - q.c) < eps && Math.min(p.b, q.b) - Math.max(p.a, q.a) > -eps) {
            what = Math.min(p.b, q.b) - Math.max(p.a, q.a) > eps ? "overlap" : "touch end to end";
            touch = p.h ? [Math.max(p.a, q.a), p.c] : [p.c, Math.max(p.a, q.a)];
          }
        } else {
          const hz = p.h ? p : q;
          const vt = p.h ? q : p;
          if (vt.c >= hz.a - eps && vt.c <= hz.b + eps && hz.c >= vt.a - eps && hz.c <= vt.b + eps) {
            const interiorH = vt.c > hz.a + eps && vt.c < hz.b - eps;
            const interiorV = hz.c > vt.a + eps && hz.c < vt.b - eps;
            if (!(interiorH && interiorV)) {
              what = "T-junction";
              touch = [vt.c, hz.c];
            }
          }
        }
        if (!touch) continue;
        // meeting at the node itself is the node, not an ambiguity
        if (what !== "overlap" && Math.abs(touch[0] - row.lane) < eps && Math.abs(touch[1] - 0.5) < eps) continue;
        problems.push(`row ${r} (${node.sha}): ${p.desc} and ${q.desc} ${what} at lane ${touch[0]}, y ${touch[1]}`);
      }
  }
  return problems;
}
