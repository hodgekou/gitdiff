// Run: node --experimental-strip-types --test src/lib/pushErrors.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { isLeaseFailure, isNonFastForward } from "./pushErrors.ts";

const NON_FF = `To github.com:a/b.git
 ! [rejected]        main -> main (non-fast-forward)
error: failed to push some refs to 'github.com:a/b.git'
hint: Updates were rejected because the tip of your current branch is behind`;
const FETCH_FIRST = `To github.com:a/b.git
 ! [rejected]        main -> main (fetch first)
error: failed to push some refs to 'github.com:a/b.git'`;
const HOOK = `remote: error: commit message does not follow policy
To example.com:a/b.git
 ! [remote rejected] main -> main (pre-receive hook declined)
error: failed to push some refs to 'example.com:a/b.git'`;
const PROTECTED = `remote: error: GH006: Protected branch update failed for refs/heads/main.
To github.com:a/b.git
 ! [remote rejected] main -> main (protected branch hook declined)
error: failed to push some refs`;
const STALE = `To github.com:a/b.git
 ! [rejected]        main -> main (stale info)
error: failed to push some refs to 'github.com:a/b.git'`;

test("only plain non-fast-forward rejections offer a force push", () => {
  assert.equal(isNonFastForward(NON_FF), true);
  assert.equal(isNonFastForward(FETCH_FIRST), true);
  assert.equal(isNonFastForward(HOOK), false);
  assert.equal(isNonFastForward(PROTECTED), false);
  assert.equal(isNonFastForward(STALE), false);
  assert.equal(isNonFastForward("fatal: Could not read from remote repository."), false);
  assert.equal(isNonFastForward("error: src refspec main does not match any"), false);
});

test("lease failures are recognised, server refusals are not", () => {
  assert.equal(isLeaseFailure(STALE), true);
  assert.equal(isLeaseFailure(NON_FF), false);
  assert.equal(isLeaseFailure(HOOK), false);
  assert.equal(isLeaseFailure(PROTECTED), false);
});
