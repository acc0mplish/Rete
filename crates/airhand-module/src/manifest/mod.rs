//! Module manifest schema and validation contract (PRD-1 section 7).
//!
//! This module owns the manifest format consumed by the registry generator
//! (M0-03) and seed generator (M0-04). The schema types are frozen by PRD-1
//! section 7; the registry tables and validation rules live in sibling modules.

pub mod catalog;
pub mod seeds;
mod types;
mod validate;

pub use types::*;
pub use validate::*;
