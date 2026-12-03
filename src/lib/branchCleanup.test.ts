import test from "node:test";
import assert from "node:assert/strict";
import type { CleanupBranch, CleanupScan, MergeKind } from "../api/git";
import { ageSince, classify, contentOnly, defaultSelection, groupByRemote, monthsSince, ownRemote, remoteCopy, shortName, staleCutoff, type CleanupContext } from "./branchCleanup.ts";

const now = new Date(2026, 11, 2, 12); // 2026-12-02
const day = (y: number, m: number, d: number) => Math.floor(new Date(y, m - 1, d, 12).getTime() / 1000);

function br(name: string, time: number, merged: boolean | MergeKind, remote: string | null = null): CleanupBranch {
  return {
    kind: remote ? "remote" : "local",
    name,
    full: remote ? `refs/remotes/${name}` : `refs/heads/${name}`,
    remote,
    sha: "a".repeat(40),
    time,
    upstream: null,
    gone: false,
    merged: merged === true ? "ancestor" : merged === false ? null : merged,
  };
}

const recent = day(2026, 11, 20);
const old = day(2026, 5, 1);
const scan: CleanupScan = {
  base: "master",
  headUpstream: "refs/remotes/origin/current",
  pushRemote: null,
  contentIncomplete: false,
  contentRemotes: ["origin"],
  allRemotes: true,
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
const ctx: CleanupContext = { headBranch: "current", headUpstream: scan.headUpstream, worktrees: [{ branch: "in-worktree", path: "/w/in", head: "a".repeat(40), removable: false }], now };

const view = (rows: { branch: CleanupBranch; skip: string | null }[]) => rows.map((r) => `${r.branch.name}${r.skip ? `:${r.skip}` : ""}`);

test("both rules: merged or stale, protected ones kept and listed last", () => {
  const r = classify(scan, ctx, { merged: true, period: "3m" as const, stale: true, gone: false, worktrees: true });
  assert.deepEqual(view(r.local), ["feat/old", "feat/done", "current:head", "develop:protected", "in-worktree:worktree", "master:base"]);
  assert.deepEqual(view(r.remote), ["team/fork/legacy", "origin/feat/done", "origin/current:headUpstream", "origin/master:base"]);
});

test("single rules", () => {
  const merged = classify(scan, ctx, { merged: true, period: "3m" as const, stale: false, gone: false, worktrees: true });
  assert.deepEqual(view(merged.local).filter((x) => !x.includes(":")), ["feat/done"]);
  const stale = classify(scan, ctx, { merged: false, period: "3m" as const, stale: true, gone: false, worktrees: true });
  assert.deepEqual(view(stale.local).filter((x) => !x.includes(":")), ["feat/old"]);
  assert.deepEqual(classify(scan, ctx, { merged: false, period: "3m" as const, stale: false, gone: false, worktrees: true }), { local: [], remote: [] });
});

test("without a base branch nothing counts as merged", () => {
  const r = classify({ ...scan, base: null }, ctx, { merged: true, period: "3m" as const, stale: false, gone: false, worktrees: true });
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
  const r = classify(scan, ctx, { merged: true, period: "3m" as const, stale: true, gone: false, worktrees: true });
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
    const { local, remote } = classify(scan, ctx, { merged: true, period: "3m" as const, stale, gone: false, worktrees: true });
    const selected = defaultSelection([...local, ...remote], "origin", overrides);
    assert.equal(selected.has(keep), false);
    assert.equal(selected.has("refs/heads/feat/done"), true);
  }
});

