import assert from "node:assert/strict";
import { test } from "node:test";
import {
  effectiveModifierSwap, isModifierMode, modifierControllerPlatform, modifierModulesAvailable,
} from "../src/lib/modifier-mode.ts";

test("explicit mappings cover every supported controller and host pair", () => {
  const platforms = ["mac", "windows", "linux"] as const;
  for (const controller of platforms) {
    for (const host of platforms) {
      assert.equal(effectiveModifierSwap("strict", controller, host, true), false);
      assert.equal(effectiveModifierSwap("swap", controller, host, false), true);
      assert.equal(effectiveModifierSwap("hybrid", controller, host, false),
        (controller === "mac") !== (host === "mac"));
    }
  }
});

test("legacy mapping applies until a mode is selected and on unsupported platforms", () => {
  assert.equal(effectiveModifierSwap(undefined, "windows", "mac", true), true);
  assert.equal(effectiveModifierSwap(undefined, "windows", "mac", false), false);
  assert.equal(effectiveModifierSwap(undefined, "mac", "windows", true), false);
  assert.equal(effectiveModifierSwap("strict", null, "mac", true), true);
  for (const host of [null, "android", "ios"] as const) {
    assert.equal(effectiveModifierSwap("swap", "mac", host, true), false);
  }
  for (const value of [null, undefined, "", "unknown", 1]) assert.equal(isModifierMode(value), false);
});

test("controller platform detection excludes mobile and unidentified platforms", () => {
  const detect = (platform: string, userAgent = "", maxTouchPoints = 0) =>
    modifierControllerPlatform({ platform, userAgent, maxTouchPoints });
  assert.equal(detect("MacIntel"), "mac");
  assert.equal(detect("Win32", "", 5), "windows");
  assert.equal(detect("", "X11; Linux x86_64"), "linux");
  assert.equal(detect("MacIntel", "", 5), null);
  assert.equal(detect("Linux armv8l", "Android"), null);
  assert.equal(detect("iPhone"), null);
  assert.equal(detect(""), null);
  assert.equal(modifierControllerPlatform(undefined), null);
});

test("modifier UI requires its profile and platform modules", () => {
  for (const profile of ["full", "controller"]) {
    assert.equal(modifierModulesAvailable(profile, "desktop", ["core.input"]), true);
    assert.equal(modifierModulesAvailable(profile, "web", ["core.input"]), true);
    assert.equal(modifierModulesAvailable(profile, "desktop", ["core.ui-shell"]), false);
    assert.equal(modifierModulesAvailable(profile, "desktop", ["core.controller"]), false);
    assert.equal(modifierModulesAvailable(profile, "web", ["console.web"]), false);
    assert.equal(modifierModulesAvailable(profile, "web", ["core.controller"]), false);
  }
  assert.equal(modifierModulesAvailable("host", "desktop", []), false);
  assert.equal(modifierModulesAvailable("host", "web", []), false);
});
