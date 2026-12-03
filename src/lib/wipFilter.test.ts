import test from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_PR_FILTER_RULES as R } from "./prFilter.ts";
import { dragCommitDesc, dragSplit, filterWip, stageTargets, summarizeWip, WIP_SPLIT_MAX, WIP_SPLIT_MIN } from "./wipFilter.ts";

const unstaged = [
  { path: "internal/sms/entity.go" },
  { path: "internal/sms/entity_test.go" },
  { path: "internal/sms/mocks/repo.go" },
  { path: "web/a.mock" },
  { path: "README.md" },
];
const staged = [
  { path: "internal/sms/entity_test.go" }, // partly staged
  { path: "pkg/new_test.go", oldPath: "pkg/old_test.go" }, // staged rename
];

test("summarizeWip counts distinct paths across both lists", () => {
  const s = summarizeWip([unstaged, staged], R);
  assert.deepEqual(s.roleCounts, { source: 1, test: 2, mock: 2, docs: 1 });
});

test("filterWip: no chip keeps everything, include / exclude chips filter by role", () => {
  assert.equal(filterWip(unstaged, {}, R).length, 5);
  assert.deepEqual(filterWip(unstaged, { test: 1 }, R).map((f) => f.path), ["internal/sms/entity_test.go"]);
  assert.deepEqual(
    filterWip(unstaged, { test: -1, mock: -1 }, R).map((f) => f.path),
    ["internal/sms/entity.go", "README.md"],
  );
});

test("stageTargets defaults to tests + mocks among the unstaged files", () => {
  assert.deepEqual(
    stageTargets(unstaged, {}, R).map((f) => f.path),
    ["internal/sms/entity_test.go", "internal/sms/mocks/repo.go", "web/a.mock"],
  );
});

test("stageTargets follows the chips when any is set", () => {
  assert.deepEqual(stageTargets(unstaged, { docs: 1 }, R).map((f) => f.path), ["README.md"]);
  assert.deepEqual(stageTargets(unstaged, { source: -1, test: -1, mock: -1 }, R).map((f) => f.path), ["README.md"]);
  assert.deepEqual(stageTargets([], {}, R), []);
});

test("dragSplit clamps to the minimum section height and the ratio bounds", () => {
  assert.equal(dragSplit(200, 0, 400), 0.5);
  assert.equal(dragSplit(200, 100, 400), 0.75);
  assert.equal(dragSplit(200, -1000, 400), 90 / 400);
  assert.equal(dragSplit(200, 1000, 400), 310 / 400);
  assert.equal(dragSplit(500, 1000, 2000), 0.75);
  assert.equal(dragSplit(1700, 1000, 2000), WIP_SPLIT_MAX);
  assert.equal(dragSplit(50, -1000, 2000), WIP_SPLIT_MIN);
  assert.equal(dragSplit(0, 0, 0), 0.5);
});

test("dragCommitDesc grows upward into the file area, keeping both minimums", () => {
  assert.equal(dragCommitDesc(64, -100, 500), 164);
  assert.equal(dragCommitDesc(64, 50, 500), 40); // shrinks to the minimum
  assert.equal(dragCommitDesc(64, -1000, 500), 64 + 500 - 120); // file area keeps 120px
  assert.equal(dragCommitDesc(200, -50, 100), 200); // no room above: never grows, but keeps its size
  assert.equal(dragCommitDesc(200, 30, 100), 170);
});