test("squash / rebase merged branches: their own sub-rule, and only they need the base check", () => {
  const s: CleanupScan = {
    ...scan,
    branches: [br("feat/squashed", recent, "content"), br("feat/squashed-old", old, "content"), br("feat/done", recent, true), br("origin/feat/squashed", recent, "content", "origin")],
  };
  const all = classify(s, ctx, { merged: true, period: "3m" as const, stale: true, gone: false, worktrees: true });
  assert.deepEqual(view(all.local), ["feat/squashed-old", "feat/done", "feat/squashed"]);
  assert.deepEqual(all.local.map((r) => r.merged), ["content", "ancestor", "content"]);
  const rules = { merged: true, period: "3m" as const, stale: true, gone: false, worktrees: true };
  assert.deepEqual(all.local.map((r) => contentOnly(r, rules)), [false, false, true]);
  assert.equal(contentOnly(all.local[0], { ...rules, stale: false }), true);
  assert.deepEqual(view(all.remote), ["origin/feat/squashed"]);
  // no base branch: nothing is merged either way
  assert.deepEqual(classify({ ...s, base: null }, ctx, { merged: true, period: "3m" as const, stale: false, gone: false, worktrees: true }), { local: [], remote: [] });
});

test("branches in another worktree: offered with that worktree only when it can be removed and is on the scanned commit", () => {
  const s: CleanupScan = { ...scan, branches: [br("wt/ok", old, true), br("wt/moved", old, true), br("wt/locked", old, true), br("wt/twice", old, true)] };
  const wt = (branch: string, removable = true, head = "a".repeat(40)) => ({ branch, path: `/w/${branch}`, head, removable });
  const c: CleanupContext = {
    ...ctx,
    worktrees: [wt("wt/ok"), wt("wt/moved", true, "b".repeat(40)), wt("wt/locked", false), wt("wt/twice"), wt("wt/twice")],
  };
  const rules = { merged: true, period: "3m" as const, stale: true, gone: false, worktrees: true };
  const on = classify(s, c, rules).local;
  assert.deepEqual(view(on), ["wt/ok", "wt/locked:worktree", "wt/moved:worktree", "wt/twice:worktree"]);
  assert.deepEqual(on.map((r) => r.worktree), ["/w/wt/ok", null, null, null]);
  const off = classify(s, c, { ...rules, worktrees: false }).local;
  assert.ok(off.every((r) => r.skip === "worktree" && r.worktree === null));
});

test("stale periods: 3 months to 3 days, and how old a branch reads", () => {
  assert.equal(staleCutoff(now, "1m"), day(2026, 11, 2));
  assert.equal(staleCutoff(now, "1w"), day(2026, 11, 25));
  assert.equal(staleCutoff(now, "3d"), day(2026, 11, 29));
  assert.equal(staleCutoff(now, "3m"), staleCutoff(now));
  assert.deepEqual(ageSince(day(2026, 8, 1), now), { unit: "month", n: 4 });
  assert.deepEqual(ageSince(day(2026, 11, 15), now), { unit: "week", n: 2 });
  assert.deepEqual(ageSince(day(2026, 11, 29), now), { unit: "day", n: 3 });
  const rules = { merged: true, stale: true, period: "1w" as const, gone: false, worktrees: true };
  const s: CleanupScan = { ...scan, branches: [br("feat/a", day(2026, 11, 20), false), br("feat/b", day(2026, 11, 30), false), br("feat/m", day(2026, 11, 30), true)] };
  const rows = classify(s, ctx, rules).local;
  assert.deepEqual(view(rows), ["feat/a", "feat/m"]);
  // shorter than 3 months: unmerged ones are listed but not ticked
  assert.deepEqual([...defaultSelection(rows, "origin", undefined, { period: "1w", gone: false })], ["refs/heads/feat/m"]);
  assert.deepEqual([...defaultSelection(rows, "origin", undefined, { period: "3m", gone: false })].sort(), ["refs/heads/feat/a", "refs/heads/feat/m"]);
  assert.deepEqual([...defaultSelection(rows, "origin", new Map([["refs/heads/feat/a", true]]), { period: "1w", gone: false })].sort(), ["refs/heads/feat/a", "refs/heads/feat/m"]);
});

