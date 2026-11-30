import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { planConflictResolution, shouldConfirmResolution, willDeleteFile } from "./conflictPlan.ts";

describe("conflictPlan", () => {
  it("classifies delete vs keep across all 7 unmerged XY codes", () => {
    assert.equal(willDeleteFile("UU", "ours"), false);
    assert.equal(willDeleteFile("UU", "theirs"), false);
    assert.equal(willDeleteFile("AA", "ours"), false);
    assert.equal(willDeleteFile("AA", "theirs"), false);

    assert.equal(willDeleteFile("DU", "ours"), true);
    assert.equal(willDeleteFile("DU", "theirs"), false);
    assert.equal(willDeleteFile("UA", "ours"), true);
    assert.equal(willDeleteFile("UA", "theirs"), false);

    assert.equal(willDeleteFile("UD", "ours"), false);
    assert.equal(willDeleteFile("UD", "theirs"), true);
    assert.equal(willDeleteFile("AU", "ours"), false);
    assert.equal(willDeleteFile("AU", "theirs"), true);

    assert.equal(willDeleteFile("DD", "ours"), true);
    assert.equal(willDeleteFile("DD", "theirs"), true);
  });

  it("plans mixed batch resolutions and flags deletions", () => {
    const plan = planConflictResolution(
      [
        { path: "a.ts", xy: "UU" },
        { path: "b.ts", xy: "DU" },
        { path: "c.ts", xy: "UD" },
      ],
      "ours",
    );
    assert.deepEqual(plan.deletePaths, ["b.ts"]);
    assert.deepEqual(plan.overwritePaths, ["a.ts", "c.ts"]);
    assert.equal(shouldConfirmResolution(plan), true);
  });

  it("does not require confirmation for a single non-deleting overwrite", () => {
    const plan = planConflictResolution([{ path: "a.ts", xy: "UU" }], "theirs");
    assert.equal(plan.deletePaths.length, 0);
    assert.equal(shouldConfirmResolution(plan), false);
  });

  it("requires confirmation for a single deleting conflict", () => {
    const plan = planConflictResolution([{ path: "gone.ts", xy: "UD" }], "theirs");
    assert.deepEqual(plan.deletePaths, ["gone.ts"]);
    assert.equal(shouldConfirmResolution(plan), true);
  });
});
