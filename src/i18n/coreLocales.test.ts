// Every locale table of the store / lib / shortcuts layer has the same keys and placeholders in zh-CN and en.
import test from "node:test";
import assert from "node:assert/strict";
import { common } from "./locales/common.ts";
import { m as lib } from "./locales/lib.ts";
import { m as ops } from "./locales/ops.ts";
import { m as shortcuts } from "./locales/shortcuts.ts";
import { m as review } from "./locales/review.ts";

const tables = { common, lib, ops, shortcuts, review };
const params = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((x) => x[1]).sort();

for (const [name, msgs] of Object.entries(tables)) {
  test(`${name}: zh-CN and en have identical keys`, () => {
    const zh = Object.keys(msgs.tables["zh-CN"]).sort();
    const en = Object.keys(msgs.tables.en).sort();
    assert.deepEqual(en, zh);
  });
  test(`${name}: every message is non-empty and uses the same {params} in both locales`, () => {
    const zh = msgs.tables["zh-CN"] as Record<string, string>;
    const en = msgs.tables.en as Record<string, string>;
    for (const k of Object.keys(zh)) {
      assert.ok(zh[k].trim() && en[k].trim(), `${name}.${k} is empty`);
      assert.deepEqual(params(en[k]), params(zh[k]), `${name}.${k} placeholders differ`);
    }
  });
}
