// Explicit compile-time lazy route/chunk boundary catalog (M0-25).
//
// Every denominator module owns exactly one lazy entry module under
// `client/src/modules/entries/`. The Vite build reads this catalog and emits
// one chunk per active boundary; test builds drop excluded modules before
// Vite sees their dynamic import, so excluded module code and dependencies
// never reach the bundle.
import { APP_REGISTRY, MODULE_COUNT, REGISTRY, type ModuleId } from "../generated/moduleRegistry.ts";

/** The ten modules whose frontend route/chunk boundaries are frozen in M0. */
export const MODULE_ROUTE_DENOMINATOR = [
  "terminal",
  "media.mic",
  "media.camera",
  "files.manager",
  "net.port-forward",
  "session.recording",
  "clipboard.text-image",
  "clipboard.files",
  "app.remote",
  "display.extension",
] as const satisfies readonly ModuleId[];

export type ModuleRouteId = (typeof MODULE_ROUTE_DENOMINATOR)[number];

/** One module lazy route: chunk label plus the entry module basename. */
export interface ModuleRouteSpec {
  readonly module: ModuleRouteId;
  readonly chunk: string;
  readonly entry: string;
}

const ROUTE_SPECS: ModuleRouteSpec[] = [
  { module: "terminal", chunk: "module-terminal", entry: "terminal" },
  { module: "media.mic", chunk: "module-media-mic", entry: "media-mic" },
  { module: "media.camera", chunk: "module-media-camera", entry: "media-camera" },
  { module: "files.manager", chunk: "module-files-manager", entry: "files-manager" },
  { module: "net.port-forward", chunk: "module-net-port-forward", entry: "net-port-forward" },
  { module: "session.recording", chunk: "module-session-recording", entry: "session-recording" },
  { module: "clipboard.text-image", chunk: "module-clipboard-text-image", entry: "clipboard-text-image" },
  { module: "clipboard.files", chunk: "module-clipboard-files", entry: "clipboard-files" },
  { module: "app.remote", chunk: "module-app-remote", entry: "app-remote" },
  { module: "display.extension", chunk: "module-display-extension", entry: "display-extension" },
];

export const MODULE_ROUTE_CATALOG: readonly ModuleRouteSpec[] = Object.freeze(
  ROUTE_SPECS.map((spec) => Object.freeze(spec)),
);

export function moduleRouteSpec(id: ModuleRouteId): ModuleRouteSpec {
  const spec = MODULE_ROUTE_CATALOG.find((item) => item.module === id);
  if (!spec) throw new Error(`unknown module route: ${id}`);
  return spec;
}

/** Checks the catalog against the generated registry without touching the filesystem. */
export function catalogProblems(): string[] {
  const problems: string[] = [];
  if (MODULE_ROUTE_DENOMINATOR.length !== 10) {
    problems.push(`route denominator must have 10 modules, got ${MODULE_ROUTE_DENOMINATOR.length}`);
  }
  const ids = new Set<ModuleId>(REGISTRY.map((manifest) => manifest.id));
  const appIds = new Set<ModuleId>(APP_REGISTRY);
  if (REGISTRY.length !== MODULE_COUNT || APP_REGISTRY.length !== MODULE_COUNT) {
    problems.push(`generated registry count mismatch: ${REGISTRY.length}/${APP_REGISTRY.length} vs ${MODULE_COUNT}`);
  }
  const seenModules = new Set<string>();
  const seenChunks = new Set<string>();
  const seenEntries = new Set<string>();
  for (const spec of MODULE_ROUTE_CATALOG) {
    if (!MODULE_ROUTE_DENOMINATOR.includes(spec.module)) problems.push(`route not in denominator: ${spec.module}`);
    if (!ids.has(spec.module)) problems.push(`route missing from generated REGISTRY: ${spec.module}`);
    if (!appIds.has(spec.module)) problems.push(`route missing from generated APP_REGISTRY: ${spec.module}`);
    if (seenModules.has(spec.module)) problems.push(`duplicate route module: ${spec.module}`);
    if (seenChunks.has(spec.chunk)) problems.push(`duplicate chunk label: ${spec.chunk}`);
    if (seenEntries.has(spec.entry)) problems.push(`duplicate entry file: ${spec.entry}`);
    seenModules.add(spec.module);
    seenChunks.add(spec.chunk);
    seenEntries.add(spec.entry);
  }
  for (const id of MODULE_ROUTE_DENOMINATOR) {
    if (!seenModules.has(id)) problems.push(`denominator module has no route: ${id}`);
  }
  return problems;
}

export function assertRouteCatalogComplete(): void {
  const problems = catalogProblems();
  if (problems.length > 0) throw new Error(`module route catalog is incomplete:\n${problems.join("\n")}`);
}
