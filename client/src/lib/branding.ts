// Build-time white-label branding surface and brand-palette policy.
//
// The Vite config injects `__RETE_BRANDING__` only when a validated
// white-label build setting was supplied. Base builds leave it undefined and
// keep the existing defaults. White-label builds have no runtime token check
// and use the brand settings as defaults (PRD-rest appendix F, decision P2).
// Base builds may receive a branded palette from the shipping entitlement
// config; that palette applies only while the `ui.branding` token verdict is
// valid and must be removed on absent/expired fallback (PRD-3 section 10).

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

declare const __RETE_BRANDING__: Branding | null | undefined;

/** Returns the injected white-label branding, or null for a base build. */
export function branding(): Branding | null {
  return typeof __RETE_BRANDING__ !== "undefined" && __RETE_BRANDING__
    ? __RETE_BRANDING__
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

/** CSS custom properties overridden by an applied brand palette. */
export const BRAND_THEME_CSS_PROPS = [
  "--primary",
  "--primary-hover",
  "--on-primary",
  "--bg",
  "--chrome",
  "--surface",
  "--text",
  "--bad",
  "--ring",
  "--accent-soft",
] as const;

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

export type BrandPaletteEntitlementState = "valid" | "absent" | "expired";

export interface BrandPaletteResolution {
  theme: BrandTheme;
  /** `white-label` is the P2 build licence; `entitlement` is the paid token. */
  source: "white-label" | "entitlement";
}

/**
 * Resolves the brand palette to apply for the current entitlement state.
 *
 * - White-label builds have no runtime token check (P2 build licence): the
 *   embedded brand theme always applies, even when no token exists or an
 *   unrelated token expired.
 * - Base builds apply a palette from the shipping entitlement config only
 *   while the `ui.branding` product token verdict is `valid`; absent/expired
 *   verdicts select the default theme.
 */
export function resolveBrandThemePalette(input: {
  injected: Branding | null;
  appBrandTheme: BrandTheme | null | undefined;
  entitlementState: BrandPaletteEntitlementState;
}): BrandPaletteResolution | null {
  if (input.injected) {
    return { theme: input.injected.theme, source: "white-label" };
  }
  if (input.entitlementState === "valid" && input.appBrandTheme) {
    return { theme: input.appBrandTheme, source: "entitlement" };
  }
  return null;
}

export interface BrandPaletteStyleTarget {
  style: {
    setProperty(name: string, value: string): void;
    removeProperty(name: string): void;
  };
}

/** Applies one brand palette or removes all brand CSS overrides (default theme). */
export function applyBrandThemePalette(
  target: BrandPaletteStyleTarget,
  theme: BrandTheme | null,
  mode: "light" | "dark",
): void {
  if (!theme) {
    for (const name of BRAND_THEME_CSS_PROPS) target.style.removeProperty(name);
    return;
  }
  for (const [name, value] of Object.entries(brandThemeCssVars(theme, mode))) {
    target.style.setProperty(name, value);
  }
}
