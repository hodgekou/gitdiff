// Run: node --experimental-strip-types --test src/lib/keys.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { isImeKey } from "./keys.ts";

test("isImeKey detects composition on DOM and React events", () => {
  assert.equal(isImeKey({ isComposing: false, keyCode: 13 }), false);
  assert.equal(isImeKey({ isComposing: true, keyCode: 13 }), true);
  // WebKit: the Enter that ends a composition has isComposing=false but keyCode 229
  assert.equal(isImeKey({ isComposing: false, keyCode: 229 }), true);
  // React synthetic event: isComposing only on nativeEvent
  assert.equal(isImeKey({ keyCode: 13, nativeEvent: { isComposing: true } }), true);
  assert.equal(isImeKey({ keyCode: 13, nativeEvent: { isComposing: false, keyCode: 13 } }), false);
  assert.equal(isImeKey({ nativeEvent: { keyCode: 229 } }), true);
  assert.equal(isImeKey({}), false);
});
