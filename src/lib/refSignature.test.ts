// Run: node --experimental-strip-types --test src/lib/refSignature.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import type { RefInfo, RepoState } from "../api/git.ts";
import { refSignature, statusKey } from "./refSignature.ts";

const ref = (full: string, sha: string, extra: Partial<RefInfo> = {}): RefInfo => ({
  kind: full.startsWith("refs/tags/") ? "tag" : full.startsWith("refs/remotes/") ? "remote" : "local",
  name: full.replace(/^refs\/(heads|remotes|tags)\//, ""),
  full,
  sha,
  remote: null,
  upstream: null,
  ahead: 0,
  behind: 0,
  gone: false,
  isHead: false,
  ...extra,
});

const state = (p: Partial<RepoState> = {}): RepoState => ({
  head: { branch: "main", sha: "a1", detached: false },
  refs: [ref("refs/heads/main", "a1"), ref("refs/remotes/origin/main", "b2"), ref("refs/tags/v1", "c3")],
  stashes: [],
  remotes: ["origin"],
  operation: null,
  submodules: [],
  userName: "u",
  userEmail: "u@example.com",
  ...p,
});

test("same refs in another order -> same signature", () => {
  const a = state();
  const b = state({ refs: [...a.refs].reverse() });
  assert.equal(refSignature(a), refSignature(b));
});

test("fields the log does not depend on are ignored", () => {
  const a = state();
  const b = state({
    refs: a.refs.map((r) => ({ ...r, ahead: 3, behind: 1, upstream: "origin/main", isHead: true })),
    remotes: ["origin", "fork"],
    userName: "other",
    operation: "merge",
    submodules: ["x"],
  });
  assert.equal(refSignature(a), refSignature(b));
});

test("a moved, added or removed ref changes the signature", () => {
  const a = state();
  assert.notEqual(refSignature(a), refSignature(state({ refs: [ref("refs/heads/main", "zz"), ...a.refs.slice(1)] })));
  assert.notEqual(refSignature(a), refSignature(state({ refs: [...a.refs, ref("refs/heads/feat", "a1")] })));
  assert.notEqual(refSignature(a), refSignature(state({ refs: a.refs.slice(1) })));
  // renamed: same sha, other name
  assert.notEqual(refSignature(a), refSignature(state({ refs: [ref("refs/heads/trunk", "a1"), ...a.refs.slice(1)] })));
});

test("HEAD, stashes and hidden refs are part of it", () => {
  const a = state();
  assert.notEqual(refSignature(a), refSignature(state({ head: { branch: null, sha: "b2", detached: true } })));
  assert.notEqual(refSignature(a), refSignature(state({ head: { branch: "other", sha: "a1", detached: false } })));
  assert.notEqual(
    refSignature(a),
    refSignature(state({ stashes: [{ index: 0, sha: "s1", parents: ["a1"], time: 1, message: "wip" }] })),
  );
  assert.notEqual(refSignature(a), refSignature(a, ["refs/tags/v1"]));
  assert.equal(refSignature(a, ["refs/tags/v1", "refs/heads/x"]), refSignature(a, ["refs/heads/x", "refs/tags/v1"]));
});

test("no state yet", () => {
  assert.equal(refSignature(null), "none");
  assert.notEqual(refSignature(state({ refs: [], head: { branch: "main", sha: null, detached: false } })), "none");
});

test("statusKey follows HEAD's commit and the in-progress operation only", () => {
  const a = state();
  assert.equal(statusKey(a), statusKey(state({ refs: [], head: { branch: "other", sha: "a1", detached: false } })));
  assert.notEqual(statusKey(a), statusKey(state({ head: { branch: "main", sha: "b2", detached: false } })));
  assert.notEqual(statusKey(a), statusKey(state({ operation: "rebase" })));
  assert.equal(statusKey(null), "none");
});
