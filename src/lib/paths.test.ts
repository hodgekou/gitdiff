// Run: node --experimental-strip-types --test src/lib/paths.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { withOldPaths } from "./paths.ts";

test("withOldPaths adds rename / copy sources and dedupes", () => {
  assert.deepEqual(withOldPaths([]), []);
  assert.deepEqual(withOldPaths([{ path: "a" }, { path: "b", oldPath: null }]), ["a", "b"]);
  assert.deepEqual(withOldPaths([{ path: "new", oldPath: "old" }]), ["new", "old"]);
  assert.deepEqual(
    withOldPaths([
      { path: "b", oldPath: "a" },
      { path: "a" },
      { path: "c", oldPath: "a" },
      { path: "d", oldPath: "d" },
    ]),
    ["b", "a", "c", "d"],
  );
});
