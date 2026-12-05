import test from "node:test";
import assert from "node:assert/strict";
import type { CleanupBranch, CleanupScan, MergeKind, WorktreeCheck } from "../api/git";
import {
  ageSince,
  classify,
  contentOnly,
  DEFAULT_SKIPS,
  defaultSelection,
  groupByRemote,
  isProtected,
  monthsSince,
  ownRemote,
  remoteCopy,
  detachedRisk,
  followsBranch,
  removableCheck,
  shortName,
  staleCutoff,
  worktreeContext,
  worktreeKey,
  worktreeRows,
  type CleanupContext,
} from "./branchCleanup.ts";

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
  baseRef: { full: "refs/remotes/origin/master", name: "master", remote: "origin", sha: "a".repeat(40) },
  baseCandidates: [],
  autoBase: "refs/remotes/origin/master",
  remoteDefaults: {},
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
const ctx: CleanupContext = {
  headBranch: "current",
  headUpstream: scan.headUpstream,
  worktrees: [{ branch: "in-worktree", path: "/w/in", head: "a".repeat(40), removable: false }],
  skips: new Set(DEFAULT_SKIPS),
  now,
};

const view = (rows: { branch: CleanupBranch; skip: string | null }[]) => rows.map((r) => `${r.branch.name}${r.skip ? `:${r.skip}` : ""}`);

