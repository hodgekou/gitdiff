// Run: node --experimental-strip-types --test src/lib/worktree.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  baseName, branchOwner, cleanHiddenColumns, defaultWorktreePath, dirName, familyHues, familyKey, familyName, insertNearFamily,
  isDirtyRemoveError, isLinked, isLockedError, samePath, tabRuns, toggleHiddenColumn, worktreeDirName, worktreesByHead,
  GRAPH_COLUMNS,
} from "./worktree.ts";

const main = { root: "/code/app", gitDir: "/code/app/.git", commonDir: "/code/app/.git", mainRoot: "/code/app" };
const linked = { root: "/code/app.worktrees/feat-login", gitDir: "/code/app/.git/worktrees/feat-login", commonDir: "/code/app/.git", mainRoot: "/code/app" };
const other = { root: "/code/lib", gitDir: "/code/lib/.git", commonDir: "/code/lib/.git", mainRoot: "/code/lib" };

test("paths: base name, parent and comparison ignore trailing separators", () => {
  assert.equal(baseName("/code/app/"), "app");
  assert.equal(baseName("C:\\code\\app"), "app");
  assert.equal(dirName("/code/app/.git"), "/code/app");
  assert.equal(dirName("C:\\code\\app"), "C:\\code");
  assert.equal(dirName("/app"), "/");
  assert.equal(dirName("C:\\app"), "C:\\");
  assert.equal(dirName("app"), "");
  assert.ok(samePath("/code/app/", "/code/app"));
  assert.ok(!samePath("/code/app", "/code/app2"));
});

test("family: a linked worktree shares its main repo's key and name", () => {
  assert.equal(familyKey(main), familyKey(linked));
  assert.notEqual(familyKey(main), familyKey(other));
  assert.equal(familyName(linked), "app");
  assert.equal(familyName(main), "app");
  assert.ok(isLinked(linked));
  assert.ok(!isLinked(main));
});

test("family: works without the newer backend fields", () => {
  const old = { root: "/code/app", gitDir: "/code/app/.git" };
  assert.equal(familyKey(old), "/code/app/.git");
  assert.equal(familyName(old), "app");
  assert.ok(!isLinked(old));
  // no mainRoot: derived from "<main>/.git"; a bare repo is named by its own folder
  assert.equal(familyName({ root: "/w/x", gitDir: "/code/app/.git/worktrees/x", commonDir: "/code/app/.git" }), "app");
  assert.equal(familyName({ root: "/w/x", gitDir: "/srv/app.git/worktrees/x", commonDir: "/srv/app.git" }), "app.git");
});

test("paths: a Windows path is the same folder with either separator or case", () => {
  assert.ok(samePath("C:/code/app/.git", "C:\\code\\app\\.git"));
  assert.ok(samePath("c:\\Code\\App", "C:/code/app/"));
  assert.ok(!samePath("C:/code/app", "C:/code/lib"));
  // elsewhere a path is case sensitive and a backslash is an ordinary character
  assert.ok(!samePath("/code/App", "/code/app"));
  assert.ok(isLinked({ root: "C:\\w\\x", gitDir: "C:/code/app/.git/worktrees/x", commonDir: "C:\\code\\app\\.git" }));
  assert.ok(!isLinked({ root: "C:\\code\\app", gitDir: "C:/code/app/.git", commonDir: "C:\\code\\app\\.git" }));
});

test("tab runs: consecutive tabs of one family; a split family shows as two runs", () => {
  const key = (r: string) => (r.startsWith("/a") ? "A" : "B");
  assert.deepEqual(tabRuns(["/a1", "/a2", "/b1", "/a3"], key), [
    { key: "A", roots: ["/a1", "/a2"] },
    { key: "B", roots: ["/b1"] },
    { key: "A", roots: ["/a3"] },
  ]);
  assert.deepEqual(tabRuns([], key), []);
});

test("family colours: stable per repository, distinct while slots last", () => {
  const one = familyHues(["/a/.git", "/b/.git", "/a/.git"]);
  assert.deepEqual(Object.keys(one), ["/a/.git", "/b/.git"]);
  assert.notEqual(one["/a/.git"], one["/b/.git"]);
  // alone, a repository always lands on the same slot
  assert.equal(familyHues(["/a/.git"])["/a/.git"], familyHues(["/a/.git"])["/a/.git"]);
  const many = familyHues(["k1", "k2", "k3", "k4", "k5", "k6"], 6);
  assert.equal(new Set(Object.values(many)).size, 6);
  // more repositories than slots: still a valid slot each
  for (const v of Object.values(familyHues(["k1", "k2", "k3", "k4"], 2))) assert.ok(v === 0 || v === 1);
  assert.deepEqual(familyHues([]), {});
});

