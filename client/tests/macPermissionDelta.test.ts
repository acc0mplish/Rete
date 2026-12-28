import assert from "node:assert/strict";
import { test } from "node:test";
import { macPermissionDelta } from "../src/lib/macPermissionDelta.ts";
import type { MacPermissionResult } from "../src/lib/macPermissionDelta.ts";

test("compares all combinations of screen and input results independently", () => {
  const transitions = [
    [false, false, "same"],
    [false, true, "passed"],
    [true, false, "unknown"],
    [true, true, "same"],
  ] as const;

  for (const [previousScreen, currentScreen, screen] of transitions) {
    for (const [previousInput, currentInput, input] of transitions) {
      const previous = Object.freeze({ screen: previousScreen, input: previousInput });
      const current = Object.freeze({ screen: currentScreen, input: currentInput });
      assert.deepEqual(macPermissionDelta(previous, current), { screen, input });
      assert.deepEqual(previous, { screen: previousScreen, input: previousInput });
      assert.deepEqual(current, { screen: currentScreen, input: currentInput });
    }
  }
});

test("returns no comparison for a first check or invalid results", () => {
  const valid = { screen: true, input: false };
  assert.equal(macPermissionDelta(null, valid), null);

  for (const value of [
    null, undefined, false, "invalid", [], {},
    { screen: true }, { input: false },
    { screen: "true", input: false }, { screen: true, input: 0 },
  ]) {
    const invalid = value as unknown as MacPermissionResult;
    assert.equal(macPermissionDelta(invalid, valid), null);
    assert.equal(macPermissionDelta(valid, invalid), null);
  }
});
