import assert from "node:assert/strict";
import { test } from "node:test";
import { appLockLimit } from "../src/lib/appLockBuild.ts";

test("an unset lock limit leaves unsupported builds disabled", () => {
  assert.equal(appLockLimit(undefined, undefined, null, ["core.ui-shell"]), null);
  assert.equal(appLockLimit(undefined, "macos", "full", []), null);
});

test("supported macOS profiles convert both inclusive bounds to milliseconds", () => {
  for (const profile of ["full", "controller"]) {
    assert.equal(appLockLimit("1", "macos", profile, []), 1_000);
    assert.equal(appLockLimit("86400", "macos", profile, []), 86_400_000);
    assert.equal(appLockLimit("60", "macos", profile, ["core.agent"]), 60_000);
  }
});

test("configured limits require macOS, a supported profile, and the UI shell", () => {
  for (const platform of [undefined, "linux", "windows", "darwin"]) {
    assert.throws(() => appLockLimit("60", platform, "full", []), Error);
  }
  for (const profile of [null, "agent", "other"]) {
    assert.throws(() => appLockLimit("60", "macos", profile, []), Error);
  }
  assert.throws(() => appLockLimit("60", "macos", "full", ["core.ui-shell"]), Error);
});

test("configured limits reject values outside canonical ASCII decimal seconds", () => {
  for (const raw of [
    "", "0", "86401", "9999999999999999999999", "01", "-1", "+1", "1.0", "1e2",
    "0x10", " 1", "1 ", "1\n", "１", "١",
  ]) {
    assert.throws(() => appLockLimit(raw, "macos", "full", []), Error, JSON.stringify(raw));
  }
});

test("build errors omit the rejected configuration value", () => {
  const raw = "private-app-lock-value";
  assert.throws(() => appLockLimit(raw, "macos", "full", []), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.equal(error.message.includes(raw), false);
    return true;
  });
});
