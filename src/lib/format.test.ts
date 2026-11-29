// Run: node --experimental-strip-types --test src/lib/format.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { setLocale } from "../i18n/index.ts";
import { basename, compactDate, formatDate, formatDay, relativeTime, splitPath } from "./format.ts";

const now = () => Math.floor(Date.now() / 1000);
const unix = (d: Date) => Math.floor(d.getTime() / 1000);

test("relativeTime in Chinese", () => {
  setLocale("zh-CN");
  assert.equal(relativeTime(now() - 5), "刚刚");
  assert.equal(relativeTime(now() - 3 * 60), "3 分钟前");
  assert.equal(relativeTime(now() - 2 * 3600), "2 小时前");
  assert.equal(relativeTime(now() - 86400), "1 天前");
  assert.equal(relativeTime(now() - 5 * 86400), "5 天前");
  assert.match(relativeTime(now() - 60 * 86400), /^\d{4}-\d{2}-\d{2}$/);
});

test("relativeTime in English", () => {
  setLocale("en");
  try {
    assert.equal(relativeTime(now() - 5), "just now");
    assert.equal(relativeTime(now() - 3 * 60), "3 min ago");
    assert.equal(relativeTime(now() - 2 * 3600), "2 hr ago");
    assert.equal(relativeTime(now() - 86400), "1 day ago");
    assert.equal(relativeTime(now() - 5 * 86400), "5 days ago");
    assert.match(relativeTime(now() - 60 * 86400), /^[A-Z][a-z]{2} \d{1,2}, \d{4}$/);
  } finally {
    setLocale("zh-CN");
  }
});

test("formatDate is ISO-like in every locale", () => {
  const t = unix(new Date(2025, 10, 27, 16, 2));
  setLocale("zh-CN");
  assert.equal(formatDate(t), "2025-11-27 16:02");
  setLocale("en");
  assert.equal(formatDate(t), "2025-11-27 16:02");
  setLocale("zh-CN");
});

test("compactDate / formatDay follow the locale", () => {
  const thisYear = unix(new Date(new Date().getFullYear(), 0, 2, 14, 5));
  const older = unix(new Date(2020, 10, 27, 9, 3));
  setLocale("zh-CN");
  assert.equal(compactDate(thisYear), "01-02 14:05");
  assert.equal(compactDate(older), "2020-11-27");
  assert.equal(formatDay(older), "2020-11-27");
  setLocale("en");
  try {
    assert.equal(compactDate(thisYear), "Jan 2 14:05");
    assert.equal(compactDate(older), "Nov 27, 2020");
    assert.equal(formatDay(older), "Nov 27, 2020");
  } finally {
    setLocale("zh-CN");
  }
});

test("path helpers", () => {
  assert.deepEqual(splitPath("internal/server/router.go"), ["internal/server/", "router.go"]);
  assert.deepEqual(splitPath("README.md"), ["", "README.md"]);
  assert.equal(basename("/Users/me/repo/"), "repo");
  assert.equal(basename("C:\\work\\repo"), "repo");
});
