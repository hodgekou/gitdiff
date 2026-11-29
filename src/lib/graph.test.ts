// Run: node --experimental-strip-types --test src/lib/graph.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { computeGraph, type GraphNode, type Segment, type SegmentKind } from "./graph.ts";

const n = (sha: string, ...parents: string[]): GraphNode => ({ sha, parents });
const kinds = (segs: Segment[], kind: SegmentKind) => segs.filter((s) => s.kind === kind);
/** compact "kind:from>to" list, sorted, for readable assertions */
const sig = (segs: Segment[]) =>
  segs.map((s) => (s.from === s.to ? `${s.kind}:${s.from}` : `${s.kind}:${s.from}>${s.to}`)).sort();

test("linear history stays in lane 0", () => {
  const { rows, maxWidth } = computeGraph([n("c", "b"), n("b", "a"), n("a")]);
  assert.deepEqual(rows.map((r) => r.lane), [0, 0, 0]);
  assert.deepEqual(sig(rows[0].segments), ["bottom:0"]);
  assert.deepEqual(sig(rows[1].segments), ["bottom:0", "top:0"]);
  assert.deepEqual(sig(rows[2].segments), ["top:0"]);
  assert.equal(maxWidth, 1);
});

test("root commit has no bottom segment and frees its lane", () => {
  const { rows } = computeGraph([n("b", "a"), n("a"), n("x")]);
  assert.equal(kinds(rows[1].segments, "bottom").length, 0);
  // "x" is an unrelated root after "a": lane 0 is free again.
  assert.equal(rows[2].lane, 0);
  assert.deepEqual(rows[2].segments, []);
});

test("branch + merge: secondary parent goes right, then converges", () => {
  //   m        merge of a1 (first parent) and b1
  //   |\
  //   | b1
  //   a1 |
  //   |/
  //   base
  const { rows } = computeGraph([n("m", "a1", "b1"), n("b1", "base"), n("a1", "base"), n("base")]);
  assert.deepEqual(rows.map((r) => r.lane), [0, 1, 0, 0]);
  assert.deepEqual(sig(rows[0].segments), ["bottom:0", "merge:0>1"]);
  assert.equal(kinds(rows[0].segments, "merge")[0].color, 1);
  assert.deepEqual(sig(rows[1].segments), ["bottom:1", "pass:0", "top:1"]);
  assert.deepEqual(sig(rows[2].segments), ["bottom:0", "pass:1", "top:0"]);
  // base: expected by lane 0 and lane 1 -> leftmost wins, lane 1 converges.
  assert.deepEqual(sig(rows[3].segments), ["converge:1>0", "top:0"]);
  assert.equal(kinds(rows[3].segments, "converge")[0].color, 1);
});

test("two branch tips converge into their common parent", () => {
  const { rows } = computeGraph([n("x", "base"), n("y", "base"), n("base")]);
  assert.deepEqual(rows.map((r) => r.lane), [0, 1, 0]);
  assert.deepEqual(sig(rows[1].segments), ["bottom:1", "pass:0"]);
  assert.deepEqual(sig(rows[2].segments), ["converge:1>0", "top:0"]);
});

test("octopus merge allocates one lane per extra parent", () => {
  const { rows, maxWidth } = computeGraph([
    n("o", "p1", "p2", "p3"),
    n("p3", "r"),
    n("p2", "r"),
    n("p1", "r"),
    n("r"),
  ]);
  assert.deepEqual(sig(rows[0].segments), ["bottom:0", "merge:0>1", "merge:0>2"]);
  assert.deepEqual(rows.map((r) => r.lane), [0, 2, 1, 0, 0]);
  assert.equal(maxWidth, 3);
  // p3 sits in lane 2, p2 in lane 1; both end up converging into r at lane 0.
  assert.deepEqual(sig(rows[4].segments), ["converge:1>0", "converge:2>0", "top:0"]);
});

test("merge parent joins a lane already expecting it", () => {
  // x and m both need "b"; m's secondary parent reuses x's lane.
  const { rows } = computeGraph([n("x", "b"), n("m", "a", "b"), n("a", "b"), n("b")]);
  assert.deepEqual(rows.map((r) => r.lane), [0, 1, 1, 0]);
  assert.deepEqual(sig(rows[1].segments), ["bottom:1", "merge:1>0", "pass:0"]);
  assert.deepEqual(sig(rows[3].segments), ["converge:1>0", "top:0"]);
});

test("freed lanes are reused by later rows but not in the same row", () => {
  const { rows } = computeGraph([
    n("t1", "base"), // lane 0
    n("t2", "base"), // lane 1
    n("base", "root"), // lane 0, lane 1 converges and is freed here
    n("t3", "q"), // new tip: reuses lane 1
    n("q", "root"),
    n("root"),
  ]);
  assert.equal(rows[2].lane, 0);
  assert.equal(rows[3].lane, 1);

  // Converge + merge in one row: merge must not take the lane that just converged.
  const r2 = computeGraph([n("a", "m"), n("b", "m"), n("m", "p", "q"), n("q"), n("p")]).rows;
  assert.deepEqual(sig(r2[2].segments), ["bottom:0", "converge:1>0", "merge:0>2", "top:0"]);
  assert.equal(r2[3].lane, 2);
});

