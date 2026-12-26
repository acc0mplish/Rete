// Pure build-profile selection for the Vite build (M0-25/M0-20, M0-19 profile filtering).
//
// Cargo feature names owned by M0-17 map onto frontend module exclusions here.
// The mapping is finalized by the M0-20 target list in `pilot-targets.json`,
// so the M0-17 harness and the M0-25 chunk boundaries read one target list.
// Profile selection (full/controller/agent/...) filters the lazy route
// boundaries to the modules included by the frozen M0-17 profile seed; test
// builds additionally drop the pilot-excluded module before Vite emits its
// dynamic import.
import { APP_REGISTRY, type ModuleId } from "../generated/moduleRegistry.ts";
import { MODULE_ROUTE_CATALOG, MODULE_ROUTE_DENOMINATOR, type ModuleRouteId } from "./route-catalog.ts";
import pilotTargets from "./pilot-targets.json" with { type: "json" };

export interface BuildProfileSelection {
  readonly profile: string | null;
  readonly features: readonly string[];
  readonly excludeModules: readonly string[];
}

export interface PilotExclusiveTargets {
  readonly chunks: readonly string[];
  readonly module_entries: readonly string[];
  readonly code_paths: readonly string[];
  readonly actions: readonly string[];
  readonly commands: readonly string[];
  readonly config_keys: readonly string[];
  readonly strings: readonly string[];
  readonly file_patterns?: readonly string[];
  readonly permissions: readonly string[];
}

export interface PilotSharedTargets {
  readonly modules: readonly string[];
  readonly artifacts: readonly string[];
  readonly dependencies: readonly string[];
  readonly permissions?: readonly { readonly permission: string; readonly shared_with: readonly string[] }[];
}

export interface PilotTestBuildTarget {
  readonly module: ModuleId;
  readonly roles: readonly string[];
  readonly excluded_units: readonly (readonly [string, string])[];
  readonly cargo: {
    readonly workspace: string;
    readonly no_default_features: boolean;
    readonly features: readonly string[];
  };
  readonly frontend: {
    readonly env: string;
    readonly features: readonly string[];
    readonly excluded_route_modules: readonly ModuleRouteId[];
  };
  readonly exclusive: PilotExclusiveTargets;
  readonly m1_deferred: {
    readonly commands: readonly string[];
    readonly config_keys: readonly string[];
    readonly reason: string;
  };
  readonly shared_retained: PilotSharedTargets;
}

export const PILOT_TEST_BUILDS: Readonly<Record<string, PilotTestBuildTarget>> = Object.freeze(
  pilotTargets.test_builds as unknown as Record<string, PilotTestBuildTarget>,
);

const FEATURE_EXCLUSIONS: Readonly<Record<string, ModuleId>> = Object.freeze(
  Object.fromEntries(
    Object.entries(PILOT_TEST_BUILDS).map(([feature, target]) => [feature, target.module]),
  ) as Record<string, ModuleId>,
);

// Frozen M1 profile route boundaries (M0-17 profile seed + PRD-1 new-module
// entry table). Pre-entry routes whose entry stage is after M1
// (files.manager, net.port-forward, session.recording) are not emitted by a
// profile build, so excluded modules cannot leak into the Vite bundle.
const PROFILE_ROUTE_MODULES: Readonly<Record<string, readonly ModuleRouteId[]>> = Object.freeze({
  full: Object.freeze([
    "terminal",
    "media.mic",
    "media.camera",
    "clipboard.text-image",
    "clipboard.files",
    "app.remote",
    "display.extension",
  ] as const),
  controller: Object.freeze([
    "terminal",
    "media.mic",
    "media.camera",
    "clipboard.text-image",
    "clipboard.files",
    "app.remote",
    "display.extension",
  ] as const),
  agent: Object.freeze(["terminal"] as const),
  relay: Object.freeze([] as const),
  "web-console": Object.freeze([
    "terminal",
    "media.mic",
    "media.camera",
    "clipboard.text-image",
    "clipboard.files",
    "app.remote",
    "display.extension",
  ] as const),
});

