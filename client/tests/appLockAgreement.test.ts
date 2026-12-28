import assert from "node:assert/strict";
import { test } from "node:test";
import { appLockAgreement } from "../src/lib/appLockAgreement.ts";

test("lock settings agree when both are off or share a valid millisecond limit", () => {
  assert.equal(appLockAgreement(null, undefined), true);
  for (const limit of [1_000, 60_000, 86_400_000]) {
    assert.equal(appLockAgreement(limit, limit), true);
  }
});

test("lock settings disagree when enabled on only one side or limits differ", () => {
  assert.equal(appLockAgreement(null, 60_000), false);
  assert.equal(appLockAgreement(60_000, undefined), false);
  assert.equal(appLockAgreement(60_000, 61_000), false);
  assert.equal(appLockAgreement(60_000, 60), false);
  assert.equal(appLockAgreement(60_000_000, 60_000), false);
});

test("native lock settings reject malformed values without coercion", () => {
  for (const native of [null, false, "60000", [60_000], { ms: 60_000 }]) {
    assert.equal(appLockAgreement(null, native), false);
    assert.equal(appLockAgreement(60_000, native), false);
  }
});

test("matching numbers still require bounded whole seconds expressed in milliseconds", () => {
  for (const limit of [0, -1_000, 999, 1_001, 1_000.5, 86_401_000, NaN, Infinity]) {
    assert.equal(appLockAgreement(limit, limit), false, String(limit));
  }
});
