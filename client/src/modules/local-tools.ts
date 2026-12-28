import { useCallback, useSyncExternalStore } from "react";
import { BUILD_PROFILE, EXCLUDED_MODULE_IDS } from "virtual:rete-module-routes";
import type { ModuleId } from "../generated/moduleRegistry";
import { api } from "../lib/api";
import { localToolPreferences, type LocalTool } from "../lib/local-tool-preferences";
import { OS } from "../lib/platform";
import { moduleUiRegistration } from "./ui-registry";

function ownerEnabled(id: ModuleId): boolean {
  return !EXCLUDED_MODULE_IDS.includes(id) && moduleUiRegistration(id)?.manifest.defaultEnabled === true;
}

export function localToolAvailable(tool: LocalTool): boolean {
  if (BUILD_PROFILE !== "full" && BUILD_PROFILE !== "controller") return false;

  if (tool === "ui.palette") {
    return import.meta.env.VITE_RETE_PALETTE === "1"
      && ownerEnabled(api.kind === "web" ? "console.web" : "core.ui-shell");
  }

  if (tool === "ui.home") {
    return import.meta.env.VITE_RETE_HOME === "1"
      && ownerEnabled(api.kind === "web" ? "console.web" : "core.ui-shell");
  }

  return import.meta.env.RETE_DESKTOP
    && import.meta.env.VITE_RETE_KEYS === "1"
    && api.kind === "desktop"
    && OS === "win"
    && ownerEnabled("core.ui-shell")
    && ownerEnabled("core.controller");
}

export function localToolEnabled(tool: LocalTool): boolean {
  return localToolAvailable(tool) && localToolPreferences().get(tool);
}

export const useLocalToolEnabled = import.meta.env.VITE_RETE_HOME === "1"
  || import.meta.env.VITE_RETE_PALETTE === "1"
  || (import.meta.env.RETE_DESKTOP && import.meta.env.VITE_RETE_KEYS === "1")
  ? function useEnabledLocalTool(tool: LocalTool): boolean {
      const available = localToolAvailable(tool);
      const subscribe = useCallback((listener: () => void) => {
        if (available) return localToolPreferences().subscribe(listener);
        return () => {};
      }, [available]);
      const getSnapshot = useCallback(() => available && localToolPreferences().get(tool), [available, tool]);
      return useSyncExternalStore(subscribe, getSnapshot, () => available);
    }
  : (_tool: LocalTool): boolean => false;
