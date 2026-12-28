import assert from "node:assert/strict";
import { test } from "node:test";
import { isAppLockShortcut } from "../src/lib/appLockShortcut.ts";

function shortcut(overrides: Partial<KeyboardEvent> = {}): KeyboardEvent {
  return {
    type: "keydown",
    isTrusted: false,
    code: "KeyL",
    key: "L",
    ctrlKey: true,
    shiftKey: true,
    altKey: false,
    metaKey: false,
    repeat: false,
    isComposing: false,
    getModifierState: () => false,
    ...overrides,
  } as KeyboardEvent;
}

test("matches the physical Ctrl+Shift+KeyL chord regardless of layout, repeat, or IME", () => {
  assert.equal(isAppLockShortcut(shortcut()), true);
  assert.equal(isAppLockShortcut(shortcut({ key: "ㅣ" })), true);
  assert.equal(isAppLockShortcut(shortcut({ repeat: true })), true);
  assert.equal(isAppLockShortcut(shortcut({ key: "Process", isComposing: true })), true);
});

test("rejects other physical keys and missing or extra modifiers", () => {
  const mismatches: Partial<KeyboardEvent>[] = [
    { code: "KeyK" },
    { ctrlKey: false },
    { shiftKey: false },
    { altKey: true },
    { metaKey: true },
    { getModifierState: (key) => key === "AltGraph" },
  ];
  for (const mismatch of mismatches) {
    assert.equal(isAppLockShortcut(shortcut(mismatch)), false);
  }
});

test("leaves event type and trust filtering to the boundary", () => {
  assert.equal(isAppLockShortcut(shortcut({ type: "keyup", isTrusted: false })), true);
});
