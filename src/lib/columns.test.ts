// Run: node --experimental-strip-types --test src/lib/columns.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  AUTO_GRAPH, AUTO_GRAPH_CAP, MAX_REF_AUTO, MIN_COL, MIN_MESSAGE,
  autoFitWidth, baseColumns, dragWidth, fitColumns, settleColumns, type FitInput,
} from "./columns.ts";
import type { Columns } from "./settingsSchema.ts";

const cols = (p: Partial<Columns> = {}): Columns => ({ ref: 170, graph: AUTO_GRAPH, author: 100, date: 124, sha: 68, ...p });
const sum = (c: Columns) => c.ref + c.graph + c.author + c.date + c.sha;
/** 5 lanes: 8px padding + 5 × 22 / 5 × 12 */
const LANES5 = { graphNeeded: 118, graphCompressed: 68 };
const fit = (p: Partial<FitInput> & { user: Columns; width: number }) => fitColumns({ ...LANES5, ...p });

test("wide window: stored widths are used as-is", () => {
  const user = cols({ graph: 260 });
  assert.deepEqual(fit({ user, width: 2000 }), user);
});

test("auto graph fits all lanes, up to the cap", () => {
  assert.equal(fit({ user: cols(), width: 2000 }).graph, 118);
  // 20 lanes need 448px at 22px: capped at 320 (lanes get compressed to fit)
  assert.equal(fitColumns({ user: cols(), width: 3000, graphNeeded: 448, graphCompressed: 248 }).graph, AUTO_GRAPH_CAP);
  // 40 lanes: even compressed they need 488px, so auto mode goes that far (every node stays visible)
  assert.equal(fitColumns({ user: cols(), width: 3000, graphNeeded: 888, graphCompressed: 488 }).graph, 488);
});

test("user narrows the graph below what the lanes need: the user's width wins", () => {
  // The old fit grew any width back to the full lane width (the reported "graph can't be resized").
  const user = cols({ graph: 60 });
  assert.equal(fit({ user, width: 2000 }).graph, 60);
  assert.equal(fitColumns({ user, width: 2000, graphNeeded: 448, graphCompressed: 248 }).graph, 60);
});

test("user widens the graph beyond what the lanes need: kept, never auto-shrunk while space allows", () => {
  const user = cols({ graph: 300 });
  assert.equal(fit({ user, width: 2000 }).graph, 300);
});

test("user widens ref in a narrow window: ref keeps the dragged width, author/date/sha give way", () => {
  // The old fit took ref first whenever there was a deficit, eating every pixel of the drag.
  const width = 900;
  const user = cols({ ref: 360 });
  const out = fit({ user, width, active: "ref" });
  assert.equal(out.ref, 360);
  assert.equal(out.graph, 118);
  assert.ok(out.author < 100 && out.date < 124, `author/date shrank: ${JSON.stringify(out)}`);
  assert.equal(sum(out) + MIN_MESSAGE, width);
});

test("ref is also kept when not dragging if author/date/sha can absorb the deficit", () => {
  const out = fit({ user: cols({ ref: 300 }), width: 900 });
  assert.equal(out.ref, 300);
  assert.equal(sum(out) + MIN_MESSAGE, 900);
});

test("the column being dragged is clamped only when nothing else can give way", () => {
  const width = 800;
  const out = fit({ user: cols({ ref: 700 }), width, active: "ref" });
  assert.deepEqual({ ...out, ref: 0 }, { ref: 0, graph: 48, author: 64, date: 80, sha: 48 });
  assert.equal(sum(out) + MIN_MESSAGE, width);
  assert.ok(out.ref >= MIN_COL);
});

test("message minimum is respected while columns can shrink", () => {
  for (const width of [700, 800, 900, 1000, 1200]) {
    const out = fit({ user: cols({ ref: 260, author: 160 }), width });
    assert.ok(sum(out) + MIN_MESSAGE <= width, `width ${width}: ${JSON.stringify(out)}`);
  }
  // too narrow for anything: every column at its floor, the graph last
  const tiny = fit({ user: cols(), width: 300 });
  assert.deepEqual(tiny, { ref: 90, graph: 48, author: 64, date: 80, sha: 48 });
});

test("settling after a drag keeps the released layout stable", () => {
  const width = 900;
  const user = cols({ ref: 350 });
  const base = baseColumns(user, LANES5.graphNeeded, LANES5.graphCompressed);
  const during = fit({ user, width, active: "ref" });
  const stored = settleColumns(user, during, base, "ref");
  assert.deepEqual(fit({ user: stored, width }), during);
  // the auto graph wasn't narrowed, so it stays in auto mode
  assert.equal(stored.graph, AUTO_GRAPH);
});

test("dragging and auto-fitting clamp widths and avoid the auto sentinel", () => {
  assert.equal(dragWidth("ref", 170, 50, "right"), 220);
  assert.equal(dragWidth("author", 100, 30, "left"), 70);
  assert.equal(dragWidth("sha", 68, 500, "left"), MIN_COL);
  assert.equal(dragWidth("graph", 150, AUTO_GRAPH - 150, "right"), AUTO_GRAPH + 1);
  assert.equal(dragWidth("graph", 900, 300, "right"), 1200); // graph may exceed the text-column max
  assert.equal(autoFitWidth("ref", 1000), MAX_REF_AUTO);
  assert.equal(autoFitWidth("graph", 448), 448);
  assert.equal(autoFitWidth("graph", 10), MIN_COL);
});

test("hidden columns take no width and free it for the others", () => {
  const user = cols({ graph: 260 });
  const out = fit({ user, width: 2000, hidden: ["author", "sha"] });
  assert.equal(out.author, 0);
  assert.equal(out.sha, 0);
  assert.equal(out.ref, 170);
  // narrow window: the hidden columns' width is not counted against the message minimum
  const narrow = cols({ graph: 118 });
  const all = fit({ user: narrow, width: 170 + 118 + 100 + 124 + 68 + MIN_MESSAGE - 150 });
  const less = fit({ user: narrow, width: 170 + 118 + 100 + 124 + 68 + MIN_MESSAGE - 150, hidden: ["author", "sha"] });
  assert.ok(all.ref < 170 || all.date < 124, "everything shown: something has to give");
  assert.deepEqual({ ref: less.ref, date: less.date }, { ref: 170, date: 124 });
});

test("reserved width (the worktree column) counts against the message minimum", () => {
  const user = cols({ graph: 118 });
  const width = 170 + 118 + 100 + 124 + 68 + MIN_MESSAGE;
  assert.deepEqual(fit({ user, width }), user);
  const out = fit({ user, width, reserved: 150 });
  assert.equal(sum(out), sum(user) - 150);
});

test("a hidden message column needs no minimum", () => {
  const user = cols({ graph: 118 });
  const width = 170 + 118 + 100 + 124 + 68;
  assert.deepEqual(fit({ user, width, noMessage: true }), user);
});

test("settle never persists a hidden column's zero width", () => {
  const user = cols({ graph: 260, ref: 300 });
  const base = baseColumns(user, LANES5.graphNeeded, LANES5.graphCompressed);
  const fitted = fit({ user, width: 2000, hidden: ["author"], active: "ref" });
  const stored = settleColumns(user, fitted, base, "ref", ["author"]);
  assert.equal(stored.author, 100);
  assert.equal(stored.ref, 300);
});
