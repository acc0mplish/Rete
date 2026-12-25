//! M4 adapter for `ui.branding` product tokens and white-label builds.
//!
//! The pure schema, canonical CBOR token format, verification rules and
//! white-label validation live in `airhand-module::entitlement`. This crate
//! adds the impure parts:
//!
//! * [`crypto`]: real SHA-256/Ed25519 implementation of the core port;
//! * [`signer`]: local `ui.branding` token signer helper;
//! * [`token_file`]: offline token file verification (no phone-home);
//! * [`white_label`]: strict single-document JSON loader and local asset
//!   reader;
//! * [`hex`]: hex helpers used by the local tool.
//!
//! The `airhand-entitlement-tool` binary exposes `key-id`, `sign` and
//! `verify` subcommands for local fixture issuance and verification.

#![forbid(unsafe_code)]
#![warn(missing_docs)]

pub mod crypto;
pub mod hex;
pub mod signer;
pub mod token_file;
pub mod white_label;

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
