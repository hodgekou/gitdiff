// Run: node --experimental-strip-types --test src/lib/detachable.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { detachable } from "./detachable.ts";

test("forwards calls until detached, then ignores them", () => {
  const got: number[] = [];
  const d = detachable((a: number, b: number) => got.push(a + b));
  d.handler(1, 2);
  d.detach();
  d.handler(3, 4);
  d.detach(); // idempotent
  assert.deepEqual(got, [3]);
});
