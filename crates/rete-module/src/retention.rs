//! M2 `data_retention` policy decisions (PRD-1 section 7).
//!
//! The 61 seed manifests default to `KeepOnDisable`. Disabling a module never
//! clears data unless its declared policy says so; deletion happens through
//! `DeleteOnDisable` or an explicit user action. `KeepDays` keeps the data and
//! reports the deletion deadline; actual removal remains an explicit host
//! sweep or user action.
//!
//! This module is pure: callers perform filesystem work and pass timestamps
//! explicitly so tests are deterministic.

use crate::manifest::{DataRetention, ModuleManifest};

/// Seconds in one day for `KeepDays` deadlines.
pub const SECONDS_PER_DAY: u64 = 86_400;

/// Effective retention behavior when a module is disabled.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum DisableRetention {
    /// Keep the module's data across the disable transition.
    Keep,
    /// Delete the module's data during the disable transition.
    Delete,
    /// Keep the module's data for the given number of days.
    KeepDays(u32),
}

/// Maps a manifest's [`DataRetention`] policy to the disable behavior.
pub const fn disable_retention(manifest: &ModuleManifest) -> DisableRetention {
    match manifest.data_retention {
        DataRetention::KeepOnDisable => DisableRetention::Keep,
        DataRetention::DeleteOnDisable => DisableRetention::Delete,
        DataRetention::KeepDays(days) => DisableRetention::KeepDays(days),
    }
}

/// Returns whether disabling the module alone deletes its data.
pub const fn disable_deletes_data(manifest: &ModuleManifest) -> bool {
    matches!(disable_retention(manifest), DisableRetention::Delete)
}

/// Returns the Unix deletion deadline for `KeepDays`, or `None` for the other
/// policies. `disabled_at` is the Unix time of the disable transition.
pub fn keep_deadline(manifest: &ModuleManifest, disabled_at: u64) -> Option<u64> {
    match disable_retention(manifest) {
        DisableRetention::KeepDays(days) => {
            Some(disabled_at.saturating_add(u64::from(days).saturating_mul(SECONDS_PER_DAY)))
        }
        DisableRetention::Keep | DisableRetention::Delete => None,
    }
}

/// Returns whether a `KeepDays` retention window has expired at `now`.
///
/// Other policies never expire through this helper: `Keep` has no deadline and
/// `Delete` is handled at disable time.
pub fn keep_expired(manifest: &ModuleManifest, disabled_at: u64, now: u64) -> bool {
    keep_deadline(manifest, disabled_at).is_some_and(|deadline| now >= deadline)
}

/// Outcome of an explicit user-initiated deletion request.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum ExplicitDeleteAction {
    /// Delete the module's data regardless of its `data_retention` policy.
    Delete,
}

/// Resolves an explicit user deletion request.
///
/// PRD-1 section 7 permits deletion through `data_retention` policy or an
/// explicit user action; the user action is not blocked by `KeepOnDisable`,
/// `DeleteOnDisable` or `KeepDays`.
pub const fn explicit_user_delete(manifest: &ModuleManifest) -> ExplicitDeleteAction {
    let _ = manifest;
    ExplicitDeleteAction::Delete
}
