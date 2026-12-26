//! M4 product entitlement (`ui.branding` only), theme fallback and
//! white-label build settings (PRD-3 section 10, PRD-rest appendix F).
//!
//! This module is the pure, dependency-free side of M4:
//!
//! * [`token`]: canonical CBOR product token format, `rete-entitlement-v1`
//!   signing input (legacy `airhand-entitlement-v1` dual-accepted) and offline
//!   verification through [`IdentityCrypto`];
//! * [`white_label`]: single-source white-label build configuration schema,
//!   validation, app-info display data and P8 branding surface;
//! * [`update`]: per-brand update signing key separation and update asset
//!   binding;
//! * [`resolve_theme_fallback`]: mapping the three-state entitlement verdict
//!   to branding/default theme without cutting sessions, connections or other
//!   modules;
//! * [`hooks`]: mapping an expired verdict and manifest `lifecycle_hooks` to
//!   `OnEntitlementExpire` hook invocations.
//!
//! File IO, Ed25519 signing and `rete-entitlement-v1` key handling live in
//! the `rete-entitlement` adapter crate. This crate never links a hash or
//! signature implementation (`scripts/check-deps.py` keeps the dependency
//! allowlist empty).
//!
//! [`IdentityCrypto`]: crate::identity::IdentityCrypto

pub mod build_identity;
pub mod hooks;
pub mod token;
pub mod update;
pub mod white_label;

pub use build_identity::{
    BUILD_IDENTITY_SCHEMA_VERSION, BuildIdentityConfig, BuildIdentityError, BuildIdentityRule,
};
pub use hooks::{EntitlementHookDispatch, HookInvocation, dispatch_entitlement_expire};
pub use token::{
    AbsentReason, ENTITLEMENT_SIGNATURE_DOMAIN, EntitlementVerdict, EntitlementVerifyContext,
    LEGACY_ENTITLEMENT_SIGNATURE_DOMAIN, ProductToken, ProductTokenDraft, TOKEN_ARRAY_LEN,
    TOKEN_BODY_ARRAY_LEN, TokenError, TokenTarget, TrustedIssuer, verify_token,
};
pub use update::{
    BrandUpdateError, BrandUpdateKey, BrandUpdateTrust, UpdateArtifact, accept_brand_update,
};
pub use white_label::{
    AppInfo, BASE_APPLICATION_ID, BASE_BUNDLE_ID, BASE_DATA_PATH, BASE_DISPLAY_NAME,
    BASE_SERVICE_IDENTIFIER, BASE_VIRTUAL_DEVICE_IDENTIFIER, BrandTheme, MANUFACTURER,
    MIT_COPYRIGHT, MIT_LICENSE_NOTICE, PLACEHOLDER_BRAND, PLACEHOLDER_PROFILE, PLACEHOLDER_TARGET,
    PLACEHOLDER_VERSION, RESERVED_BRAND_IDS, ThemeBundle, ThemePalette, WHITE_LABEL_SCHEMA_VERSION,
    WhiteLabelConfig, WhiteLabelError, WhiteLabelRule, brand_id_is_valid,
};

use crate::decision::{EntitlementEffect, EntitlementState, entitlement_effect};
use crate::reason::ReasonCode;

/// Theme selected after applying the `ui.branding` entitlement verdict.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum ThemeSelection {
    /// `ui.branding` is valid: apply the configured branding theme.
    Branding,
    /// No valid token: use the default theme.
    Default,
}

/// Result of resolving the theme from the entitlement verdict.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct ThemeFallback {
    /// Theme selected for the app UI.
    pub selection: ThemeSelection,
    /// Reason code reported for a rejected branding theme, if any.
    pub reason: Option<ReasonCode>,
    /// Frozen side effects: default theme only, never a session/connection cut.
    pub effect: EntitlementEffect,
}

/// Maps the three-state entitlement verdict to branding or the default theme.
///
/// Absent and expired verdicts fall back to the default theme with
/// `entitlement_required` / `entitlement_expired`. A rejected entitlement
/// never cuts the session, the connection or other modules (PRD-3 section
/// 10, `decision::entitlement_effect`).
pub const fn resolve_theme_fallback(state: EntitlementState) -> ThemeFallback {
    let effect = entitlement_effect(state);
    match state {
        EntitlementState::Valid => ThemeFallback {
            selection: ThemeSelection::Branding,
            reason: None,
            effect,
        },
        EntitlementState::Absent => ThemeFallback {
            selection: ThemeSelection::Default,
            reason: Some(ReasonCode::EntitlementRequired),
            effect,
        },
        EntitlementState::Expired => ThemeFallback {
            selection: ThemeSelection::Default,
            reason: Some(ReasonCode::EntitlementExpired),
            effect,
        },
    }
}