test("remoteCopy: only the same-named, same-commit upstream on the user's own remote", () => {
  const local = (name: string, upstream: string | null, sha = "a".repeat(40)): CleanupBranch => ({ ...br(name, old, "content"), upstream, sha });
  const remote = (name: string, r: string, sha = "a".repeat(40)) => ({ ...br(name, old, "content", r), sha });
  const s: CleanupScan = {
    ...scan,
    branches: [
      br("master", recent, true),
      local("feat/a", "refs/remotes/origin/feat/a"),
      local("feat/moved", "refs/remotes/origin/feat/moved"),
      local("feat/renamed", "refs/remotes/origin/other"),
      local("feat/fork", "refs/remotes/team/fork/feat/fork"),
      local("feat/none", null),
      local("data_deletion", "refs/remotes/origin/testing"),
      local("feat/base", "refs/remotes/origin/master"),
      remote("origin/feat/a", "origin"),
      remote("origin/feat/moved", "origin", "b".repeat(40)),
      remote("origin/other", "origin"),
      remote("team/fork/feat/fork", "team/fork"),
      remote("origin/testing", "origin"),
      br("origin/master", recent, true, "origin"),
    ],
  };
  const rules = { worktrees: true };
  const copyOf = (name: string) => remoteCopy(s.branches.find((b) => b.kind === "local" && b.name === name)!, s, ctx, rules)?.full ?? null;
  assert.equal(copyOf("feat/a"), "refs/remotes/origin/feat/a");
  assert.equal(copyOf("feat/moved"), null, "remote moved on");
  assert.equal(copyOf("feat/renamed"), null, "different name");
  assert.equal(copyOf("feat/fork"), null, "not the user's own remote");
  assert.equal(copyOf("feat/none"), null, "no upstream");
  assert.equal(copyOf("data_deletion"), null, "an environment branch is never a copy");
  assert.equal(copyOf("feat/base"), null, "the base branch is never a copy");
  // A remote branch is never given a copy.
  assert.equal(remoteCopy(s.branches.find((b) => b.name === "origin/feat/a")!, s, ctx, rules), null);
});

test("gone rule: local branches whose upstream was deleted, ticked even when unmerged and recent", () => {
  const gone = (name: string, merged: boolean): CleanupBranch => ({ ...br(name, recent, merged), upstream: `refs/remotes/origin/${name}`, gone: true });
  const s: CleanupScan = {
    ...scan,
    branches: [br("master", recent, true), gone("feat/pr-merged", false), gone("feat/done", true), gone("current", false), br("feat/new", recent, false)],
  };
  const rules = { merged: false, stale: false, gone: true, period: "1w" as const, worktrees: true };
  const rows = classify(s, ctx, rules).local;
  assert.deepEqual(view(rows), ["feat/done", "feat/pr-merged", "current:head"]);
  assert.deepEqual(rows.map((r) => r.gone), [true, true, true]);
  assert.equal(rows[0].remoteCopy, null, "a gone upstream has no remote copy to delete");
  assert.deepEqual([...defaultSelection(rows, "origin", undefined, rules)].sort(), ["refs/heads/feat/done", "refs/heads/feat/pr-merged"]);
  assert.deepEqual(classify(s, ctx, { ...rules, gone: false }).local, [], "off: neither merged nor stale");
  // Off, but listed as stale under a short period: an unmerged one must be ticked by hand like any other.
  const staleRules = { ...rules, gone: false, stale: true };
  const staleRows = classify({ ...s, branches: [{ ...gone("feat/wip", false), time: day(2026, 11, 20) }] }, ctx, staleRules).local;
  assert.deepEqual(view(staleRows), ["feat/wip"]);
  assert.deepEqual([...defaultSelection(staleRows, "origin", undefined, staleRules)], []);
  assert.deepEqual([...defaultSelection(staleRows, "origin", undefined, { ...staleRules, gone: true })], ["refs/heads/feat/wip"]);
  // Also listed by the gone rule: not "content only", so no base guard applies.
  const content = classify({ ...s, branches: [{ ...gone("feat/squashed", false), merged: "content" }] }, ctx, { ...rules, merged: true }).local[0];
  assert.equal(contentOnly(content, { ...rules, merged: true }), false);
  assert.equal(contentOnly(content, { ...rules, merged: true, gone: false }), true);
});
