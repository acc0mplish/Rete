// Build-time white-label branding surface.
//
// The Vite config injects `__AIRHAND_BRANDING__` only when a validated
// white-label build setting was supplied. Base builds leave it undefined and
// keep the existing defaults. White-label builds have no runtime token check
// and use the brand settings as defaults (PRD-rest appendix F).

export interface BrandPalette {
  accent: string;
  background: string;
  foreground: string;
  surface: string;
  onAccent: string;
  danger: string;
}

export interface BrandTheme {
  light: BrandPalette;
  dark: BrandPalette;
}

export interface Branding {
  brandId: string;
  profile: string;
  displayName: string;
  iconAsset: string;
  logoAsset: string | null;
  iconSrc: string | null;
  logoSrc: string | null;
  theme: BrandTheme;
  bundleId: string;
  applicationId: string;
  dataPath: string;
  serviceIdentifier: string;
  virtualDeviceIdentifier: string;
  defaultServer: string;
  updateChannel: string;
  updateAssetName: string;
  updateSigningKeyId: string;
}

declare const __AIRHAND_BRANDING__: Branding | null | undefined;

/** Returns the injected white-label branding, or null for a base build. */
export function branding(): Branding | null {
  return typeof __AIRHAND_BRANDING__ !== "undefined" && __AIRHAND_BRANDING__
    ? __AIRHAND_BRANDING__
    : null;
}

/** Product display name, falling back to the base product name. */
export function brandDisplayName(fallback: string): string {
  return branding()?.displayName ?? fallback;
}

/** Icon source: branded data URL when configured, otherwise the base asset. */
export function brandIconSrc(fallback: string): string {
  return branding()?.iconSrc ?? fallback;
}

/** CSS custom properties overriding the base theme tokens for one mode. */
export function brandThemeCssVars(theme: BrandTheme, mode: "light" | "dark"): Record<string, string> {
  const palette = theme[mode];
  return {
    "--primary": palette.accent,
    "--primary-hover": palette.accent,
    "--on-primary": palette.onAccent,
    "--bg": palette.background,
    "--chrome": palette.background,
    "--surface": palette.surface,
    "--text": palette.foreground,
    "--bad": palette.danger,
    "--ring": `color-mix(in srgb, ${palette.accent} 22%, transparent)`,
    "--accent-soft": `color-mix(in srgb, ${palette.accent} 14%, transparent)`,
  };
}
