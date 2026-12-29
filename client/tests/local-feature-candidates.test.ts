import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { APP_REGISTRY, REGISTRY } from "../src/generated/moduleRegistry.ts";
import { MODULE_UI_REGISTRY } from "../src/modules/ui-registry.ts";

test("local feature candidates stay free with platform-specific local owners", () => {
  const seed = JSON.parse(readFileSync(new URL("../../crates/rete-module/seeds/ux-candidates.json", import.meta.url), "utf8"));

  const expectedCandidates = [
    ["ui.minimap", 134],
    ["ui.history", 139],
    ["ui.workspace", 145],
    ["ui.snippets", 146],
  ] as const;
  const desktopPlatforms = ["Windows", "Macos", "Linux"];
  const expectedOwners = [
    { module: "core.ui-shell", platforms: desktopPlatforms },
    { module: "console.web", platforms: ["Web"] },
  ].map(({ module, platforms }) => ({
    module,
    for_role: "Local",
    target_role: "Local",
    build_when: { platforms, roles: [], for_role: "Local" },
    runtime_when: null,
  }));

  for (const [id, github] of expectedCandidates) {
    const candidates = seed.candidates.filter((entry: { module: { id: string } }) => entry.module.id === id);
    assert.equal(candidates.length, 1, id);
    const [candidate] = candidates;
    assert.equal(candidate.github, github, id);
    assert.equal(candidate.status, "candidate", id);
    assert.equal(candidate.tier, "free", id);
    assert.deepEqual(candidate.module.roles, ["Local"], id);
    assert.deepEqual(candidate.module.platforms, {
      host: [], controller: [], relay: [], agent: [],
      local: [...desktopPlatforms, "Web"], server: [],
    }, id);
    assert.deepEqual(candidate.module.depends_on, expectedOwners, id);
    assert.equal(candidate.module.entitlement, null, id);
    assert.equal(candidate.module.default_enabled, false, id);
    assert.deepEqual(candidate.module.advertised_actions, { host: [], controller: [] }, id);
    assert.deepEqual(candidate.module.session_modes, [], id);
    assert.equal(candidate.module.protocol, null, id);
    assert.ok(!REGISTRY.some((manifest) => String(manifest.id) === id), id);
    assert.ok(!APP_REGISTRY.some((module) => String(module) === id), id);
    assert.ok(!MODULE_UI_REGISTRY.some((entry) => String(entry.module) === id), id);
  }
});
