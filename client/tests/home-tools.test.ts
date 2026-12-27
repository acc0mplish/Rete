import assert from "node:assert/strict";
import { test } from "node:test";
import type { ModuleId } from "../src/generated/moduleRegistry.ts";
import { canUseHomeTool, homeTools, type HomeToolContext } from "../src/lib/home-tools.ts";
import { moduleUiRegistration } from "../src/modules/ui-registry.ts";

const desktop: HomeToolContext = {
  platform: "desktop",
  enabled: () => true,
  hasDevices: true,
  grid: true,
  host: true,
  updates: true,
  blocked: false,
};
const web: HomeToolContext = { ...desktop, platform: "web" };

function excluding(...ids: ModuleId[]): HomeToolContext["enabled"] {
  return (id) => !ids.includes(id);
}

test("home tools require their platform's UI owner", () => {
  assert.deepEqual(homeTools({ ...web, enabled: excluding("console.web") }), []);
  assert.deepEqual(homeTools({ ...desktop, enabled: excluding("core.ui-shell") }), []);
  assert.ok(homeTools({ ...web, enabled: excluding("core.ui-shell") }).includes("general"));
  assert.ok(homeTools({ ...desktop, enabled: excluding("console.web") }).includes("general"));
});

test("home tools appear once in fixed order with host and updates restricted to desktop", () => {
  assert.deepEqual(homeTools(desktop), ["search", "grid", "general", "server", "host", "updates"]);
  assert.deepEqual(homeTools(web), ["search", "grid", "general", "server"]);
});

test("conditional home tools require both module eligibility and current availability", () => {
  const conditions = [
    ["search", "core.controller", "hasDevices"],
    ["grid", "ops.wall", "grid"],
    ["host", "core.host", "host"],
    ["updates", "system.update", "updates"],
  ] as const;

  for (const [tool, module, availability] of conditions) {
    for (const ctx of [
      { ...desktop, enabled: excluding(module) },
      { ...desktop, [availability]: false },
    ]) {
      assert.deepEqual(homeTools(ctx), homeTools(desktop).filter((visible) => visible !== tool));
      assert.equal(canUseHomeTool(ctx, tool), false, tool);
    }
  }
});

test("the current registry keeps grid hidden even when showGrid is true", () => {
  const ctx = {
    ...desktop,
    enabled: (id: ModuleId) => moduleUiRegistration(id)?.manifest.defaultEnabled === true,
  };
  assert.ok(homeTools(ctx).includes("general"));
  assert.equal(homeTools(ctx).includes("grid"), false);
});

test("blocked home tools remain visible but cannot be used", () => {
  const blocked = { ...desktop, blocked: true };
  assert.deepEqual(homeTools(blocked), homeTools(desktop));
  for (const tool of homeTools(desktop)) {
    assert.equal(canUseHomeTool(desktop, tool), true, tool);
    assert.equal(canUseHomeTool(blocked, tool), false, tool);
  }

  assert.equal(canUseHomeTool(web, "host"), false);
  assert.equal(canUseHomeTool(web, "updates"), false);
});
