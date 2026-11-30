// Run: node --experimental-strip-types --test src/lib/updateProgress.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { updatePercent } from "./updateProgress.ts";

test("updatePercent: whole percent of a known size", () => {
  assert.equal(updatePercent(0, 200), 0);
  assert.equal(updatePercent(199, 200), 99);
  assert.equal(updatePercent(200, 200), 100);
});

test("updatePercent: clamped when more arrives than announced", () => {
  assert.equal(updatePercent(300, 200), 100);
});

test("updatePercent: null when the size is unknown", () => {
  assert.equal(updatePercent(10, null), null);
  assert.equal(updatePercent(10, 0), null);
  assert.equal(updatePercent(Number.NaN, 10), null);
});
