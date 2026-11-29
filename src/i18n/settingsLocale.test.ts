// Run: node --experimental-strip-types --test src/i18n/settingsLocale.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { m } from "./locales/settings.ts";

const placeholders = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((x) => x[1]).sort();

test("settings locale: en has exactly the zh-CN keys", () => {
  assert.deepEqual(Object.keys(m.tables.en).sort(), Object.keys(m.tables["zh-CN"]).sort());
});

test("settings locale: no empty strings, same placeholders in both languages", () => {
  const zh = m.tables["zh-CN"] as Record<string, string>;
  const en = m.tables.en as Record<string, string>;
  for (const k of Object.keys(zh)) {
    assert.ok(zh[k].trim() && en[k].trim(), `empty string for ${k}`);
    assert.deepEqual(placeholders(en[k]), placeholders(zh[k]), `placeholders differ for ${k}`);
  }
});
