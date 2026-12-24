// Type declarations for the Vite-generated module route table (M0-25).
declare module "virtual:airhand-module-routes" {
  import type { ModuleId } from "../generated/moduleRegistry.ts";
  import type { ModuleEntryModule } from "./entry-types.ts";
  import type { ModuleRouteId } from "./route-catalog.ts";

  export interface ActiveModuleRoute {
    readonly module: ModuleRouteId;
    readonly chunk: string;
    readonly entry: string;
    readonly load: () => Promise<ModuleEntryModule>;
  }

  export const BUILD_PROFILE: string;
  export const EXCLUDED_MODULE_IDS: readonly ModuleId[];
  export const ACTIVE_MODULE_ROUTES: readonly ActiveModuleRoute[];
}

// M0-20: the worker imports the controller microphone encoder through this
// virtual boundary. Test builds excluding `media.mic` resolve a no-op stub so
// no mic-only encoder code reaches the bundle.
declare module "virtual:airhand-mic-encoder" {
  export class MicEncoder {
    constructor(out: (packet: Uint8Array) => void);
    setPort(port: MessagePort | null): void;
  }
}
