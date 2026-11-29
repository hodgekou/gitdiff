// Run: node --experimental-strip-types --test src/lib/limit.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { createLimiter } from "./limit.ts";

const tick = () => new Promise<void>((r) => setTimeout(r, 1));

test("never runs more than `max` tasks at once, all complete in FIFO start order", async () => {
  const lim = createLimiter(3);
  let now = 0;
  let peak = 0;
  const started: number[] = [];
  const results = await Promise.all(
    Array.from({ length: 10 }, (_, i) =>
      lim.run(async () => {
        started.push(i);
        now++;
        peak = Math.max(peak, now);
        await tick();
        await tick();
        now--;
        return i * 2;
      }),
    ),
  );
  assert.equal(peak, 3);
  assert.deepEqual(started, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.deepEqual(results, [0, 2, 4, 6, 8, 10, 12, 14, 16, 18]);
  assert.equal(lim.running, 0);
  assert.equal(lim.queued, 0);
});

test("a failing task (rejected or throwing synchronously) releases its slot", async () => {
  const lim = createLimiter(1);
  await assert.rejects(lim.run(() => Promise.reject(new Error("boom"))), /boom/);
  await assert.rejects(
    lim.run(() => {
      throw new Error("sync");
    }),
    /sync/,
  );
  assert.equal(await lim.run(async () => 42), 42);
  assert.equal(lim.running, 0);
});

test("queued / running counters", async () => {
  const lim = createLimiter(2);
  const gates: (() => void)[] = [];
  const all = Array.from({ length: 5 }, () => lim.run(() => new Promise<void>((r) => gates.push(r))));
  assert.equal(lim.running, 2);
  assert.equal(lim.queued, 3);
  while (gates.length || lim.running) {
    gates.shift()?.();
    await tick();
  }
  await Promise.all(all);
  assert.equal(lim.queued, 0);
});

test("max below 1 still makes progress", async () => {
  const lim = createLimiter(0);
  assert.equal(await lim.run(async () => "ok"), "ok");
});
