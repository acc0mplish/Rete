import type { ModuleId } from "../generated/moduleRegistry";
import { api } from "../lib/api";
import type { HomeToolContext } from "../lib/home-tools";
import { selectedRelay, showGrid, type store } from "../lib/store";
import { BUILD_PROFILE, EXCLUDED_MODULE_IDS } from "../modules/runtime";
import { moduleUiRegistration } from "../modules/ui-registry";

export function moduleEnabled(id: ModuleId): boolean {
  // Pilot exclusions are emitted alongside the base profile by Vite.
  if (BUILD_PROFILE !== "full" && BUILD_PROFILE !== "controller") return false;
  if (EXCLUDED_MODULE_IDS.includes(id) || (id === "core.host" && BUILD_PROFILE === "controller")) return false;
  const manifest = moduleUiRegistration(id)?.manifest;
  if (!manifest?.defaultEnabled) return false;
  const { host, controller, local } = manifest.platforms;
  const platforms = [...host, ...controller, ...local];
  return api.kind === "web"
    ? platforms.includes("Web")
    : platforms.some((platform) => platform !== "Web" && platform !== "Server");
}

export function toolContext(state: ReturnType<typeof store.get>, editing: boolean): HomeToolContext {
  const relay = selectedRelay(state);
  return {
    platform: api.kind,
    enabled: moduleEnabled,
    hasDevices: !!relay?.server && state.devices.some((device) => device.server === relay.server),
    grid: showGrid(state),
    host: !!api.host && !!state.host?.available,
    updates: !!api.updates && !!state.update?.enabled,
    blocked: editing || state.view !== "home" || !!state.confirm || state.draft.busy || state.savingServers,
  };
}
