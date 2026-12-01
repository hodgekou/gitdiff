// Run: node --experimental-strip-types --test src/lib/starSelf.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { runStarSelfAction } from "./starSelf.ts";

function harness(tryStar: () => Promise<boolean>, initial = { starred: false, starring: false }) {
  let starred = initial.starred;
  let starring = initial.starring;
  const starringHistory: boolean[] = [];
  let tryCount = 0;
  let browserOpens = 0;
  let notifications = 0;
  const deps = {
    isStarred: () => starred,
    isStarring: () => starring,
    setStarring: (v: boolean) => {
      starring = v;
      starringHistory.push(v);
    },
    markStarred: () => {
      starred = true;
    },
    tryStar: () => {
      tryCount++;
      return tryStar();
    },
    openBrowser: () => {
      browserOpens++;
    },
    notifyStarred: () => {
      notifications++;
    },
  };
  return {
    deps,
    state: () => ({ starred, starring, starringHistory, tryCount, browserOpens, notifications }),
  };
}

test("already starred opens browser directly without invoking gh", async () => {
  const h = harness(async () => true, { starred: true, starring: false });
  const res = await runStarSelfAction(h.deps);
  assert.equal(res, "opened-browser");
  assert.deepEqual(h.state(), {
    starred: true,
    starring: false,
    starringHistory: [],
    tryCount: 0,
    browserOpens: 1,
    notifications: 0,
  });
});

test("gh one-click star success marks starred, notifies, and does not open browser", async () => {
  const h = harness(async () => true);
  const res = await runStarSelfAction(h.deps);
  assert.equal(res, "starred");
  assert.deepEqual(h.state(), {
    starred: true,
    starring: false,
    starringHistory: [true, false],
    tryCount: 1,
    browserOpens: 0,
    notifications: 1,
  });
});

test("gh unavailable (false) silently falls back to browser and resets state", async () => {
  const h = harness(async () => false);
  const res = await runStarSelfAction(h.deps);
  assert.equal(res, "fallback-browser");
  assert.deepEqual(h.state(), {
    starred: false,
    starring: false,
    starringHistory: [true, false],
    tryCount: 1,
    browserOpens: 1,
    notifications: 0,
  });
});

test("gh invocation rejection silently falls back to browser without throwing", async () => {
  const h = harness(async () => {
    throw new Error("ipc unavailable");
  });
  const res = await runStarSelfAction(h.deps);
  assert.equal(res, "fallback-browser");
  assert.deepEqual(h.state(), {
    starred: false,
    starring: false,
    starringHistory: [true, false],
    tryCount: 1,
    browserOpens: 1,
    notifications: 0,
  });
});

test("duplicate trigger while starring is ignored", async () => {
  let resolveStar!: (v: boolean) => void;
  const h = harness(
    () =>
      new Promise<boolean>((resolve) => {
        resolveStar = resolve;
      }),
  );
  const first = runStarSelfAction(h.deps);
  const second = await runStarSelfAction(h.deps);
  assert.equal(second, "busy");
  resolveStar(true);
  assert.equal(await first, "starred");
  assert.equal(h.state().tryCount, 1);
  assert.equal(h.state().notifications, 1);
});
