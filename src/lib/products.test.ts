// Run: node --experimental-strip-types --test src/lib/products.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { PRODUCTS, PROFILE_LINK, PROFILE_URL, SELF, SIBLINGS, displayUrl } from "./products.ts";
import { LOCALES } from "../i18n/index.ts";

test("this app is GitDiff and is not one of its own siblings", () => {
  assert.equal(SELF.name, "GitDiff");
  assert.equal(SELF.url, "https://github.com/hodgekou/gitdiff");
  assert.equal(SIBLINGS.length, PRODUCTS.length - 1);
  assert.ok(!SIBLINGS.some((p) => p.id === SELF.id));
});

test("the catalog holds exactly these names and addresses", () => {
  assert.deepEqual(
    PRODUCTS.map((p) => [p.name, p.url]),
    [
      ["Doorman", "https://github.com/hodgekou/doorman"],
      ["Keyfari", "https://github.com/hodgekou/keyfari"],
      ["GitDiff", "https://github.com/hodgekou/gitdiff"],
      ["weread2notion-AI", "https://github.com/hodgekou/weread2notion-AI"],
    ],
  );
  assert.deepEqual(SIBLINGS.map((p) => p.name), ["Doorman", "Keyfari", "weread2notion-AI"]);
});

test("ids are unique and none collides with the profile link", () => {
  const ids = PRODUCTS.map((p) => p.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.ok(!ids.includes(PROFILE_LINK));
});

test("every link is a repository of the profile, over https", () => {
  assert.equal(PROFILE_URL, "https://github.com/hodgekou");
  for (const p of PRODUCTS) assert.match(p.url, /^https:\/\/github\.com\/hodgekou\/[\w.-]+$/, p.id);
});

test("every product has a name and a tagline in every locale", () => {
  for (const p of PRODUCTS) {
    assert.ok(p.name.trim(), p.id);
    for (const l of LOCALES) assert.ok(p.tagline[l]?.trim(), `${p.id} has no ${l} tagline`);
  }
});

test("displayUrl drops the scheme", () => {
  assert.equal(displayUrl(SELF.url), "github.com/hodgekou/gitdiff");
});
