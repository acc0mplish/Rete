import { test } from "node:test";
import assert from "node:assert/strict";
import {
  PILOT_TEST_BUILDS,
  activeRouteSpecs,
  excludedModuleIds,
  excludedRouteModuleIds,
  parseBuildSelection,
  pilotTestBuild,
  profileRouteModuleIds,
  type BuildProfileSelection,
} from "../src/modules/build-profile.ts";
import {
  MODULE_ROUTE_CATALOG,
  MODULE_ROUTE_DENOMINATOR,
  catalogProblems,
  moduleRouteSpec,
} from "../src/modules/route-catalog.ts";
import { APP_REGISTRY, REGISTRY } from "../src/generated/moduleRegistry.ts";

const select = (env: Record<string, string | undefined>): BuildProfileSelection =>
  parseBuildSelection(env);
const selection = (profile: string): BuildProfileSelection => ({
  profile,
  features: [],
  excludeModules: [],
});
const routeIds = (value: BuildProfileSelection) => activeRouteSpecs(value).map((spec) => spec.module);

test("build profile selection defaults to full and rejects unknown profiles", () => {
  const bootstrap = select({});
  assert.equal(bootstrap.profile, "full");
  assert.deepEqual(bootstrap.features, []);
  assert.deepEqual(bootstrap.excludeModules, []);
  assert.deepEqual(routeIds(bootstrap), [
    "terminal",
    "media.mic",
    "media.camera",
    "clipboard.text-image",
    "clipboard.files",
    "app.remote",
    "display.extension",
  ]);
  assert.throws(() => profileRouteModuleIds(selection("unknown-profile")), /unknown build profile: unknown-profile/);
  assert.throws(() => activeRouteSpecs(selection("unknown-profile")), /unknown build profile: unknown-profile/);
});

test("profile route mapping keeps excluded modules out and uses agent-only entry override", () => {
  assert.deepEqual([...profileRouteModuleIds(selection("agent"))], ["terminal"]);
  const agent = activeRouteSpecs(selection("agent"));
  assert.deepEqual(agent.map((spec) => spec.module), ["terminal"]);
  assert.equal(agent[0].entry, "terminal-agent");
  assert.deepEqual(routeIds(selection("relay")), []);
  const webConsole: readonly string[] = routeIds(selection("web-console"));
  assert.deepEqual([...webConsole], routeIds(select({})));
  for (const notYetEmitted of ["files.manager", "net.port-forward", "session.recording"]) {
    assert.ok(!webConsole.includes(notYetEmitted), `${notYetEmitted} must not leak into profile builds`);
  }
  // Negative control: a module excluded from a profile cannot appear in active specs.
  for (const id of MODULE_ROUTE_DENOMINATOR) {
    const present = routeIds(selection("agent")).includes(id);
    assert.equal(present, id === "terminal", `agent profile membership for ${id}`);
  }
});

test("feature mapping excludes only its mapped module and ignores unknown feature names", () => {
  const terminalOff = select({ RETE_FEATURES: "test-no-terminal" });
  assert.deepEqual(excludedModuleIds(terminalOff), ["terminal"]);
  assert.deepEqual(excludedRouteModuleIds(terminalOff), ["terminal"]);
  assert.deepEqual(routeIds(terminalOff), routeIds(select({})).filter((id) => id !== "terminal"));

  const micOff = select({ RETE_TEST_NO_MIC: "yes" });
  assert.deepEqual(excludedModuleIds(micOff), ["media.mic"]);
  assert.deepEqual(routeIds(micOff), routeIds(select({})).filter((id) => id !== "media.mic"));
  // Negative control: removing one feature must not silently remove another module.
  assert.ok(!excludedModuleIds(terminalOff).includes("media.mic"));
  assert.ok(!excludedModuleIds(micOff).includes("terminal"));

  const both = select({ RETE_FEATURES: "test-no-terminal", RETE_TEST_NO_MIC: "true" });
  assert.deepEqual(excludedModuleIds(both), ["media.mic", "terminal"]);
  assert.deepEqual(routeIds(both), routeIds(select({})).filter((id) => id !== "terminal" && id !== "media.mic"));

  const unknownFeature = select({ RETE_FEATURES: "test-no-unknown" });
  assert.deepEqual(excludedModuleIds(unknownFeature), []);
  assert.deepEqual(routeIds(unknownFeature), routeIds(select({})));
  assert.ok(unknownFeature.features.includes("test-no-unknown"));
});

