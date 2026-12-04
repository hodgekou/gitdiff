// Run: node --experimental-strip-types --test src/lib/cloneProgress.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseCloneProgress } from "./cloneProgress.ts";

test("parseCloneProgress: phases, percent, transfer detail and overall share", () => {
  assert.deepEqual(parseCloneProgress("remote: Enumerating objects: 52310, done."), { phase: "remote", percent: null, detail: null, overall: null });
  assert.deepEqual(parseCloneProgress("remote: Compressing objects:  45% (900/2000)"), { phase: "remote", percent: 45, detail: null, overall: null });
  assert.deepEqual(parseCloneProgress("Receiving objects:  45% (23540/52310), 12.34 MiB | 3.10 MiB/s"), {
    phase: "receiving", percent: 45, detail: "12.34 MiB | 3.10 MiB/s", overall: 36,
  });
  assert.deepEqual(parseCloneProgress("Receiving objects: 100% (52310/52310), 120.50 MiB | 8.00 MiB/s, done."), {
    phase: "receiving", percent: 100, detail: "120.50 MiB | 8.00 MiB/s", overall: 80,
  });
  // before git knows the rate there is no detail
  assert.equal(parseCloneProgress("Receiving objects:   1% (523/52310)")?.detail, null);
  assert.equal(parseCloneProgress("Resolving deltas:  50% (100/200)")?.overall, 88);
  assert.equal(parseCloneProgress("Resolving deltas: 100% (200/200), done.")?.overall, 95);
  assert.equal(parseCloneProgress("Updating files: 100% (3000/3000), done.")?.overall, 100);
});

test("parseCloneProgress: other lines are not progress", () => {
  for (const l of ["Cloning into 'repo'...", "", "warning: redirecting to https://x/", "fatal: repository not found", "remote: Total 52310 (delta 1), reused 0"]) {
    assert.equal(parseCloneProgress(l), null, l);
  }
});
