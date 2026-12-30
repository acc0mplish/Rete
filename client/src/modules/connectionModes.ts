import { isModuleRouteActive } from "./runtime";

export function connectionModeAvailable(mode: string): boolean {
  switch (mode) {
    case "desktop":
    case "viewOnly":
      return true;
    case "extension":
      return isModuleRouteActive("display.extension");
    case "application":
      return isModuleRouteActive("app.remote");
    case "terminal":
      return isModuleRouteActive("terminal");
    default:
      return false;
  }
}
