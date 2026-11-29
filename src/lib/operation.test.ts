// Run: node --experimental-strip-types --test src/lib/operation.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { setLocale } from "../i18n/index.ts";
import { opAbortLabel, opCanContinue, opCanSkip, opLabel } from "./operation.ts";

test("operation labels follow the locale", () => {
  setLocale("zh-CN");
  assert.equal(opLabel("merge"), "合并");
  assert.equal(opLabel("am"), "git am（应用补丁）");
  assert.equal(opAbortLabel("merge"), "中止");
  assert.equal(opAbortLabel("bisect"), "结束 bisect");
  setLocale("en");
  try {
    assert.equal(opLabel("merge"), "merge");
    assert.equal(opLabel("cherry-pick"), "cherry-pick");
    assert.equal(opAbortLabel("rebase"), "Abort");
    assert.equal(opAbortLabel("bisect"), "End bisect");
  } finally {
    setLocale("zh-CN");
  }
});

test("allowed actions", () => {
  assert.equal(opCanContinue("bisect"), false);
  assert.equal(opCanContinue("merge"), true);
  assert.equal(opCanSkip("rebase"), true);
  assert.equal(opCanSkip("merge"), false);
});
