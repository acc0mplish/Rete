// M0-25: registry-driven lazy route/product-display registration based on the
// M0-03 generated moduleRegistry.ts bindings.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  APP_REGISTRY,
  MODULE_COUNT,
  REGISTRY,
  registryEntry,
  type ModuleId,
} from "../src/generated/moduleRegistry.ts";
import {
  MODULE_ROUTE_CATALOG,
  MODULE_ROUTE_DENOMINATOR,
} from "../src/modules/route-catalog.ts";
import {
  MODULE_UI_REGISTRY,
  createModuleUiRegistry,
  isPaidProduct,
  lazyModuleRoutes,
  moduleUiRegistration,
  paidProductDisplay,
} from "../src/modules/ui-registry.ts";

test("the generated registry is the single source for UI registration", () => {
  assert.equal(REGISTRY.length, MODULE_COUNT);
  assert.equal(APP_REGISTRY.length, MODULE_COUNT);
  assert.equal(new Set(REGISTRY.map((m) => m.id)).size, MODULE_COUNT);
  assert.equal(new Set(APP_REGISTRY).size, MODULE_COUNT);
  assert.equal(MODULE_UI_REGISTRY.length, MODULE_COUNT);
  assert.ok(Object.isFrozen(MODULE_UI_REGISTRY));
  for (const registration of MODULE_UI_REGISTRY) {
    assert.ok(Object.isFrozen(registration));
    const manifest = registryEntry(registration.module);
    assert.equal(registration.manifest, manifest);
    assert.equal(registration.manifest.id, registration.module);
    assert.equal(registration.settingsSchema, manifest.settingsSchema);
    assert.deepEqual([...registration.surfaces], [...manifest.uiSurfaces]);
    assert.equal(registration.entitlement, manifest.entitlement);
    assert.equal(registration.paidProduct, manifest.id === "ui.branding" && manifest.entitlement !== null);
  }
});

test("lazy route registration is frozen and follows the generated app registry", () => {
  const routed = MODULE_UI_REGISTRY.filter((registration) => registration.route !== null);
  assert.equal(routed.length, 10);
  assert.deepEqual(new Set(routed.map((registration) => registration.route)), new Set(MODULE_ROUTE_DENOMINATOR));
  for (const registration of routed) {
    assert.ok(APP_REGISTRY.includes(registration.module));
    assert.ok(MODULE_ROUTE_CATALOG.some((spec) => spec.module === registration.route));
  }
  assert.equal(moduleUiRegistration("terminal")?.route, "terminal");
  assert.equal(moduleUiRegistration("media.mic")?.route, "media.mic");
  assert.equal(moduleUiRegistration("ui.branding")?.route, null);
  assert.equal(moduleUiRegistration("core.proto")?.route, null);

  const all = lazyModuleRoutes();
  assert.equal(all.length, 10);
  assert.ok(Object.isFrozen(all));
  assert.deepEqual(lazyModuleRoutes(["terminal", "ui.branding"]).map((spec) => spec.module), ["terminal"]);
  assert.deepEqual(lazyModuleRoutes([]), []);
  assert.throws(() => lazyModuleRoutes(["not.a.module" as ModuleId]));
});

test("UI registration rejects inconsistent generated-registry inputs", () => {
  assert.throws(() => createModuleUiRegistry(["terminal", "terminal"] as ModuleId[], ["terminal"]), /duplicate/);
  assert.throws(() => createModuleUiRegistry(["not.a.module" as ModuleId], []), /unknown module/);
  assert.throws(() => createModuleUiRegistry(["terminal"], ["media.mic"]), /not in the generated app registry/);
  assert.throws(() => createModuleUiRegistry(["core.proto"], ["core.proto" as never]), /no route catalog entry/);
  const subset = createModuleUiRegistry(["terminal", "ui.branding"], ["terminal"]);
  assert.equal(subset.length, 2);
  assert.equal(subset.find((r) => r.module === "terminal")?.route, "terminal");
  assert.equal(subset.find((r) => r.module === "ui.branding")?.route, null);
  assert.equal(subset.find((r) => r.module === "ui.branding")?.paidProduct, true);
  assert.ok(Object.isFrozen(subset));
});

test("paid product display boundary is only ui.branding and stays visible while disabled", () => {
  const paid = paidProductDisplay();
  assert.equal(paid.module, "ui.branding");
  assert.equal(paid.entitlement, "ui.branding");
  assert.equal(paid.paid, true);
  assert.equal(paid.defaultEnabled, false);
  assert.equal(paid.shownWhenDisabled, true);
  assert.equal(paid.freeModules, 60);
  assert.ok(Object.isFrozen(paid));

  const paidIds: string[] = [];
  for (const manifest of REGISTRY) {
    if (isPaidProduct(manifest)) paidIds.push(manifest.id);
    if (manifest.id === "ui.branding") {
      assert.equal(manifest.entitlement, "ui.branding");
      assert.equal(manifest.defaultEnabled, false);
      assert.deepEqual(manifest.roles, ["Local"]);
    } else {
      assert.equal(manifest.entitlement, null, `${manifest.id} must be free`);
      assert.equal(isPaidProduct(manifest), false);
    }
  }
  assert.deepEqual(paidIds, ["ui.branding"]);
  assert.equal(REGISTRY.filter((manifest) => manifest.entitlement !== null).length, 1);
  assert.equal(moduleUiRegistration("ui.branding")?.paidProduct, true);
  assert.equal(moduleUiRegistration("ui.branding")?.entitlement, "ui.branding");
});
