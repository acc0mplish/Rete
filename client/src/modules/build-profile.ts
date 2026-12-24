// Pure build-profile selection for the Vite build (M0-25).
//
// Cargo feature names owned by M0-17 map onto frontend module exclusions here.
// The default full build includes all ten lazy route boundaries; test builds
// drop the excluded module before Vite emits its dynamic import.
import { APP_REGISTRY, type ModuleId } from "../generated/moduleRegistry.ts";
import { MODULE_ROUTE_CATALOG, MODULE_ROUTE_DENOMINATOR, type ModuleRouteId } from "./route-catalog.ts";

export interface BuildProfileSelection {
  readonly profile: string | null;
  readonly features: readonly string[];
  readonly excludeModules: readonly string[];
}

const FEATURE_EXCLUSIONS: Readonly<Record<string, ModuleId>> = Object.freeze({
  "test-no-terminal": "terminal",
  "test-no-mic": "media.mic",
});

function splitList(value: string | undefined): string[] {
  return (value ?? "").split(/[,\s]+/).map((item) => item.trim()).filter(Boolean);
}

export function parseBuildSelection(env: Readonly<Record<string, string | undefined>>): BuildProfileSelection {
  const features = [
    ...splitList(env.AIRHAND_FEATURES),
    ...(["1", "true", "yes"].includes((env.AIRHAND_TEST_NO_TERMINAL ?? "").toLowerCase()) ? ["test-no-terminal"] : []),
    ...(["1", "true", "yes"].includes((env.AIRHAND_TEST_NO_MIC ?? "").toLowerCase()) ? ["test-no-mic"] : []),
  ];
  return Object.freeze({
    profile: env.AIRHAND_PROFILE ?? env.AIRHAND_BUILD_PROFILE ?? "full",
    features: Object.freeze([...new Set(features)]),
    excludeModules: Object.freeze(splitList(env.AIRHAND_EXCLUDE_MODULES)),
  });
}

export function excludedModuleIds(selection: BuildProfileSelection): readonly ModuleId[] {
  const known = new Set<string>(MODULE_ROUTE_DENOMINATOR);
  const excluded = new Set<ModuleId>();
  for (const feature of selection.features) {
    const module = FEATURE_EXCLUSIONS[feature];
    if (module) excluded.add(module);
  }
  for (const id of selection.excludeModules) {
    if (!known.has(id)) throw new Error(`unknown AIRHAND_EXCLUDE_MODULES entry: ${id}`);
    excluded.add(id as ModuleRouteId);
  }
  return Object.freeze([...excluded].sort());
}

export function excludedRouteModuleIds(selection: BuildProfileSelection): readonly ModuleRouteId[] {
  const routeIds = new Set<string>(MODULE_ROUTE_CATALOG.map((spec) => spec.module));
  return Object.freeze(excludedModuleIds(selection).filter((id): id is ModuleRouteId => routeIds.has(id)));
}

export function activeRouteSpecs(selection: BuildProfileSelection) {
  const excluded = new Set<ModuleRouteId>(excludedRouteModuleIds(selection));
  const generated = new Set<ModuleId>(APP_REGISTRY);
  return Object.freeze(
    MODULE_ROUTE_CATALOG.filter((spec) => generated.has(spec.module) && !excluded.has(spec.module)),
  );
}
