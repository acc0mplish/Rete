// Frozen registry-driven UI registration based on the M0-03 generated registry.
//
// UI routes, settings schema visibility, paid-product display and surfaces are
// all derived from `client/src/generated/moduleRegistry.ts`; dynamic
// registration or reflection is intentionally absent.
import {
  APP_REGISTRY,
  REGISTRY,
  registryEntry,
  type ModuleId,
  type ModuleManifest,
  type SettingsSchema,
  type UiSurface,
} from "../generated/moduleRegistry.ts";
import { MODULE_ROUTE_CATALOG, type ModuleRouteId, type ModuleRouteSpec } from "./route-catalog.ts";

export interface ModuleUiRegistration {
  readonly module: ModuleId;
  readonly manifest: ModuleManifest;
  readonly route: ModuleRouteId | null;
  readonly settingsSchema: SettingsSchema | null;
  readonly surfaces: readonly UiSurface[];
  readonly entitlement: string | null;
  readonly paidProduct: boolean;
}

export interface PaidProductDisplay {
  readonly module: "ui.branding";
  readonly entitlement: string;
  readonly paid: true;
  readonly defaultEnabled: boolean;
  /** PRD-1 section 6: the settings screen shows the paid marker even while disabled. */
  readonly shownWhenDisabled: true;
  readonly freeModules: number;
}

const CATALOG_ROUTE_IDS = new Set<ModuleRouteId>(MODULE_ROUTE_CATALOG.map((spec) => spec.module));

/** Builds a frozen UI registration table and validates route targets against the generated registry. */
export function createModuleUiRegistry(
  registry: readonly ModuleId[] = APP_REGISTRY,
  routeModules: readonly ModuleRouteId[] = MODULE_ROUTE_CATALOG.map((spec) => spec.module),
): readonly ModuleUiRegistration[] {
  const known = new Set<ModuleId>(REGISTRY.map((manifest) => manifest.id));
  const registered = new Set<ModuleId>();
  for (const id of registry) {
    if (!known.has(id)) throw new Error(`UI registration references unknown module: ${id}`);
    if (registered.has(id)) throw new Error(`duplicate UI module registration: ${id}`);
    registered.add(id);
  }
  const activeRoutes = new Set<ModuleRouteId>();
  for (const id of routeModules) {
    if (!known.has(id)) throw new Error(`lazy route references unknown module: ${id}`);
    if (!registered.has(id)) throw new Error(`lazy route module is not in the generated app registry: ${id}`);
    if (!CATALOG_ROUTE_IDS.has(id)) throw new Error(`lazy route has no route catalog entry: ${id}`);
    if (activeRoutes.has(id)) throw new Error(`duplicate lazy route module: ${id}`);
    activeRoutes.add(id);
  }
  return Object.freeze(
    registry.map((id) => {
      const manifest = registryEntry(id);
      const route = CATALOG_ROUTE_IDS.has(id as ModuleRouteId) && activeRoutes.has(id as ModuleRouteId)
        ? (id as ModuleRouteId)
        : null;
      return Object.freeze({
        module: id,
        manifest,
        route,
        settingsSchema: manifest.settingsSchema,
        surfaces: Object.freeze([...manifest.uiSurfaces]),
        entitlement: manifest.entitlement,
        paidProduct: isPaidProduct(manifest),
      });
    }),
  );
}

/** Frozen compile-time UI registry derived from the generated app registry. */
export const MODULE_UI_REGISTRY: readonly ModuleUiRegistration[] = createModuleUiRegistry();

export function moduleUiRegistration(id: ModuleId): ModuleUiRegistration | undefined {
  return MODULE_UI_REGISTRY.find((registration) => registration.module === id);
}

/** Route catalog entries enabled by a generated registry list (defaults to APP_REGISTRY). */
export function lazyModuleRoutes(registry: readonly ModuleId[] = APP_REGISTRY): readonly ModuleRouteSpec[] {
  const known = new Set<ModuleId>(REGISTRY.map((manifest) => manifest.id));
  for (const id of registry) {
    if (!known.has(id)) throw new Error(`lazy route lookup references unknown module: ${id}`);
  }
  const enabled = new Set<ModuleId>(registry);
  return Object.freeze(MODULE_ROUTE_CATALOG.filter((spec) => enabled.has(spec.module)));
}

export function isPaidProduct(manifest: Pick<ModuleManifest, "id" | "entitlement">): boolean {
  return manifest.id === "ui.branding" && manifest.entitlement === "ui.branding";
}

/** Paid-product display boundary: only `ui.branding`, with its entitlement from the generated manifest. */
export function paidProductDisplay(): PaidProductDisplay {
  const manifest = registryEntry("ui.branding");
  if (!isPaidProduct(manifest) || !manifest.entitlement) {
    throw new Error("generated ui.branding manifest is missing its entitlement");
  }
  return Object.freeze({
    module: "ui.branding",
    entitlement: manifest.entitlement,
    paid: true,
    defaultEnabled: manifest.defaultEnabled,
    shownWhenDisabled: true,
    freeModules: REGISTRY.filter((entry) => entry.entitlement === null).length,
  });
}
