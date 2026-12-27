import assert from "node:assert/strict";
import { test } from "node:test";
import { validSessionRevision } from "./sessionIdentity.ts";

test("session revision accepts exactly 32 lowercase hexadecimal characters", () => {
  assert.equal(validSessionRevision("0123456789abcdef".repeat(2)), true);
  for (const invalid of [
    undefined, null, 123, "", "a".repeat(31), "a".repeat(33), "A".repeat(32),
    "a".repeat(31) + "\n", "g".repeat(32), " " + "a".repeat(32),
    ["a".repeat(32), "b".repeat(32)].join(", "),
  ]) {
    assert.equal(validSessionRevision(invalid), false);
  }
});
