import { test } from "node:test";
import assert from "node:assert/strict";
import { remoteCheckDue } from "./autoFetch.ts";

test("automatic checks respect the full configured interval and the off switch", () => {
  assert.equal(remoteCheckDue(undefined, 0), false);
  assert.equal(remoteCheckDue(null, 10), true);
  assert.equal(remoteCheckDue(1000, 10, 600_999), false);
  assert.equal(remoteCheckDue(1000, 10, 601_000), true);
});
