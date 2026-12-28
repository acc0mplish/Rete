import assert from "node:assert/strict";
import { test } from "node:test";
import { displayRemaining } from "../../src/components/management/enrollmentDisplayWindow.ts";

const initialWall = 1_800_000_000_000;
const initialMono = 100.25;
const expiresAt = initialWall + 600_000;

test("returns the remaining display time through the ten-minute boundary", () => {
  assert.equal(displayRemaining(expiresAt, initialWall, initialMono, initialWall, initialMono), 600_000);
  assert.equal(displayRemaining(expiresAt, initialWall, initialMono, expiresAt - 1, initialMono + 599_999), 1);
  assert.equal(displayRemaining(expiresAt, initialWall, initialMono, expiresAt, initialMono + 600_000), 0);
});

test("a forward wall-clock correction shortens the remaining display time", () => {
  assert.equal(displayRemaining(expiresAt, initialWall, initialMono, expiresAt - 25, initialMono + 100), 25);
  assert.equal(displayRemaining(expiresAt, initialWall, initialMono, expiresAt + 1, initialMono + 100), 0);
});

test("backward wall-clock correction and a frozen wall clock respect the monotonic deadline", () => {
  assert.equal(displayRemaining(expiresAt, initialWall, initialMono, initialWall + 250, initialMono + 100.5), 599_750);
  assert.equal(displayRemaining(expiresAt, initialWall, initialMono, initialWall + 100, initialMono + 250.5), 599_749.5);
  assert.equal(displayRemaining(expiresAt, initialWall, initialMono, initialWall, initialMono + 599_999.5), 0.5);
  assert.equal(displayRemaining(expiresAt, initialWall, initialMono, initialWall, initialMono + 600_000), 0);
});

test("rejects clocks earlier than their initial samples", () => {
  assert.equal(displayRemaining(expiresAt, initialWall, initialMono, initialWall - 1, initialMono), 0);
  assert.equal(displayRemaining(expiresAt, initialWall, initialMono, initialWall, initialMono - 0.25), 0);
});

test("rejects expired or overlong initial windows", () => {
  for (const expiration of [initialWall - 1, initialWall, expiresAt + 1]) {
    assert.equal(displayRemaining(expiration, initialWall, initialMono, initialWall, initialMono), 0);
  }
});

test("rejects non-finite values in every argument", () => {
  const valid = [expiresAt, initialWall, initialMono, initialWall, initialMono] as const;
  for (const value of [NaN, Infinity, -Infinity]) {
    for (const index of valid.keys()) {
      const args: Parameters<typeof displayRemaining> = [...valid];
      args[index] = value;
      assert.equal(displayRemaining(...args), 0, `argument ${index + 1}: ${value}`);
    }
  }
});
