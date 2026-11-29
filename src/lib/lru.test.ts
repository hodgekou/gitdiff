// Run: node --experimental-strip-types --test src/lib/lru.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { Lru } from "./lru.ts";

test("evicts the least recently used entry by count", () => {
  const c = new Lru<string, number>({ maxEntries: 2 });
  c.set("a", 1);
  c.set("b", 2);
  assert.equal(c.get("a"), 1); // a becomes most recent
  c.set("c", 3);
  assert.equal(c.has("b"), false);
  assert.deepEqual([...c.keys()], ["a", "c"]);
  assert.equal(c.size, 2);
});

test("peek does not change recency", () => {
  const c = new Lru<string, number>({ maxEntries: 2 });
  c.set("a", 1);
  c.set("b", 2);
  assert.equal(c.peek("a"), 1);
  c.set("c", 3);
  assert.equal(c.has("a"), false);
  assert.equal(c.peek("missing"), undefined);
});

test("evicts by total size and tracks it", () => {
  const c = new Lru<string, string>({ maxSize: 10, sizeOf: (v) => v.length });
  c.set("a", "xxxx");
  c.set("b", "yyyy");
  assert.equal(c.totalSize, 8);
  c.set("c", "zzzz"); // 12 > 10: drop a
  assert.deepEqual([...c.keys()], ["b", "c"]);
  assert.equal(c.totalSize, 8);
  c.set("b", "y"); // replacing adjusts the total
  assert.equal(c.totalSize, 5);
  assert.deepEqual([...c.keys()], ["c", "b"]);
});

test("a value larger than maxSize is not stored and drops the old value", () => {
  const c = new Lru<string, string>({ maxSize: 5, sizeOf: (v) => v.length });
  assert.equal(c.set("a", "abc"), true);
  assert.equal(c.set("a", "abcdefgh"), false);
  assert.equal(c.has("a"), false);
  assert.equal(c.totalSize, 0);
  assert.equal(c.set("b", "12345"), true); // exactly maxSize fits
});

test("both limits apply together", () => {
  const c = new Lru<number, number>({ maxEntries: 3, maxSize: 100, sizeOf: (v) => v });
  for (let i = 1; i <= 5; i++) c.set(i, 1);
  assert.deepEqual([...c.keys()], [3, 4, 5]);
  c.set(6, 99);
  assert.deepEqual([...c.keys()], [5, 6]);
  assert.equal(c.totalSize, 100);
});

test("bad sizes count as 0; delete and clear", () => {
  const c = new Lru<string, number>({ maxSize: 1, sizeOf: (v) => v });
  c.set("nan", NaN);
  c.set("neg", -5);
  assert.equal(c.size, 2);
  assert.equal(c.totalSize, 0);
  assert.equal(c.delete("nan"), true);
  assert.equal(c.delete("nan"), false);
  c.clear();
  assert.equal(c.size, 0);
  assert.equal(c.totalSize, 0);
});

test("maxEntries 0 stores nothing", () => {
  const c = new Lru<string, number>({ maxEntries: 0 });
  assert.equal(c.set("a", 1), false);
  assert.equal(c.size, 0);
});
