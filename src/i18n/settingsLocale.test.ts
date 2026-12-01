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

test("settings locale: Star on GitHub bilingual copy matches spec", () => {
  const zh = m.tables["zh-CN"];
  const en = m.tables.en;
  assert.equal(zh.aboutSupport, "支持 GitDiff");
  assert.equal(en.aboutSupport, "Support GitDiff");
  assert.equal(zh.aboutSupportDesc, "觉得好用？在 GitHub 点个 Star，帮助更多人发现它");
  assert.equal(en.aboutSupportDesc, "Enjoying GitDiff? A GitHub star helps others discover it.");
  assert.equal(zh.aboutStar, "点个 Star");
  assert.equal(en.aboutStar, "Star on GitHub");
  assert.equal(zh.aboutStarring, "正在点 Star…");
  assert.equal(en.aboutStarring, "Starring…");
  assert.equal(zh.aboutStarred, "已点 Star");
  assert.equal(en.aboutStarred, "Starred");
  assert.equal(zh.aboutOpenRepoBrowser, "在浏览器中打开 GitHub 仓库");
  assert.equal(en.aboutOpenRepoBrowser, "Open repository in browser");
  assert.equal(zh.aboutStarSuccess, "感谢支持！已为 GitDiff 点亮 Star");
  assert.equal(en.aboutStarSuccess, "Thanks! Starred GitDiff on GitHub.");
});
