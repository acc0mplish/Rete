import type { ModifierMode, Platform } from "./api.ts";
import type { ModuleId } from "../generated/moduleRegistry.ts";
import { moduleUiRegistration } from "../modules/ui-registry.ts";

export const MODIFIER_BUILD_ENABLED = import.meta.env?.VITE_RETE_MODIFIER === "1";

export const MODIFIER_MODES = ["strict", "swap", "hybrid"] as const satisfies readonly ModifierMode[];

export function isModifierMode(value: unknown): value is ModifierMode {
  return value === "strict" || value === "swap" || value === "hybrid";
}

export function modifierModulesAvailable(
  profile: string, platform: "web" | "desktop", excluded: readonly string[],
): boolean {
  if (profile !== "full" && profile !== "controller") return false;
  const owners: readonly ModuleId[] = ["core.controller", platform === "web" ? "console.web" : "core.ui-shell"];
  return owners.every((id) => !excluded.includes(id) && moduleUiRegistration(id)?.manifest.defaultEnabled === true);
}

type DesktopPlatform = Extract<Platform, "mac" | "windows" | "linux">;

export function isModifierHost(platform: Platform | null): platform is DesktopPlatform {
  return platform === "mac" || platform === "windows" || platform === "linux";
}

export function modifierControllerPlatform(
  navigator: Pick<Navigator, "platform" | "userAgent" | "maxTouchPoints"> | undefined,
): DesktopPlatform | null {
  if (!navigator || /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent)) return null;
  const platform = navigator.platform || navigator.userAgent;
  if (/Mac/i.test(platform)) return navigator.maxTouchPoints > 1 ? null : "mac";
  if (/Win/i.test(platform)) return "windows";
  if (/Linux/i.test(platform)) return "linux";
  return null;
}

export function effectiveModifierSwap(
  mode: ModifierMode | undefined, controller: DesktopPlatform | null, host: Platform | null, legacySwap: boolean,
): boolean {
  if (!controller || !isModifierHost(host) || !isModifierMode(mode)) return host === "mac" && legacySwap;
  return mode === "swap" || (mode === "hybrid" && (controller === "mac") !== (host === "mac"));
}
