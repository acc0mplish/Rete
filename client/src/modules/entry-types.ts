// Shared contract for every lazy module route entry.
import type { ComponentType } from "react";
import type { ModuleManifest } from "../generated/moduleRegistry.ts";
import type { ModuleRouteId } from "./route-catalog.ts";

export interface ModuleSurfaceProps {
  readonly manifest?: ModuleManifest;
}

/** Every entry module exports a moduleId and a default surface component. */
export interface ModuleEntryModule {
  readonly moduleId: ModuleRouteId;
  readonly default: ComponentType<ModuleSurfaceProps>;
}
