// Run: node --experimental-strip-types --test src/lib/hash.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { hashJson, hashString } from "./hash.ts";

test("hashString is deterministic and short", () => {
  const big = "x".repeat(100_000);
  assert.equal(hashString(big), hashString("x".repeat(100_000)));
  assert.ok(hashString(big).length < 30);
  assert.equal(hashString(""), hashString(""));
});

test("hashString tells close strings apart", () => {
  const seen = new Set<string>();
  for (let i = 0; i < 20_000; i++) seen.add(hashString(`refs/heads/feature-${i}\u0000${i.toString(16)}`));
  assert.equal(seen.size, 20_000);
  assert.notEqual(hashString("ab"), hashString("ba"));
  assert.notEqual(hashString("a"), hashString("a\u0000"));
});

test("hashJson compares values structurally (same key order)", () => {
  assert.equal(hashJson({ a: 1, b: [1, 2] }), hashJson({ a: 1, b: [1, 2] }));
  assert.notEqual(hashJson({ a: 1, b: [1, 2] }), hashJson({ a: 1, b: [2, 1] }));
  assert.equal(hashJson(undefined), hashJson(null));
  assert.notEqual(hashJson(null), hashJson({}));
});
