// Run: node --experimental-strip-types --test src/lib/refMemo.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { refMemo } from "./refMemo.ts";

test("same key + signature reuses the value", () => {
  const memo = refMemo<object, { n: number }>();
  const key = {};
  let calls = 0;
  const a = memo(key, "s", () => ({ n: ++calls }));
  const b = memo(key, "s", () => ({ n: ++calls }));
  assert.equal(a, b);
  assert.equal(calls, 1);
});

test("a new signature recomputes and replaces the value", () => {
  const memo = refMemo<object, number>();
  const key = {};
  let calls = 0;
  assert.equal(memo(key, "a", () => ++calls), 1);
  assert.equal(memo(key, "b", () => ++calls), 2);
  assert.equal(memo(key, "a", () => ++calls), 3); // only the latest signature is kept
});

test("keys are independent (identity, not structure)", () => {
  const memo = refMemo<number[], string>();
  const k1 = [1, 2];
  const k2 = [1, 2];
  assert.equal(memo(k1, "", () => "one"), "one");
  assert.equal(memo(k2, "", () => "two"), "two");
  assert.equal(memo(k1, "", () => "x"), "one");
});
