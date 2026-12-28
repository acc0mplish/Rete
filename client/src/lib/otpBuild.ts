import { registryEntry } from "../generated/moduleRegistry.ts";

export function otpBuild(
  mode: string | undefined,
  registration: string | undefined,
  platform: string | undefined,
  profile: string | null,
  idleMs: number | null,
  excluded: readonly string[],
): "deny" | "allow" | null {
  if (mode === undefined || mode === "0") {
    if (registration !== undefined) {
      throw new Error("RETE_OTP_REGISTRATION requires RETE_OTP_MODULE=1");
    }
    return null;
  }
  if (mode !== "1") {
    throw new Error("RETE_OTP_MODULE must be 0 or 1 when set");
  }
  if (registration !== undefined && registration !== "deny" && registration !== "allow") {
    throw new Error("RETE_OTP_REGISTRATION must be deny or allow when set");
  }
  if (platform !== "macos" || (profile !== "full" && profile !== "controller")) {
    throw new Error("RETE_OTP_MODULE requires a macOS full or controller build");
  }
  if (typeof idleMs !== "number" || idleMs < 1_000 || idleMs > 86_400_000 || idleMs % 1_000 !== 0) {
    throw new Error("RETE_OTP_MODULE requires an app lock limit in whole seconds from 1 to 86400");
  }
  if (excluded.includes("core.identity") || excluded.includes("core.ui-shell")) {
    throw new Error("RETE_OTP_MODULE requires core.identity and core.ui-shell");
  }

  const identity = registryEntry("core.identity");
  const shell = registryEntry("core.ui-shell");
  if (
    !identity?.defaultEnabled || identity.entitlement !== null ||
    !identity.roles.includes("Controller") || !identity.platforms.controller.includes("Macos") ||
    !shell?.defaultEnabled || shell.entitlement !== null ||
    !shell.roles.includes("Local") || !shell.platforms.local.includes("Macos")
  ) {
    throw new Error("RETE_OTP_MODULE requires default-enabled free macOS identity and UI shell modules");
  }
  return registration ?? "deny";
}
