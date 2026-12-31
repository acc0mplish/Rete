export type TailscalePlatform = "mac" | "windows" | "linux" | "other";

export interface TailscaleCapabilities {
  /** Desktop Tailscale device discovery is available (macOS, Windows, Linux). */
  readonly discovery: boolean;
  /** Rete can list, add, and switch Tailscale accounts (macOS desktop only). */
  readonly accounts: boolean;
  /** Rete can show read-only Tailscale status (Windows and Linux desktop only). */
  readonly platformStatus: boolean;
  readonly platform: TailscalePlatform;
}

export interface TailscaleCapabilityInput {
  desktopBuild: boolean;
  apiKind: string;
  platform: string;
  hasLookup: boolean;
}

/** Match the existing platform strings without treating an unknown OS as Linux. */
export function tailscalePlatform(platform: unknown): TailscalePlatform {
  if (typeof platform !== "string") return "other";
  if (/Mac/.test(platform)) return "mac";
  if (/Win/.test(platform)) return "windows";
  if (/Linux/.test(platform)) return "linux";
  return "other";
}

/**
 * Single fail-closed capability matrix for Tailscale UI.
 * Missing or malformed inputs never grant a capability.
 */
export function tailscaleCapabilities(input?: Partial<TailscaleCapabilityInput>): TailscaleCapabilities {
  const platform = tailscalePlatform(input?.platform);
  const discovery = input?.desktopBuild === true
    && input.apiKind === "desktop"
    && input.hasLookup === true
    && platform !== "other";
  return Object.freeze({
    discovery,
    accounts: discovery && platform === "mac",
    platformStatus: discovery && (platform === "windows" || platform === "linux"),
    platform,
  });
}
