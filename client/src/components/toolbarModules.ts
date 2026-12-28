import type { ModuleId } from "../generated/moduleRegistry";
import { MODULE_ROUTE_DENOMINATOR } from "../modules/route-catalog";
import { EXCLUDED_MODULE_IDS, isModuleRouteActive } from "../modules/runtime";
import { moduleUiRegistration } from "../modules/ui-registry";

export function toolbarModuleEnabled(id: ModuleId): boolean {
  if (EXCLUDED_MODULE_IDS.includes(id) || moduleUiRegistration(id)?.manifest.defaultEnabled !== true) {
    return false;
  }

  const route = MODULE_ROUTE_DENOMINATOR.find((module) => module === id);
  return route === undefined || isModuleRouteActive(route);
}
