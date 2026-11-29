// Run: node --experimental-strip-types --test src/lib/unloadPolicy.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { pickUnload, UNLOAD_POLICY, type TabActivity } from "./unloadPolicy.ts";

const MIN = 60_000;
const NOW = 1_000_000_000;
const tab = (root: string, idleMin: number, p: Partial<TabActivity> = {}): TabActivity => ({
  root,
  inactiveSince: NOW - idleMin * MIN,
  loaded: true,
  busy: false,
  ...p,
});

test("defaults: 10 minutes idle, 5 loaded inactive tabs", () => {
  assert.deepEqual(UNLOAD_POLICY, { idleMs: 10 * MIN, maxLoaded: 5 });
});

test("tabs idle for 10 minutes or more are unloaded", () => {
  assert.deepEqual(pickUnload([tab("a", 9.9), tab("b", 10), tab("c", 60)], NOW), ["b", "c"]);
});

test("unloaded or busy tabs are left alone", () => {
  assert.deepEqual(pickUnload([tab("a", 30, { loaded: false }), tab("b", 30, { busy: true })], NOW), []);
});

test("LRU: beyond 5 loaded inactive tabs, the least recently used go first", () => {
  const tabs = [tab("t1", 1), tab("t7", 7), tab("t2", 2), tab("t6", 6), tab("t3", 3), tab("t5", 5), tab("t4", 4)];
  assert.deepEqual(pickUnload(tabs, NOW).sort(), ["t6", "t7"]);
});

test("idle and cap combine; busy tabs don't count against the cap", () => {
  const tabs = [
    tab("old", 15),
    tab("busy", 1, { busy: true }),
    tab("a", 1),
    tab("b", 2),
    tab("c", 3),
    tab("d", 4),
    tab("e", 5),
    tab("f", 6),
  ];
  assert.deepEqual(pickUnload(tabs, NOW).sort(), ["f", "old"]);
  assert.deepEqual(pickUnload(tabs, NOW, { idleMs: 3 * MIN, maxLoaded: 1 }).sort(), ["b", "c", "d", "e", "f", "old"]);
  assert.deepEqual(pickUnload(tabs, NOW, { idleMs: Infinity, maxLoaded: 0 }).sort(), ["a", "b", "c", "d", "e", "f", "old"]);
});
