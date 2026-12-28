import { test } from "node:test";
import assert from "node:assert/strict";
import { featureComparisonReasons } from "../../src/components/management/featureComparisonReasons.ts";

const HANGUL = /[\uAC00-\uD7A3]/;

test("featureComparisonReasons exposes exactly the expected reason keys", () => {
  const keys = Object.keys(featureComparisonReasons).sort();
  assert.deepEqual(keys, [
    "changed",
    "clock",
    "gap",
    "inconsistent",
    "missing",
    "profile",
  ]);
});

test("every featureComparisonReasons value contains Korean text", () => {
  const entries = Object.entries(featureComparisonReasons);
  assert.equal(entries.length, 6);
  for (const [key, value] of entries) {
    assert.equal(typeof value, "string", `${key} should be a string`);
    assert.ok(value.trim().length > 0, `${key} should not be blank`);
    assert.ok(HANGUL.test(value), `${key} should contain Korean text`);
  }
});