// Profile-specific lazy route entry overrides. The agent profile is headless:
// it keeps the terminal route boundary required by the agent seed, but uses a
// lightweight entry so controller/host UI modules outside the seed are not
// pulled into the agent bundle. Full/controller/test builds keep the catalog
// entries unchanged.
const PROFILE_ROUTE_ENTRIES: Readonly<Record<string, Readonly<Record<string, string>>>> = Object.freeze({
  agent: Object.freeze({ terminal: "terminal-agent" }),
});

function routeEntryFor(profile: string, module: ModuleRouteId, entry: string): string {
  const overrides = PROFILE_ROUTE_ENTRIES[profile];
  return overrides && overrides[module] ? overrides[module] : entry;
}

function splitList(value: string | undefined): string[] {
  return (value ?? "").split(/[,\s]+/).map((item) => item.trim()).filter(Boolean);
}

/** Reads a build environment value by suffix, preferring RETE_ over legacy AIRHAND_. */
export function readBuildEnv(
  env: Readonly<Record<string, string | undefined>>,
  suffix: string,
): string | undefined {
  for (const prefix of ["RETE_", "AIRHAND_"]) {
    const raw = env[`${prefix}${suffix}`];
    if (raw === undefined || raw === null) continue;
    const value = String(raw);
    if (value.trim() !== "") return value;
  }
  return undefined;
}

export function parseBuildSelection(env: Readonly<Record<string, string | undefined>>): BuildProfileSelection {
  const features = [
    ...splitList(readBuildEnv(env, "FEATURES")),
    ...(["1", "true", "yes"].includes((readBuildEnv(env, "TEST_NO_TERMINAL") ?? "").toLowerCase()) ? ["test-no-terminal"] : []),
    ...(["1", "true", "yes"].includes((readBuildEnv(env, "TEST_NO_MIC") ?? "").toLowerCase()) ? ["test-no-mic"] : []),
  ];
  return Object.freeze({
    profile: readBuildEnv(env, "PROFILE") ?? readBuildEnv(env, "BUILD_PROFILE") ?? "full",
    features: Object.freeze([...new Set(features)]),
    excludeModules: Object.freeze(splitList(readBuildEnv(env, "EXCLUDE_MODULES"))),
  });
}

export function profileRouteModuleIds(selection: BuildProfileSelection): readonly ModuleRouteId[] {
  const allowed = PROFILE_ROUTE_MODULES[selection.profile ?? "full"];
  if (!allowed) throw new Error(`unknown build profile: ${selection.profile}`);
  return allowed;
}

export function excludedModuleIds(selection: BuildProfileSelection): readonly ModuleId[] {
  const known = new Set<string>(MODULE_ROUTE_DENOMINATOR);
  const excluded = new Set<ModuleId>();
  for (const feature of selection.features) {
    const module = FEATURE_EXCLUSIONS[feature];
    if (module) excluded.add(module);
  }
  for (const id of selection.excludeModules) {
    if (!known.has(id)) throw new Error(`unknown RETE_EXCLUDE_MODULES entry: ${id}`);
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
  const profileAllowed = new Set<ModuleRouteId>(profileRouteModuleIds(selection));
  const generated = new Set<ModuleId>(APP_REGISTRY);
  const profile = selection.profile ?? "full";
  return Object.freeze(
    MODULE_ROUTE_CATALOG.filter((spec) =>
      generated.has(spec.module) && profileAllowed.has(spec.module) && !excluded.has(spec.module),
    ).map((spec) =>
      Object.freeze({ ...spec, entry: routeEntryFor(profile, spec.module, spec.entry) }),
    ),
  );
}

/** Pilot test-build target by Cargo feature name (`test-no-terminal`, `test-no-mic`). */
export function pilotTestBuild(feature: string): PilotTestBuildTarget {
  const target = PILOT_TEST_BUILDS[feature];
  if (!target) throw new Error(`unknown pilot test build: ${feature}`);
  return target;
}
