import assert from "node:assert/strict";
import { test } from "node:test";
import { isImeKey } from "../src/lib/ime-key.ts";

test("IME key detection covers every combination of composition signals", () => {
  const cases = [
    { composing: false, isComposing: false, keyCode: 13, expected: false },
    { composing: false, isComposing: false, keyCode: 229, expected: true },
    { composing: false, isComposing: true, keyCode: 13, expected: true },
    { composing: false, isComposing: true, keyCode: 229, expected: true },
    { composing: true, isComposing: false, keyCode: 13, expected: true },
    { composing: true, isComposing: false, keyCode: 229, expected: true },
    { composing: true, isComposing: true, keyCode: 13, expected: true },
    { composing: true, isComposing: true, keyCode: 229, expected: true },
  ];

  for (const { composing, isComposing, keyCode, expected } of cases) {
    assert.equal(
      isImeKey({ isComposing, keyCode }, composing),
      expected,
      `composing=${composing}, isComposing=${isComposing}, keyCode=${keyCode}`,
    );
  }
});
