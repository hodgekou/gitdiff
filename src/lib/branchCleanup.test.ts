import test from "node:test";
import assert from "node:assert/strict";
import type { CleanupBranch, CleanupScan } from "../api/git";
import { classify, defaultSelection, groupByRemote, monthsSince, ownRemote, shortName, staleCutoff, type CleanupContext } from "./branchCleanup.ts";

const now = new Date(2026, 11, 2, 12); // 2026-12-02
const day = (y: number, m: number, d: number) => Math.floor(new Date(y, m - 1, d, 12).getTime() / 1000);

function br(name: string, time: number, merged: boolean, remote: string | null = null): CleanupBranch {
  return {
    kind: remote ? "remote" : "local",
    name,
    full: remote ? `refs/remotes/${name}` : `refs/heads/${name}`,
    remote,
    sha: "a".repeat(40),
    time,
    merged,
  };
}

const recent = day(2026, 11, 20);
const old = day(2026, 5, 1);
const scan: CleanupScan = {
  base: "master",
  headUpstream: "refs/remotes/origin/current",
  pushRemote: null,
  remotes: ["origin", "team/fork"],
  baseRefs: ["refs/heads/master", "refs/remotes/origin/master"],
  branches: [
    br("master", recent, true),
    br("develop", old, true),
    br("feat/done", recent, true),
    br("feat/old", old, false),
    br("feat/new", recent, false),
    br("current", old, true),
    br("in-worktree", old, false),
    br("origin/master", recent, true, "origin"),
    br("origin/feat/done", recent, true, "origin"),
    br("origin/current", old, false, "origin"),
    br("team/fork/legacy", day(2025, 1, 1), false, "team/fork"),
  ],
};
const ctx: CleanupContext = { headBranch: "current", headUpstream: scan.headUpstream, worktreeBranches: ["in-worktree"], now };

const view = (rows: { branch: CleanupBranch; skip: string | null }[]) => rows.map((r) => `${r.branch.name}${r.skip ? `:${r.skip}` : ""}`);

test("both rules: merged or stale, protected ones kept and listed last", () => {
  const r = classify(scan, ctx, { merged: true, stale: true });
  assert.deepEqual(view(r.local), ["feat/old", "feat/done", "current:head", "develop:protected", "in-worktree:worktree", "master:base"]);
  assert.deepEqual(view(r.remote), ["team/fork/legacy", "origin/feat/done", "origin/current:headUpstream", "origin/master:base"]);
});

test("single rules", () => {
  const merged = classify(scan, ctx, { merged: true, stale: false });
  assert.deepEqual(view(merged.local).filter((x) => !x.includes(":")), ["feat/done"]);
  const stale = classify(scan, ctx, { merged: false, stale: true });
  assert.deepEqual(view(stale.local).filter((x) => !x.includes(":")), ["feat/old"]);
  assert.deepEqual(classify(scan, ctx, { merged: false, stale: false }), { local: [], remote: [] });
});

test("without a base branch nothing counts as merged", () => {
  const r = classify({ ...scan, base: null }, ctx, { merged: true, stale: false });
  assert.deepEqual(r, { local: [], remote: [] });
});

test("stale cutoff is three calendar months", () => {
  assert.equal(staleCutoff(now), Math.floor(new Date(2026, 8, 2, 12).getTime() / 1000));
  assert.equal(staleCutoff(new Date(2026, 4, 31, 12)), day(2026, 2, 28));
  assert.equal(monthsSince(day(2026, 9, 3), now), 2);
  assert.equal(monthsSince(day(2026, 9, 2), now), 3);
  assert.equal(monthsSince(day(2025, 12, 2), now), 12);
  assert.equal(monthsSince(day(2027, 1, 1), now), 0);
});

test("shortName strips multi-segment remote names", () => {
  assert.equal(shortName(br("team/fork/legacy", 1, false, "team/fork")), "legacy");
  assert.equal(shortName(br("feat/x", 1, false)), "feat/x");
});

test("own remote: git's push remote, then origin, then the only remote", () => {
  // fork workflow: the branch tracks upstream, pushes go to origin
  assert.equal(ownRemote(["origin", "upstream"], "origin"), "origin");
  assert.equal(ownRemote(["origin", "fork"], "fork"), "fork");
  assert.equal(ownRemote(["origin", "fork"], null), "origin");
  assert.equal(ownRemote(["origin"], "not-cleanable"), null);
  assert.equal(ownRemote(["mine"], null), "mine");
  assert.equal(ownRemote(["a", "b"], null), null);
  assert.equal(ownRemote([], null), null);
});

test("only the own remote's branches start selected; groups put it first", () => {
  const r = classify(scan, ctx, { merged: true, stale: true });
  const all = [...r.local, ...r.remote];
  assert.deepEqual([...defaultSelection(all, "origin")].sort(), ["refs/heads/feat/done", "refs/heads/feat/old", "refs/remotes/origin/feat/done"]);
  assert.deepEqual([...defaultSelection(all, "team/fork")].sort(), ["refs/heads/feat/done", "refs/heads/feat/old", "refs/remotes/team/fork/legacy"]);
  assert.deepEqual([...defaultSelection(all, null)].sort(), ["refs/heads/feat/done", "refs/heads/feat/old"]);
  assert.deepEqual(groupByRemote(r.remote, "team/fork").map((g) => g.remote), ["team/fork", "origin"]);
  assert.deepEqual(groupByRemote(r.remote, null).map((g) => g.remote), ["origin", "team/fork"]);
  assert.deepEqual(view(groupByRemote(r.remote, null)[0].rows), ["origin/feat/done", "origin/current:headUpstream", "origin/master:base"]);
});

test("changing cleanup rules preserves an explicit exclusion on either tab", () => {
  const keep = "refs/remotes/origin/feat/done";
  const overrides = new Map([[keep, false]]);
  for (const stale of [true, false, true]) {
    const { local, remote } = classify(scan, ctx, { merged: true, stale });
    const selected = defaultSelection([...local, ...remote], "origin", overrides);
    assert.equal(selected.has(keep), false);
    assert.equal(selected.has("refs/heads/feat/done"), true);
  }
});
