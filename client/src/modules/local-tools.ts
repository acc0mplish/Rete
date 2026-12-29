import { useCallback, useSyncExternalStore } from "react";
import { BUILD_PROFILE, EXCLUDED_MODULE_IDS } from "virtual:rete-module-routes";
import type { ModuleId } from "../generated/moduleRegistry";
import { api } from "../lib/api";
import { localToolPreferences, type LocalTool } from "../lib/local-tool-preferences";
import { OS } from "../lib/platform";
import { store } from "../lib/store";
import { moduleUiRegistration } from "./ui-registry";

declare const __RETE_APP_LOCK_MS__: unknown;
declare const __RETE_MANAGED_QUALITY__: unknown;
declare const __RETE_BRANDING__: unknown;
declare const __RETE_OTP_POLICY__: unknown;

function ownerEnabled(id: ModuleId): boolean {
  return !EXCLUDED_MODULE_IDS.includes(id) && moduleUiRegistration(id)?.manifest.defaultEnabled === true;
}

function interactiveOwnerEnabled(): boolean {
  if (api.kind === "web") return ownerEnabled("console.web");
  return import.meta.env.RETE_DESKTOP && api.kind === "desktop" && ownerEnabled("core.ui-shell");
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

  switch (tool) {
    case "ui.minimap":
      return import.meta.env.VITE_RETE_MINIMAP === "1" && interactiveOwnerEnabled();
    case "ui.power-state":
      return import.meta.env.VITE_RETE_LOCAL_POWER === "1" && interactiveOwnerEnabled();
    case "ui.history":
      return import.meta.env.VITE_RETE_LOCAL_HISTORY === "1" && interactiveOwnerEnabled();
    case "ui.workspace":
      return import.meta.env.VITE_RETE_WORKSPACE_LAYOUT === "1" && interactiveOwnerEnabled();
    case "ui.snippets":
      return import.meta.env.VITE_RETE_LOCAL_SNIPPETS === "1" && interactiveOwnerEnabled();
    case "ui.backup":
      return import.meta.env.VITE_RETE_BACKUP === "1"
        && import.meta.env.RETE_DESKTOP === true
        && api.kind === "desktop"
        && ownerEnabled("core.ui-shell")
        && ownerEnabled("core.controller")
        && (typeof __RETE_APP_LOCK_MS__ === "undefined" || __RETE_APP_LOCK_MS__ === null)
        && (typeof __RETE_MANAGED_QUALITY__ === "undefined" || __RETE_MANAGED_QUALITY__ === null)
        && (typeof __RETE_BRANDING__ === "undefined" || __RETE_BRANDING__ === null)
        && (typeof __RETE_OTP_POLICY__ === "undefined" || __RETE_OTP_POLICY__ === null)
        && store.get().app?.brandId === null
        && typeof globalThis.crypto?.getRandomValues === "function"
        && typeof globalThis.crypto.subtle?.digest === "function"
        && typeof globalThis.crypto.subtle.importKey === "function"
        && typeof globalThis.crypto.subtle.deriveKey === "function"
        && typeof globalThis.crypto.subtle.encrypt === "function"
        && typeof globalThis.crypto.subtle.decrypt === "function";
    case "ui.keys":
      return import.meta.env.RETE_DESKTOP
        && import.meta.env.VITE_RETE_KEYS === "1"
        && api.kind === "desktop"
        && OS === "win"
        && ownerEnabled("core.ui-shell")
        && ownerEnabled("core.controller");
    default:
      return false;
  }
}

export function localToolEnabled(tool: LocalTool): boolean {
  return localToolAvailable(tool) && localToolPreferences().get(tool);
}

export function useLocalToolEnabled(tool: LocalTool): boolean {
  const available = localToolAvailable(tool);
  const subscribe = useCallback((listener: () => void) => {
    if (available) return localToolPreferences().subscribe(listener);
    return () => {};
  }, [available]);
  const getSnapshot = useCallback(() => available && localToolPreferences().get(tool), [available, tool]);
  const getServerSnapshot = useCallback(
    () => available && (tool === "ui.home" || tool === "ui.keys" || tool === "ui.palette"),
    [available, tool],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
}