test("dashed edges carry through pass and converge segments", () => {
  const nodes: GraphNode[] = [{ sha: "WIP", parents: ["h"], dashed: true }, n("o", "h"), n("h")];
  const { rows } = computeGraph(nodes);
  assert.equal(rows[0].segments[0].dashed, true);
  assert.equal(kinds(rows[1].segments, "pass")[0].dashed, true);
  assert.equal(rows[2].lane, 0);
  assert.equal(kinds(rows[2].segments, "top")[0].dashed, true);
  assert.equal(kinds(rows[2].segments, "converge")[0].dashed, false);
});

test("missing parents keep their lane open to the end", () => {
  const { rows } = computeGraph([n("a", "gone"), n("b")]);
  assert.equal(rows[1].lane, 1);
  assert.deepEqual(sig(rows[1].segments), ["pass:0"]);
});

test("duplicate parents are ignored", () => {
  const { rows } = computeGraph([n("m", "a", "a"), n("a")]);
  assert.deepEqual(sig(rows[0].segments), ["bottom:0"]);
});

// ---------------------------------------------------------------- geometry self-check

import { layoutConflicts, segmentPath, CONVERGE_Y, MERGE_Y } from "./graph.ts";

/** deterministic PRNG (mulberry32) so failures are reproducible */
function rng(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = seed;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** random DAG listed children-before-parents, with merges, octopus merges and extra roots */
function randDag(n: number, rand: () => number): GraphNode[] {
  const nodes: GraphNode[] = [];
  for (let i = 0; i < n; i++) {
    const parents: string[] = [];
    if (i > 0 && rand() < 0.95) parents.push("n" + (i - 1 - Math.floor(rand() * Math.min(i, 4))));
    if (i > 2 && rand() < 0.25) parents.push("n" + Math.floor(rand() * (i - 1)));
    if (i > 3 && rand() < 0.05) parents.push("n" + Math.floor(rand() * (i - 1)));
    nodes.push({ sha: "n" + i, parents });
  }
  return nodes.reverse();
}

test("segment paths are orthogonal; converge turns above the node, merge below", () => {
  assert.ok(CONVERGE_Y < 0.5 && MERGE_Y > 0.5);
  for (const kind of ["pass", "top", "bottom", "converge", "merge"] as SegmentKind[]) {
    const pts = segmentPath({ kind, from: 1, to: kind === "converge" || kind === "merge" ? 3 : 1, color: 0, dashed: false });
    for (let k = 0; k + 1 < pts.length; k++) assert.ok(pts[k][0] === pts[k + 1][0] || pts[k][1] === pts[k + 1][1], kind);
  }
});

test("converge + merge on the same side of a node no longer share a stroke", () => {
  // row "X": lane 1 converges into X (lane 0) and X's second parent Q goes to a lane on the same side
  const h = [n("C1", "X"), n("C2", "X"), n("Z", "Q"), n("X", "P", "Q"), n("Q", "P"), n("P")];
  const g = computeGraph(h);
  assert.deepEqual(sig(g.rows[3].segments).filter((s) => s.startsWith("converge") || s.startsWith("merge")), ["converge:1>0", "merge:0>2"]);
  assert.deepEqual(layoutConflicts(h, g), []);
});

test("layoutConflicts detects edges sharing a horizontal (old center-line geometry)", () => {
  // the previous renderer drew converge and merge horizontals both at the node center
  const oldPath = (s: Segment) => {
    if (s.kind === "converge") return [[s.from, 0], [s.from, 0.5], [s.to, 0.5]] as const;
    if (s.kind === "merge") return [[s.from, 0.5], [s.to, 0.5], [s.to, 1]] as const;
    return segmentPath(s);
  };
  const h = [n("C1", "X"), n("C2", "X"), n("Z", "Q"), n("X", "P", "Q"), n("Q", "P"), n("P")];
  const p = layoutConflicts(h, computeGraph(h), oldPath as never);
  assert.ok(p.some((x) => x.includes("converge1>0 and merge0>2 overlap")), p.join("\n"));
  assert.deepEqual(layoutConflicts(h, computeGraph(h)), []);
});

test("random DAGs: no ambiguous overlaps / junctions, every line reaches its commit", () => {
  const rand = rng(12345);
  let rows = 0;
  for (let k = 0; k < 400; k++) {
    const d = randDag(20 + Math.floor(rand() * 80), rand);
    const g = computeGraph(d);
    rows += d.length;
    const p = layoutConflicts(d, g);
    assert.deepEqual(p, [], `dag #${k}: ${p.slice(0, 3).join("; ")}`);
  }
  assert.ok(rows > 10000);
});

test("random DAGs with WIP-like dashed tips and duplicate parents stay consistent", () => {
  const rand = rng(777);
  for (let k = 0; k < 100; k++) {
    const d = randDag(40, rand);
    d.unshift({ sha: "wip", parents: [d[0].sha], dashed: true });
    d.splice(3, 0, { sha: "stash", parents: [d[5].sha, d[5].sha], dashed: true });
    assert.deepEqual(layoutConflicts(d, computeGraph(d)), []);
  }
});