test("unknown RETE_EXCLUDE_MODULES entry fails instead of being ignored", () => {
  assert.throws(
    () => excludedModuleIds(select({ RETE_EXCLUDE_MODULES: "not.a.module" })),
    /unknown RETE_EXCLUDE_MODULES entry: not\.a\.module/,
  );
  assert.throws(
    () => activeRouteSpecs(select({ RETE_EXCLUDE_MODULES: "not.a.module" })),
    /unknown RETE_EXCLUDE_MODULES entry: not\.a\.module/,
  );
  const explicit = select({ RETE_EXCLUDE_MODULES: "terminal, media.mic terminal", RETE_FEATURES: "test-no-terminal" });
  assert.deepEqual(excludedModuleIds(explicit), ["media.mic", "terminal"]);
  assert.deepEqual(excludedRouteModuleIds(explicit), ["media.mic", "terminal"]);
  assert.deepEqual(select({ RETE_EXCLUDE_MODULES: "   " }).excludeModules, []);
});

test("pilot test build targets agree with the feature exclusion mapping", () => {
  const features = Object.keys(PILOT_TEST_BUILDS);
  assert.ok(features.length > 0, "pilot test build table must not be empty");
  for (const feature of features) {
    const target = pilotTestBuild(feature);
    assert.ok(target.frontend.features.includes(feature), `${feature}: frontend features must include itself`);
    assert.equal(target.frontend.env, "RETE_FEATURES");
    const mapped = select({ RETE_FEATURES: feature });
    assert.deepEqual(excludedModuleIds(mapped), [target.module], `${feature}: excludes only its mapped module`);
    assert.deepEqual(
      [...excludedRouteModuleIds(mapped)].sort(),
      [...target.frontend.excluded_route_modules].sort(),
      `${feature}: route exclusions must match the pilot target`,
    );
    for (const excluded of target.frontend.excluded_route_modules) {
      assert.ok(!routeIds(mapped).includes(excluded), `${feature}: ${excluded} must not stay active`);
    }
    assert.ok(target.module === excludedRouteModuleIds(mapped)[0], `${feature}: target module route must be excluded`);
  }
  assert.throws(() => pilotTestBuild("test-no-unknown"), /unknown pilot test build: test-no-unknown/);
});

test("route catalog and generated registry stay consistent and reject unknown lookups", () => {
  assert.deepEqual(catalogProblems(), []);
  assert.throws(() => moduleRouteSpec("not.a.route" as never), /unknown module route: not\.a\.route/);
  assert.equal(MODULE_ROUTE_CATALOG.length, 10);
  const generated = new Set(APP_REGISTRY);
  const registry = new Set(REGISTRY.map((entry) => entry.id));
  for (const spec of MODULE_ROUTE_CATALOG) {
    assert.ok(generated.has(spec.module), `${spec.module} missing from APP_REGISTRY`);
    assert.ok(registry.has(spec.module), `${spec.module} missing from REGISTRY`);
  }
  // Negative control: every active spec must come from the generated registry
  // and never expose a module that is absent from it.
  for (const profile of ["full", "controller", "agent", "relay", "web-console"]) {
    for (const spec of activeRouteSpecs(selection(profile))) {
      assert.ok(generated.has(spec.module), `${profile}: ${spec.module} is not generated`);
    }
  }
});
