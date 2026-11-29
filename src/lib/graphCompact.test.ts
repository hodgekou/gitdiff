// Run: node --experimental-strip-types --test src/lib/graphCompact.test.ts
// The compact layout (packed pass segments, interned segment objects) must produce exactly the rows of the
// straightforward object-per-segment implementation it replaced (kept below as the reference).
import { test } from "node:test";
import assert from "node:assert/strict";
import { computeGraph, type GraphNode, type GraphRow, type Segment } from "./graph.ts";

interface Slot {
  sha: string;
  dashed: boolean;
}

/** The previous computeGraph, verbatim apart from the name. */
function referenceGraph(nodes: readonly GraphNode[]) {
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

function rng(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = seed;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randDag(n: number, rand: () => number): GraphNode[] {
  const nodes: GraphNode[] = [];
  for (let i = 0; i < n; i++) {
    const parents: string[] = [];
    if (i > 0 && rand() < 0.95) parents.push("n" + (i - 1 - Math.floor(rand() * Math.min(i, 4))));
    if (i > 2 && rand() < 0.25) parents.push("n" + Math.floor(rand() * (i - 1)));
    if (i > 3 && rand() < 0.05) parents.push("n" + Math.floor(rand() * (i - 1)));
    if (rand() < 0.03 && parents.length) parents.push(parents[0]); // duplicate parent
    nodes.push({ sha: "n" + i, parents, dashed: rand() < 0.05 });
  }
  // a few dangling parents (shallow clones / missing commits)
  if (nodes.length > 5) nodes[2].parents.push("gone");
  return nodes.reverse();
}

const plain = (segs: Segment[]) => segs.map((s) => ({ ...s }));

test("compact layout equals the reference layout row by row (order included)", () => {
  const rand = rng(4242);
  let rows = 0;
  for (let k = 0; k < 300; k++) {
    const d = randDag(10 + Math.floor(rand() * 150), rand);
    const want = referenceGraph(d);
    const got = computeGraph(d);
    assert.equal(got.maxWidth, want.maxWidth);
    assert.equal(got.rows.length, want.rows.length);
    for (let r = 0; r < d.length; r++) {
      const g = got.rows[r];
      const w = want.rows[r];
      assert.equal(g.lane, w.lane, `dag ${k} row ${r} lane`);
      assert.equal(g.width, w.width, `dag ${k} row ${r} width`);
      assert.deepEqual(plain(g.segments), plain(w.segments), `dag ${k} row ${r} segments`);
    }
    rows += d.length;
  }
  assert.ok(rows > 10000);
});

test("wide histories (many parallel lanes) match too", () => {
  // 300 independent branches merged one by one: up to ~300 lanes open at once
  const nodes: GraphNode[] = [];
  const tips = Array.from({ length: 300 }, (_, i) => "b" + i);
  nodes.push({ sha: "top", parents: tips.slice(0, 2) });
  for (let i = 0; i < tips.length; i++) nodes.push({ sha: tips[i], parents: ["base"] });
  nodes.push({ sha: "base", parents: [] });
  const want = referenceGraph(nodes);
  const got = computeGraph(nodes);
  assert.equal(got.maxWidth, want.maxWidth);
  for (let r = 0; r < nodes.length; r++) assert.deepEqual(plain(got.rows[r].segments), plain(want.rows[r].segments));
});
