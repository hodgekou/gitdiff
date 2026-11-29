// Run: node --experimental-strip-types --test src/lib/textHash.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { fingerprintLines } from "./textHash.ts";

test("depends only on the joined text", () => {
  const a = fingerprintLines(["ab", "c"])!;
  const b = fingerprintLines(["ab", "c"])!;
  assert.equal(a.key, b.key);
  assert.equal(a.chars, "ab\nc".length);
  // same characters, different line breaks → different text → different key
  assert.notEqual(fingerprintLines(["a", "bc"])!.key, a.key);
  assert.notEqual(fingerprintLines(["abc"])!.key, a.key);
  assert.notEqual(fingerprintLines(["ab", "c", ""])!.key, a.key);
});

test("empty inputs", () => {
  assert.equal(fingerprintLines([])!.chars, 0);
  assert.equal(fingerprintLines([""])!.chars, 0);
  assert.equal(fingerprintLines(["", ""])!.chars, 1);
  assert.notEqual(fingerprintLines([""])!.key, fingerprintLines(["", ""])!.key);
});

test("stops past maxChars", () => {
  assert.equal(fingerprintLines(["12345", "678"], 8), null);
  assert.equal(fingerprintLines(["12345", "678"], 9)?.chars, 9);
});

test("no collisions over many similar texts", () => {
  const seen = new Set<string>();
  for (let i = 0; i < 20000; i++) {
    const k = fingerprintLines([`line ${i}`, `const x = ${i % 97};`, String(i * 7)])!.key;
    assert.ok(!seen.has(k), `collision at ${i}`);
    seen.add(k);
  }
  // single-character edits change the key
  const base = Array.from({ length: 200 }, (_, i) => `row ${i} ${"x".repeat(i % 13)}`);
  const k0 = fingerprintLines(base)!.key;
  for (let i = 0; i < base.length; i += 17) {
    const copy = base.slice();
    copy[i] = copy[i] + "!";
    assert.notEqual(fingerprintLines(copy)!.key, k0);
  }
});
