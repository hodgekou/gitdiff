// Run: node --experimental-strip-types --test src/i18n/chromeLocales.test.ts
// App chrome locale tables (toolbar, sidebar, right panel, chrome, app menu, SSH connections): both languages stay in sync.
import { test } from "node:test";
import assert from "node:assert/strict";
import { m as toolbar } from "./locales/toolbar.ts";
import { m as sidebar } from "./locales/sidebar.ts";
import { m as panel } from "./locales/panel.ts";
import { m as chrome } from "./locales/chrome.ts";
import { m as menu } from "./locales/menu.ts";
import { m as worktree } from "./locales/worktree.ts";
import { m as pr } from "./locales/pr.ts";
import { m as ssh } from "./locales/ssh.ts";

const placeholders = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((x) => x[1]).sort();

const tables = { toolbar, sidebar, panel, chrome, menu, worktree, pr, ssh };

for (const [name, m] of Object.entries(tables)) {
  test(`${name} locale: en has exactly the zh-CN keys`, () => {
    assert.deepEqual(Object.keys(m.tables.en).sort(), Object.keys(m.tables["zh-CN"]).sort());
  });

  test(`${name} locale: no empty strings, same placeholders in both languages`, () => {
    const zh = m.tables["zh-CN"] as Record<string, string>;
    const en = m.tables.en as Record<string, string>;
    for (const k of Object.keys(zh)) {
      assert.ok(zh[k].trim() && en[k].trim(), `empty string for ${name}.${k}`);
      assert.deepEqual(placeholders(en[k]), placeholders(zh[k]), `placeholders differ for ${name}.${k}`);
    }
  });
}

test("menu locale: Star menu item bilingual copy matches spec", () => {
  assert.equal(menu.tables["zh-CN"].repo, "给 GitDiff 点个 Star");
  assert.equal(menu.tables.en.repo, "Star GitDiff on GitHub");
});
