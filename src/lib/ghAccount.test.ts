// Run: node --experimental-strip-types --test src/lib/ghAccount.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import type { GhAccount } from "../api/gh.ts";
import type { PrContext } from "../api/pr.ts";
import { candidateOrder, isGhLogin, pickTarget, prBranchName, prTargets, prWorktreeName, remoteFor, repoKey } from "./ghAccount.ts";

const acc = (login: string, extra: Partial<GhAccount> = {}): GhAccount => ({
  host: "github.com",
  login,
  active: false,
  state: "success",
  tokenSource: "keyring",
  gitProtocol: "https",
  scopes: [],
  error: null,
  errorKind: null,
  ...extra,
});

// origin = your fork, upstream = the organization's repository (the usual fork layout)
const forkCtx: PrContext = {
  remotes: [
    { name: "origin", owner: "hodge1997", repo: "pltf-messages.as-in.com", sshLogin: null },
    { name: "upstream", owner: "AfterShip", repo: "pltf-messages.as-in.com", sshLogin: null },
  ],
  anchor: "origin",
  legacy: "upstream",
};
const forkMeta = {
  owner: "hodge1997",
  repo: "pltf-messages.as-in.com",
  fork: true,
  parent: { owner: "AfterShip", repo: "pltf-messages.as-in.com" },
};

test("a fork lists its parent (matched to upstream) and itself; parent by default", () => {
  const t = prTargets(forkCtx, forkMeta);
  assert.deepEqual(t, [
    { owner: "AfterShip", repo: "pltf-messages.as-in.com", remote: "upstream", role: "parent" },
    { owner: "hodge1997", repo: "pltf-messages.as-in.com", remote: "origin", role: "fork" },
  ]);
  assert.equal(pickTarget(t, undefined)?.role, "parent");
  assert.equal(pickTarget(t, "fork")?.role, "fork");
});

test("a fork without a parent remote, a plain repository, and no lookup", () => {
  const onlyFork: PrContext = { remotes: [forkCtx.remotes[0]], anchor: "origin", legacy: "origin" };
  assert.equal(prTargets(onlyFork, forkMeta)[0].remote, null);

  const plain: PrContext = { remotes: [{ name: "origin", owner: "hodgekou", repo: "gitdiff", sshLogin: null }], anchor: "origin", legacy: "origin" };
  const t = prTargets(plain, { owner: "hodgekou", repo: "gitdiff", fork: false, parent: null });
  assert.deepEqual(t, [{ owner: "hodgekou", repo: "gitdiff", remote: "origin", role: "only" }]);
  assert.equal(pickTarget(t, "fork")?.role, "only");

  // no gh / lookup failed: the remote earlier versions used (upstream), alone
  assert.deepEqual(prTargets(forkCtx, null), [
    { owner: "AfterShip", repo: "pltf-messages.as-in.com", remote: "upstream", role: "only" },
  ]);
  assert.deepEqual(prTargets({ remotes: [], anchor: null, legacy: null }, null), []);
});

test("parent remote: gh's choice, then upstream, then any; names compare case-insensitively", () => {
  const ctx: PrContext = {
    remotes: [
      { name: "company", owner: "aftership", repo: "X", sshLogin: null },
      { name: "upstream", owner: "AfterShip", repo: "x", sshLogin: null },
    ],
    anchor: null,
    legacy: null,
  };
  assert.equal(remoteFor(ctx, { owner: "AfterShip", repo: "x" }), "upstream");
  assert.equal(remoteFor({ ...ctx, legacy: "company" }, { owner: "AfterShip", repo: "x" }), "company");
  assert.equal(remoteFor(ctx, { owner: "other", repo: "x" }), null);
});

test("auto order: remembered, SSH alias logins, owners, gh active, rest; only usable accounts", () => {
  const accounts = [acc("hodgekou", { active: true }), acc("hodge1997"), acc("broken", { state: "error" }), acc("third")];
  const target = prTargets(forkCtx, forkMeta)[0];
  // no hints: the fork's owner (your account) before gh's active account
  assert.deepEqual(candidateOrder({ accounts, remembered: null, ctx: forkCtx, target }), ["hodge1997", "hodgekou", "third"]);
  // remembered first; an unusable remembered account is skipped
  assert.deepEqual(candidateOrder({ accounts, remembered: "third", ctx: forkCtx, target }).slice(0, 2), ["third", "hodge1997"]);
  assert.equal(candidateOrder({ accounts, remembered: "broken", ctx: forkCtx, target })[0], "hodge1997");
  // the target remote's SSH alias wins over owners
  const ssh: PrContext = { ...forkCtx, remotes: [forkCtx.remotes[0], { ...forkCtx.remotes[1], sshLogin: "THIRD" }] };
  assert.deepEqual(candidateOrder({ accounts, remembered: null, ctx: ssh, target }), ["third", "hodge1997", "hodgekou"]);
  // accounts on other hosts never count
  assert.deepEqual(candidateOrder({ accounts: [acc("x", { host: "ghe.example.com" })], remembered: "x", ctx: forkCtx, target }), []);
});

test("keys, logins and checkout names", () => {
  assert.equal(repoKey({ owner: "AfterShip", repo: "X.Y" }), "github.com/aftership/x.y");
  assert.ok(isGhLogin("hodge1997") && isGhLogin("jane_acme") && isGhLogin("a-b"));
  assert.ok(!isGhLogin("-a") && !isGhLogin("") && !isGhLogin("a b") && !isGhLogin(3));
  const [parent, fork] = prTargets(forkCtx, forkMeta);
  assert.equal(prBranchName(parent, 42), "pr/42");
  assert.equal(prBranchName(fork, 42), "pr/hodge1997-42");
  assert.equal(prBranchName(null, 7), "pr/7");
  assert.equal(prWorktreeName(fork, 42), "pr-hodge1997-42");
});
