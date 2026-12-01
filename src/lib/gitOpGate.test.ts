// Run: node --experimental-strip-types --test src/lib/gitOpGate.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { createGitOpGate } from "./gitOpGate.ts";

test("gitOpGate locks synchronously when idle and blocks new Git ops until unlocked", () => {
  const gate = createGitOpGate();
  assert.equal(gate.isLockedForUpdate(), false);
  assert.equal(gate.canStartGitOp(), true);

  // Busy -> refuses to lock and keeps admission open.
  assert.deepEqual(gate.tryLockForUpdate(() => ["Push"]), ["Push"]);
  assert.equal(gate.isLockedForUpdate(), false);
  assert.equal(gate.canStartGitOp(), true);

  // Idle -> locks synchronously and closes admission.
  assert.equal(gate.tryLockForUpdate(() => []), null);
  assert.equal(gate.isLockedForUpdate(), true);
  assert.equal(gate.canStartGitOp(), false);

  // Unlocking reopens admission.
  gate.unlockForUpdate();
  assert.equal(gate.isLockedForUpdate(), false);
  assert.equal(gate.canStartGitOp(), true);
});
