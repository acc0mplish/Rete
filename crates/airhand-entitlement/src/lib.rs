//! M4 adapter for `ui.branding` product tokens and white-label builds.
//!
//! The pure schema, canonical CBOR token format, verification rules and
//! white-label validation live in `airhand-module::entitlement`. This crate
//! adds the impure parts:
//!
//! * [`crypto`]: real SHA-256/Ed25519 implementation of the core port;
//! * [`signer`]: local `ui.branding` token signer helper;
//! * [`token_file`]: offline token file verification (no phone-home);
//! * [`build_identity`]: strict single-document JSON loader for the base
//!   desktop build identity;
//! * [`build_identity_build`]: Tauri override and Rust constant generation
//!   for the base desktop build identity;
//! * [`white_label`]: strict single-document JSON loader and local asset
//!   reader;
//! * [`white_label_build`]: build-time plan, Tauri override, asset copying
//!   and Rust constant generation for white-label builds;
//! * [`hex`]: hex helpers used by the local tool.
//!
//! The `airhand-entitlement-tool` binary exposes `key-id`, `sign` and
//! `verify` subcommands for local fixture issuance and verification.
//! `airhand-white-label-build` emits the build artifacts for one optional
//! white-label build setting. `airhand-build-identity` validates the base
//! desktop build identity and emits its Tauri override.

#![forbid(unsafe_code)]
#![warn(missing_docs)]

pub mod build_identity;
pub mod build_identity_build;
pub mod crypto;
pub mod hex;
pub mod signer;
pub mod token_file;
pub mod white_label;
pub mod white_label_build;

pub use build_identity::{
    MAX_BUILD_IDENTITY_BYTES, BuildIdentityLoadError, load_build_identity_config,
    parse_build_identity_config_json,
};
pub use build_identity_build::{
    BASE_PROFILES, BuildIdentityBuildError, BuildIdentityTauriOverride, base_tauri_config_override,
    legacy_base_asset_template, merge_base_tauri_config_json, render_base_asset_name,
    render_base_asset_names, render_base_identity_constants, resolve_base_profile_from_features,
};
pub use crypto::Ed25519Crypto;
pub use signer::TokenSigner;
pub use token_file::{
    MAX_TOKEN_FILE_BYTES, TokenFileError, VerifiedEntitlement, verify_token_file,
    verify_token_file_with_crypto,
};
pub use white_label::{
    MAX_BUILD_SETTING_BYTES, WhiteLabelLoadError, load_local_asset, load_white_label_config,
    parse_white_label_config_json,
};
pub use white_label_build::{
    MAX_BRAND_ASSET_BYTES, PlanAssets, PlanPalette, PlanTheme, TauriConfigOverride,
    WhiteLabelBuildError, WhiteLabelBuildPlan, emit_build_setting, merge_tauri_config_json,
    render_rust_constants, resolve_build_path, tauri_config_override, validate_build_assets,
};
