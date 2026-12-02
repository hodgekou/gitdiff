// Run: node --experimental-strip-types --test src/lib/settingsNav.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { SETTINGS_PAGES, pageForSection, parseBoundedInt, tabKeyTarget } from "./settingsNav.ts";

test("pageForSection maps openSettings sections to pages", () => {
  assert.equal(pageForSection("editors"), "editors");
  assert.equal(pageForSection("ssh"), "ssh");
  assert.equal(pageForSection("accounts"), "general"); // the removed GitHub accounts page
  assert.equal(pageForSection("about"), "about");
  assert.equal(pageForSection(null), "general");
  assert.equal(pageForSection(undefined), "general");
  assert.equal(pageForSection(""), "general");
  assert.equal(pageForSection("nope"), "general");
  assert.equal(pageForSection("constructor"), "general");
});

test("pages are unique and start with general", () => {
  assert.equal(SETTINGS_PAGES[0], "general");
  assert.equal(new Set(SETTINGS_PAGES).size, SETTINGS_PAGES.length);
});

test("tabKeyTarget moves with wrap-around and jumps with Home / End", () => {
  assert.equal(tabKeyTarget(0, "ArrowDown", 3), 1);
  assert.equal(tabKeyTarget(2, "ArrowDown", 3), 0);
  assert.equal(tabKeyTarget(0, "ArrowUp", 3), 2);
  assert.equal(tabKeyTarget(1, "Home", 3), 0);
  assert.equal(tabKeyTarget(1, "End", 3), 2);
  assert.equal(tabKeyTarget(1, "Enter", 3), null);
  assert.equal(tabKeyTarget(1, "ArrowLeft", 3), null);
  assert.equal(tabKeyTarget(0, "ArrowDown", 0), null);
});

test("parseBoundedInt accepts whole numbers in range only", () => {
  assert.equal(parseBoundedInt("10", 0, 1440), 10);
  assert.equal(parseBoundedInt(" 0 ", 0, 1440), 0);
  assert.equal(parseBoundedInt("1440", 0, 1440), 1440);
  assert.equal(parseBoundedInt("1441", 0, 1440), null);
  assert.equal(parseBoundedInt("99", 100, 100000), null);
  assert.equal(parseBoundedInt("", 0, 10), null);
  assert.equal(parseBoundedInt("1.5", 0, 10), null);
  assert.equal(parseBoundedInt("-1", -5, 10), null);
  assert.equal(parseBoundedInt("1e3", 0, 10000), null);
  assert.equal(parseBoundedInt("0x10", 0, 100), null);
});
