// Run: node --experimental-strip-types --test src/lib/version.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { checkGitVersion, parseVersion, versionLess } from "./version.ts";

test("parseVersion handles vendor suffixes", () => {
  assert.deepEqual(parseVersion("2.45.1"), [2, 45, 1]);
  assert.deepEqual(parseVersion("2.39.3 (Apple Git-146)"), [2, 39, 3]);
  assert.deepEqual(parseVersion("git version 2.44.0.windows.1"), [2, 44, 0]);
  assert.deepEqual(parseVersion("2.30"), [2, 30, 0]);
  assert.equal(parseVersion("garbage"), null);
  assert.equal(parseVersion(null), null);
});

test("versionLess compares numerically", () => {
  assert.equal(versionLess([2, 9, 0], [2, 30, 0]), true);
  assert.equal(versionLess([2, 30, 0], [2, 30, 0]), false);
  assert.equal(versionLess([2, 30, 1], [2, 30, 0]), false);
  assert.equal(versionLess([1, 99, 99], [2, 0, 0]), true);
});

test("checkGitVersion", () => {
  assert.deepEqual(checkGitVersion(null), { kind: "missing" });
  assert.deepEqual(checkGitVersion(""), { kind: "missing" });
  assert.deepEqual(checkGitVersion("2.25.1"), { kind: "old", version: "2.25.1" });
  assert.deepEqual(checkGitVersion("2.30.0"), { kind: "ok" });
  assert.deepEqual(checkGitVersion("2.47.0.windows.2"), { kind: "ok" });
});