test("both rules: merged or stale, protected ones kept and listed last", () => {
  const r = classify(scan, ctx, { merged: true, period: "3m" as const, stale: true, gone: false, worktrees: true });
  assert.deepEqual(view(r.local), ["feat/old", "feat/done", "current:head", "develop:user", "in-worktree:worktree", "master:base"]);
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

  // A copy offered only because the changes are in a local base can't be verified on the remote.
  const full = { merged: true, stale: false, gone: false, period: "3m" as const, worktrees: true };
  const rowCopy = (sc: CleanupScan, r = full) => classify(sc, ctx, r).local.find((x) => x.branch.name === "feat/a")?.remoteCopy?.full ?? null;
  assert.equal(rowCopy(s), "refs/remotes/origin/feat/a");
  const localBase: CleanupScan = { ...s, baseRef: { full: "refs/heads/master", name: "master", remote: null, sha: "a".repeat(40) } };
  assert.equal(rowCopy(localBase), null);
  assert.equal(rowCopy(localBase, { ...full, stale: true }), "refs/remotes/origin/feat/a", "old as well: not content-only");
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

test("skips: the user's (by name, local and remote alike) can be undone; master / main / a remote's default branch can't", () => {
  const s: CleanupScan = {
    ...scan,
    base: "main",
    remoteDefaults: { origin: "trunk" },
    branches: [br("develop", old, true), br("origin/develop", old, true, "origin"), br("master", old, true), br("origin/trunk", old, true, "origin"), br("trunk", old, true), br("feat/x", old, true)],
  };
  const rules = { merged: true, period: "3m" as const, stale: true, gone: false, worktrees: true };
  const skipped = classify(s, { ...ctx, skips: new Set(["develop", "feat/x"]) }, rules);
  assert.deepEqual(view(skipped.local), ["trunk", "develop:user", "feat/x:user", "master:protected"]);
  assert.deepEqual(view(skipped.remote), ["origin/develop:user", "origin/trunk:protected"]);
  const none = classify(s, { ...ctx, skips: new Set() }, rules);
  assert.deepEqual(view(none.local), ["develop", "feat/x", "trunk", "master:protected"]);
  assert.deepEqual(view(none.remote), ["origin/develop", "origin/trunk:protected"]);
  assert.equal(isProtected(br("origin/trunk", 1, true, "origin"), { origin: "trunk" }), true);
  assert.equal(isProtected(br("team/fork/trunk", 1, true, "team/fork"), { origin: "trunk" }), false);
});

const check = (path: string, over: Partial<WorktreeCheck> = {}): WorktreeCheck => ({
  path,
  head: "a".repeat(40),
  branch: null,
  bare: false,
  locked: false,
  lockReason: null,
  prunable: false,
  isMain: false,
  isCurrent: false,
  time: old,
  merged: false,
  state: "clean",
  changes: 0,
  op: null,
  ...over,
});

test("removable worktrees: clean linked ones, and missing ones (only their record goes)", () => {
  assert.equal(removableCheck(check("/w/a")), true);
  assert.equal(removableCheck(check("/w/a", { prunable: true, state: "unchecked" })), true);
  for (const over of [{ isMain: true }, { isCurrent: true }, { bare: true }, { locked: true }, { prunable: true, locked: true }, { state: "dirty" as const }, { state: "op" as const }, { state: "submodule" as const }, { state: "unknown" as const }]) {
    assert.equal(removableCheck(check("/w/a", over)), false, JSON.stringify(over));
  }
});

test("worktree rows: linked to their branch, detached by the rules, missing always; blocked ones kept with why", () => {
  const s: CleanupScan = { ...scan, branches: [br("wt/ok", old, true), br("wt/dirty", old, true), br("wt/recent", recent, false)] };
  const checks = [
    check("/w/main", { branch: "master", isMain: true, state: "unchecked" }),
    check("/w/ok", { branch: "wt/ok" }),
    check("/w/dirty", { branch: "wt/dirty", state: "dirty", changes: 3 }),
    check("/w/recent", { branch: "wt/recent", time: recent }),
    check("/w/detached-merged", { merged: true, time: recent }),
    check("/w/detached-old", { merged: false }),
    check("/w/detached-new", { merged: false, time: recent }),
    check("/w/detached-op", { merged: true, state: "op", op: "bisect" }),
    check("/w/gone", { branch: "wt/elsewhere", prunable: true, state: "unchecked", time: 0 }),
  ];
  const c: CleanupContext = { ...ctx, worktrees: worktreeContext(checks) };
  const rules = { merged: true, period: "3m" as const, stale: true, gone: false, worktrees: true };
  const local = classify(s, c, rules).local;
  assert.deepEqual(view(local), ["wt/ok", "wt/dirty:worktree"]);
  assert.equal(local[1].blocker?.path, "/w/dirty");
  const wt = worktreeRows(checks, local, rules, now);
  const show = (w: (typeof wt)[number]) => `${w.check.path}:${w.kind}${w.link ? `>${w.link}` : ""}${w.skip ? `:${w.skip}` : ""}${w.byDefault ? "*" : ""}`;
  assert.deepEqual(wt.map(show), [
    "/w/gone:missing",
    "/w/detached-old:detached",
    "/w/ok:branch>refs/heads/wt/ok",
    "/w/detached-merged:detached*",
    "/w/detached-op:detached:op",
    "/w/dirty:branch:dirty",
  ]);
  // merged rule only: the old detached HEAD that isn't in the base drops out
  assert.ok(!worktreeRows(checks, local, { ...rules, stale: false }, now).some((w) => w.check.path === "/w/detached-old"));
  // worktrees off: branch worktrees aren't offered (their branches are kept), detached and missing ones still are
  const off = classify(s, c, { ...rules, worktrees: false }).local;
  assert.deepEqual(view(off), ["wt/dirty:worktree", "wt/ok:worktree"]);
  assert.ok(off.every((r) => r.blocker === null));
  assert.deepEqual(
    worktreeRows(checks.filter((x) => !x.branch || x.prunable), off, { ...rules, worktrees: false }, now).map(show),
    ["/w/detached-old:detached", "/w/detached-merged:detached*", "/w/detached-op:detached:op"],
  );
});

test("a missing worktree never follows its branch; a choice is tied to what was checked", () => {
  const s: CleanupScan = { ...scan, branches: [br("wt/ok", old, true), br("wt/away", old, true)] };
  const checks = [check("/w/ok", { branch: "wt/ok" }), check("/w/away", { branch: "wt/away", prunable: true, state: "unchecked" })];
  const c: CleanupContext = { ...ctx, worktrees: worktreeContext(checks) };
  const rules = { merged: true, period: "3m" as const, stale: false, gone: false, worktrees: true };
  const rows = worktreeRows(checks, classify(s, c, rules).local, rules, now);
  const by = (p: string) => rows.find((w) => w.check.path === p)!;
  assert.equal(by("/w/away").link, "refs/heads/wt/away");
  assert.equal(followsBranch(by("/w/ok")), true);
  assert.equal(followsBranch(by("/w/away")), false);
  assert.equal(by("/w/away").byDefault, false);
  // the same path at another commit, on another branch, or gone is another worktree
  const k = worktreeKey(checks[0]);
  assert.equal(worktreeKey({ ...checks[0] }), k);
  for (const over of [{ head: "b".repeat(40) }, { branch: "other" }, { prunable: true }]) assert.notEqual(worktreeKey({ ...checks[0], ...over }), k);
});

test("a detached commit no branch or base holds is at risk, its folder missing or not", () => {
  const rules = { merged: true, period: "3m" as const, stale: true, gone: false, worktrees: true };
  const checks = [
    check("/w/det", { merged: false }),
    check("/w/det-merged", { merged: true }),
    check("/w/away", { merged: false, prunable: true, state: "unchecked" }),
    check("/w/away-merged", { merged: true, prunable: true, state: "unchecked" }),
  ];
  const rows = worktreeRows(checks, [], rules, now);
  const risk = Object.fromEntries(rows.map((w) => [w.check.path, detachedRisk(w)]));
  assert.deepEqual(risk, { "/w/det": true, "/w/det-merged": false, "/w/away": true, "/w/away-merged": false });
});
