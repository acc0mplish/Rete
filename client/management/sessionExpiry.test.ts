import assert from "node:assert/strict";
import { test } from "node:test";
import { expiryDelay } from "./sessionExpiry.ts";

test("session expiry schedules the warning at five minutes and then the deadline", () => {
  assert.deepEqual(expiryDelay(300_101, 100), { warning: false, delay: 1 });
  assert.deepEqual(expiryDelay(300_100, 100), { warning: true, delay: 300_000 });
  assert.deepEqual(expiryDelay(100.5, 100), { warning: true, delay: 0.5 });
  assert.deepEqual(expiryDelay(100, 100), { warning: false, delay: 0 });
  assert.deepEqual(expiryDelay(100, 101), { warning: false, delay: 0 });
});

test("session expiry does not schedule invalid time values", () => {
  for (const invalid of [NaN, Infinity, -Infinity]) {
    assert.deepEqual(expiryDelay(invalid, 100), { warning: false, delay: 0 });
    assert.deepEqual(expiryDelay(100, invalid), { warning: false, delay: 0 });
  }
  assert.deepEqual(expiryDelay(Number.MAX_VALUE, -Number.MAX_VALUE), { warning: false, delay: 0 });
});
