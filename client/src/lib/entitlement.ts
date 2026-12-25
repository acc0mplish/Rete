// Client-side ui.branding entitlement view and default-theme fallback.
//
// The Rust appInfo single source performs the offline token check and reports
// valid/absent/expired state with the PRD fallback reason. This module only
// normalizes that payload for the UI and exposes the theme selection as
// document data attributes; it never cuts sessions, connections or modules.
// Missing or malformed payloads (older backends, base web console) keep the
// base behavior: absent, default theme, entitlement_required.
import type {
  AppEntitlement,
  AppInfo,
  EntitlementFallbackReason,
  EntitlementStateValue,
  EntitlementThemeSelection,
} from "./api.ts";
import type { ModuleMsgKey } from "./module-i18n.ts";

export const DEFAULT_ENTITLEMENT_STATE: EntitlementStateValue = "absent";
export const DEFAULT_THEME_SELECTION: EntitlementThemeSelection = "default";
export const DEFAULT_FALLBACK_REASON: EntitlementFallbackReason = "entitlement_required";
export const DEFAULT_ABSENT_REASON = "no_token";

export interface EntitlementView {
  state: EntitlementStateValue;
  theme: EntitlementThemeSelection;
  fallbackReason: EntitlementFallbackReason | null;
  absentReason: string | null;
  defaultTheme: boolean;
  cutsSession: boolean;
  cutsConnection: boolean;
  cutsOtherModules: boolean;
  /** Localized status line rendered next to the ui.branding paid-product row. */
  statusKey: ModuleMsgKey;
}

export interface ThemeFallbackTarget {
  dataset: {
    entitlementState?: string;
    themeSelection?: string;
    themeFallbackReason?: string;
  };
}

export interface ThemeFallbackProjection {
  theme: EntitlementThemeSelection;
  fallbackReason: EntitlementFallbackReason | null;
  defaultTheme: boolean;
}

export function isEntitlementState(value: unknown): value is EntitlementStateValue {
  return value === "valid" || value === "absent" || value === "expired";
}

/** Frozen M4 mapping from the three-state verdict to branding/default theme. */
export function themeFallbackForState(state: EntitlementStateValue): ThemeFallbackProjection {
  switch (state) {
    case "valid":
      return { theme: "branding", fallbackReason: null, defaultTheme: false };
    case "expired":
      return { theme: "default", fallbackReason: "entitlement_expired", defaultTheme: true };
    case "absent":
      return { theme: "default", fallbackReason: "entitlement_required", defaultTheme: true };
  }
}

function stateStatusKey(state: EntitlementStateValue): ModuleMsgKey {
  switch (state) {
    case "valid":
      return "module.ui_branding.entitlement.valid";
    case "expired":
      return "module.ui_branding.entitlement.expired";
    case "absent":
      return "module.ui_branding.entitlement.absent";
  }
}

function absentReasonFor(state: EntitlementStateValue, raw: AppEntitlement | null | undefined): string | null {
  if (state !== "absent") return null;
  if (typeof raw?.absentReason !== "string") return DEFAULT_ABSENT_REASON;
  const reason = raw.absentReason.trim();
  return reason.length > 0 ? reason : DEFAULT_ABSENT_REASON;
}

/** Normalizes the app-info entitlement payload into the UI/theme view. */
export function entitlementView(app: Partial<AppInfo> | null | undefined): EntitlementView {
  const raw = app?.entitlement;
  const state = raw && isEntitlementState(raw.state) ? raw.state : DEFAULT_ENTITLEMENT_STATE;
  const fallback = themeFallbackForState(state);
  return {
    state,
    theme: fallback.theme,
    fallbackReason: fallback.fallbackReason,
    absentReason: absentReasonFor(state, raw),
    defaultTheme: fallback.defaultTheme,
    // PRD-3 section 10: entitlement results never cut session, connection or
    // other modules. The view mirrors the frozen contract regardless of payload.
    cutsSession: false,
    cutsConnection: false,
    cutsOtherModules: false,
    statusKey: stateStatusKey(state),
  };
}

/** Exposes the theme fallback selection to CSS/UI without changing light/dark. */
export function applyEntitlementThemeFallback(
  view: EntitlementView,
  target: ThemeFallbackTarget | null = typeof document === "undefined" ? null : document.documentElement,
): void {
  if (!target) return;
  target.dataset.entitlementState = view.state;
  target.dataset.themeSelection = view.theme;
  target.dataset.themeFallbackReason = view.fallbackReason ?? "";
}
