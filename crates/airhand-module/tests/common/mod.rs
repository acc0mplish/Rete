//! Shared test helper modules.
//!
//! Manifest helpers live in [`manifest`] and are re-exported here so tests
//! keep using `common::{valid_manifest, assert_rule}`. Other test groups can
//! add sibling modules (for example identity helpers) without merging into
//! the manifest helper file.

pub mod manifest;

pub use manifest::{assert_rule, valid_manifest};
