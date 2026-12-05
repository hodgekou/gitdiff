import test from "node:test";
import assert from "node:assert/strict";
import { compareRemote, defaultBase, orderPair, tagsNewestFirst } from "./compare.ts";

const tags = tagsNewestFirst([
  { name: "v1.9", tagCreatedAt: 100 },
  { name: "v1.10", tagCreatedAt: 100 },
  { name: "v2.0", tagCreatedAt: 300 },
  { name: "v0.1", tagCreatedAt: 10 },
  { name: "nodate" },
]);

test("tagsNewestFirst sorts by date, then by version", () => {
  assert.deepEqual(
    tags.map((t) => t.name),
    ["v2.0", "v1.10", "v1.9", "v0.1", "nodate"],
  );
});

test("defaultBase picks the next older tag, else the next newer", () => {
  assert.equal(defaultBase(tags, "v2.0"), "v1.10");
  assert.equal(defaultBase(tags, "v1.10"), "v1.9");
  assert.equal(defaultBase(tags, "nodate"), "v0.1");
  assert.equal(defaultBase([{ name: "only" }], "only"), null);
  assert.equal(defaultBase(tags, "missing"), "v2.0");
});

test("orderPair puts the older tag first whichever was picked first", () => {
  assert.deepEqual(orderPair(tags, "v2.0", "v1.9"), { base: "v1.9", head: "v2.0" });
  assert.deepEqual(orderPair(tags, "v1.9", "v2.0"), { base: "v1.9", head: "v2.0" });
});

test("compareRemote prefers origin", () => {
  assert.equal(compareRemote(["upstream", "origin"]), "origin");
  assert.equal(compareRemote(["upstream"]), "upstream");
  assert.equal(compareRemote([]), null);
});
