//! Shared test helper modules.
//!
//! Manifest helpers live in [`manifest`] and identity fixtures live in
//! [`identity`]; both are re-exported here so tests keep using
//! `common::{valid_manifest, assert_rule}` and identity helper names.

pub mod identity;
pub mod manifest;

pub use identity::*;
pub use manifest::{assert_rule, valid_manifest};