test("new tab position: after the active tab of the same family, else after the family's last tab, else last", () => {
  const key = (r: string) => (r.startsWith("/a") ? "A" : "B");
  assert.deepEqual(insertNearFamily(["/a1", "/a2", "/b1"], "/a3", "/a1", key), ["/a1", "/a3", "/a2", "/b1"]);
  assert.deepEqual(insertNearFamily(["/a1", "/a2", "/b1"], "/a3", "/b1", key), ["/a1", "/a2", "/a3", "/b1"]);
  assert.deepEqual(insertNearFamily(["/b1"], "/a1", "/b1", key), ["/b1", "/a1"]);
  assert.deepEqual(insertNearFamily(["/a1"], "/a1", "/a1", key), ["/a1"]);
  assert.deepEqual(insertNearFamily([], "/a1", null, key), ["/a1"]);
});

test("default worktree path: a sibling folder named after the branch", () => {
  assert.equal(defaultWorktreePath("/code/app", "feat/login"), "/code/app.worktrees/feat-login");
  assert.equal(defaultWorktreePath("/code/app/", "fix bug"), "/code/app.worktrees/fix-bug");
  assert.equal(defaultWorktreePath("C:\\code\\app", "feat/x"), "C:\\code\\app.worktrees\\feat-x");
  assert.equal(worktreeDirName("a:b*c?"), "a-b-c");
  assert.equal(worktreeDirName("../.."), "worktree");
  assert.equal(worktreeDirName("  "), "worktree");
});

const wt = (path: string, head: string | null, branch: string | null, p: Partial<{ prunable: boolean; isCurrent: boolean }> = {}) => ({
  path, head, branch, prunable: false, isCurrent: false, ...p,
});

test("worktrees by head: grouped per commit, missing ones last, headless ones skipped", () => {
  const list = [wt("/gone", "aaa", "x", { prunable: true }), wt("/live", "aaa", "y"), wt("/b", "bbb", null), wt("/unborn", null, "z")];
  const by = worktreesByHead(list);
  assert.deepEqual(by.get("aaa")!.map((w) => w.path), ["/live", "/gone"]);
  assert.deepEqual(by.get("bbb")!.map((w) => w.path), ["/b"]);
  assert.equal(by.size, 2);
});

test("branch owner: another existing worktree holding the branch", () => {
  const list = [wt("/main", "aaa", "main", { isCurrent: true }), wt("/login", "bbb", "feat/login"), wt("/gone", "ccc", "old", { prunable: true })];
  assert.equal(branchOwner(list, "feat/login")?.path, "/login");
  assert.equal(branchOwner(list, "main"), null); // the current worktree itself is not "another"
  assert.equal(branchOwner(list, "old"), null); // a missing directory does not hold the branch
  assert.equal(branchOwner(list, "nope"), null);
});

test("git refusals are recognised", () => {
  assert.ok(isDirtyRemoveError("fatal: '/x' contains modified or untracked files, use --force to delete it"));
  assert.ok(!isDirtyRemoveError("fatal: '/x' is not a working tree"));
  assert.ok(isLockedError("fatal: cannot remove a locked working tree, lock reason: agent\nuse 'remove -f -f' to override"));
  assert.ok(!isLockedError("fatal: validation failed, cannot remove working tree"));
});

test("hidden columns: unknown keys dropped, never every column", () => {
  assert.deepEqual(cleanHiddenColumns(["sha", "nope", 3, "worktree"]), ["worktree", "sha"]);
  assert.deepEqual(cleanHiddenColumns("sha"), []);
  assert.deepEqual(cleanHiddenColumns([...GRAPH_COLUMNS]), []);
  assert.deepEqual(toggleHiddenColumn([], "author"), ["author"]);
  assert.deepEqual(toggleHiddenColumn(["author"], "author"), []);
  const allButOne = GRAPH_COLUMNS.filter((k) => k !== "message");
  // the last visible column stays
  assert.deepEqual(toggleHiddenColumn(allButOne, "message"), allButOne);
});
