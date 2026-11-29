import test from "node:test";
import assert from "node:assert/strict";
import { defineMessages, format, resolveLocale, setLocale } from "./index.ts";

test("resolveLocale follows the system language", () => {
  assert.equal(resolveLocale("system", ["zh-Hans-CN", "en-US"]), "zh-CN");
  assert.equal(resolveLocale("system", ["zh-TW"]), "zh-CN");
  assert.equal(resolveLocale("system", ["en-GB", "zh-CN"]), "en");
  assert.equal(resolveLocale("system", ["fr-FR"]), "en");
  assert.equal(resolveLocale("system", []), "zh-CN");
  assert.equal(resolveLocale("en", ["zh-CN"]), "en");
  assert.equal(resolveLocale("zh-CN", ["en-US"]), "zh-CN");
});

test("format interpolates named params and leaves unknown ones", () => {
  assert.equal(format("已推送 {branch} 到 {remote}", { branch: "main", remote: "origin" }), "已推送 main 到 origin");
  assert.equal(format("{n} files, {x}", { n: 3 }), "3 files, {x}");
});

test("defineMessages translates with the current locale", () => {
  const m = defineMessages({ "zh-CN": { hi: "你好 {name}" }, en: { hi: "Hi {name}" } });
  setLocale("zh-CN");
  assert.equal(m.t("hi", { name: "a" }), "你好 a");
  setLocale("en");
  assert.equal(m.t("hi", { name: "a" }), "Hi a");
  assert.equal(m.tIn("zh-CN", "hi", { name: "b" }), "你好 b");
  setLocale("zh-CN");
});
