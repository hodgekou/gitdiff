// Run: node --experimental-strip-types --test src/lib/rowWindow.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { scrollStep, stepWindow } from "./rowWindow.ts";

test("scrollStep changes once per step of rows", () => {
  assert.equal(scrollStep(0, 28, 8), 0);
  assert.equal(scrollStep(28 * 8 - 1, 28, 8), 0);
  assert.equal(scrollStep(28 * 8, 28, 8), 1);
  assert.equal(scrollStep(-50, 28, 8), 0); // rubber-band overscroll
  assert.equal(scrollStep(100, 0, 8), 0);
});

test("the window always covers every visible row plus the overscan", () => {
  const rowH = 28;
  const step = 8;
  const overscan = 8;
  for (const count of [0, 1, 5, 40, 1000]) {
    for (const viewH of [0, 100, 600, 1234]) {
      for (let st = 0; st <= count * rowH; st += 7) {
        const { start, end } = stepWindow(scrollStep(st, rowH, step), viewH, rowH, count, step, overscan);
        const firstVis = Math.floor(st / rowH);
        const lastVis = Math.min(count, Math.ceil((st + viewH) / rowH)); // exclusive
        assert.ok(start <= Math.max(0, Math.min(count, firstVis - overscan)), `start ${start} st ${st}`);
        assert.ok(end >= Math.min(count, lastVis + overscan), `end ${end} st ${st} viewH ${viewH} count ${count}`);
        assert.ok(start >= 0 && end <= count && start <= end);
        // and not much more than that
        assert.ok(end - start <= Math.ceil(viewH / rowH) + 2 * step + 2 * overscan + 1);
      }
    }
  }
});

test("the window only changes when the step changes", () => {
  const seen = new Set<string>();
  let renders = 0;
  let last = "";
  for (let st = 0; st < 28 * 800; st += 3) {
    const w = stepWindow(scrollStep(st, 28, 8), 700, 28, 1000, 8, 8);
    const k = `${w.start}-${w.end}`;
    if (k !== last) renders++;
    last = k;
    seen.add(k);
  }
  // ~22400 px of scrolling in 3 px steps: 100 windows instead of ~800 row changes / ~7500 scroll events
  assert.ok(renders <= 101, String(renders));
});
