import assert from "node:assert/strict";
import { test } from "node:test";
import { isShortcutTarget } from "../src/lib/shortcut-target.ts";

test("accepts the current capture-capable session after unrelated sessions", () => {
  const target = { id: "session-a", canCaptureKeyboard: true };
  const sessions = [{ id: "session-b" }, target] as const;

  assert.equal(isShortcutTarget(target, { view: target.id, sessions }), true);
});

test("rejects an inactive session still present in the session list", () => {
  const target = { id: "session-a", canCaptureKeyboard: true };
  const active = { id: "session-b", canCaptureKeyboard: true };

  assert.equal(isShortcutTarget(target, { view: active.id, sessions: [target, active] }), false);
});

test("rejects a stale session replaced by an identical-looking object", () => {
  const target = { id: "session-a", canCaptureKeyboard: true };
  const replacement = { ...target };

  assert.equal(isShortcutTarget(target, { view: target.id, sessions: [replacement] }), false);
});

test("uses the first matching ID when duplicate sessions are present", () => {
  const target = { id: "session-a", canCaptureKeyboard: true };
  const duplicate = { ...target };

  assert.equal(isShortcutTarget(target, { view: target.id, sessions: [duplicate, target] }), false);
  assert.equal(isShortcutTarget(target, { view: target.id, sessions: [target, duplicate] }), true);
});

test("rejects a session missing from the session list even when its view is open", () => {
  const target = { id: "session-a", canCaptureKeyboard: true };

  assert.equal(isShortcutTarget(target, { view: target.id, sessions: [] }), false);
});

test("rejects the current session when it cannot capture the keyboard", () => {
  const target = { id: "session-a", canCaptureKeyboard: false };

  assert.equal(isShortcutTarget(target, { view: target.id, sessions: [target] }), false);
});

for (const view of ["home", "grid", "settings"]) {
  test(`rejects the reserved ${view} view even when a session has that ID`, () => {
    const target = { id: view, canCaptureKeyboard: true };

    assert.equal(isShortcutTarget(target, { view, sessions: [target] }), false);
  });
}
