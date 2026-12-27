//! M2 settings/data migration and downgrade planning (PRD-1 section 7).
//!
//! The manifest schema carries `settings_version`, `data_version` and a single
//! [`MigrationRef`] whose `to` is the current revision
//! (`max(settings_version, data_version)`). This module is the pure decision
//! layer consumed by the host module loader:
//!
//! * a fresh module initializes at the manifest revision;
//! * a stored revision equal to the manifest revision needs no action;
//! * a stored revision lower than the manifest revision requires a migration
//!   whose `from` matches the stored revision and whose `to` matches the
//!   manifest revision;
//! * a stored revision newer than the manifest revision is a downgrade and
//!   applies the caller-selected [`DowngradePolicy`];
//! * anything that cannot be satisfied is reported as
//!   [`MigrationBlockReason`], which the host maps to
//!   `temporarily_unavailable` with an audit record.
//!
//! The plan never reads or mutates module data and deliberately has no
//! enabled/disabled input: disabled modules are migrated too (PRD-1 section 7).

use crate::manifest::{MigrationRef, ModuleManifest};

/// Stored settings and data revisions for one module's data directory.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct ModuleVersions {
    /// Stored settings schema revision.
    pub settings_version: u32,
    /// Stored data format revision.
    pub data_version: u32,
}

impl ModuleVersions {
    /// Zero revisions, the default for manifests without a migration and for
    /// pre-migration module data without a stored state file.
    pub const ZERO: Self = Self {
        settings_version: 0,
        data_version: 0,
    };

    /// Creates stored revisions.
    pub const fn new(settings_version: u32, data_version: u32) -> Self {
        Self {
            settings_version,
            data_version,
        }
    }

    /// Returns the current revision frozen by E-03:
    /// `max(settings_version, data_version)`.
    pub const fn revision(self) -> u32 {
        if self.settings_version >= self.data_version {
            self.settings_version
        } else {
            self.data_version
        }
    }

    /// Returns the revisions declared by `manifest`.
    pub fn target(manifest: &ModuleManifest) -> Self {
        Self::new(manifest.settings_version, manifest.data_version)
    }
}

/// How a downgrade handles module data when the stored revision is newer than
/// the manifest revision.
///
/// The PRD-1 section 7 downgrade choice per module is not frozen by the
/// manifest schema yet; callers pass the selected policy explicitly rather
/// than the loader inventing one.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum DowngradePolicy {
    /// Keep the newer data untouched and present the module read-only.
    ReadOnly,
    /// Back up the newer data, then reset the module data to the manifest
    /// revision.
    BackupAndReset,
}

/// Reason a module cannot be loaded until its migration situation is resolved.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum MigrationBlockReason {
    /// The stored revision is older but the manifest has no migration.
    MissingMigration {
        /// Stored revision.
        from: u32,
        /// Manifest revision.
        to: u32,
    },
    /// The single migration reference does not start at the stored revision.
    MigrationFromMismatch {
        /// Stored revision.
        stored: u32,
        /// Migration source revision.
        migration_from: u32,
        /// Manifest revision.
        to: u32,
    },
    /// The migration target differs from the manifest revision.
    MigrationToMismatch {
        /// Manifest revision.
        target: u32,
        /// Migration target revision.
        migration_to: u32,
    },
}

/// Planned load action for one module.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ModuleLoadPlan {
    /// No stored state exists; initialize at the manifest revision.
    Initialize {
        /// Manifest revisions.
        versions: ModuleVersions,
    },
    /// The stored revision already matches the manifest revision.
    Current {
        /// Manifest revisions.
        versions: ModuleVersions,
    },
    /// Run `migration` from the stored revision to the manifest revision.
    Migrate {
        /// Stored revisions.
        from: ModuleVersions,
        /// Manifest revisions.
        to: ModuleVersions,
        /// Manifest migration declaration.
        migration: MigrationRef,
    },
    /// The stored revision is newer than the manifest revision.
    Downgrade {
        /// Stored revisions.
        from: ModuleVersions,
        /// Manifest revisions.
        to: ModuleVersions,
        /// Selected downgrade policy.
        policy: DowngradePolicy,
    },
    /// The module must be marked `temporarily_unavailable`.
    Unavailable {
        /// Stored revisions, when known.
        from: Option<ModuleVersions>,
        /// Blocking reason.
        reason: MigrationBlockReason,
    },
}

/// Plans the load action for one module from its manifest and stored revisions.
///
/// `stored` is `None` for a module with no data directory (or no prior state)
/// and `Some(ModuleVersions::ZERO)` for pre-migration data that exists without
/// a stored state file.
pub fn plan_module_load(
    manifest: &ModuleManifest,
    stored: Option<ModuleVersions>,
    downgrade: DowngradePolicy,
) -> ModuleLoadPlan {
    let target = ModuleVersions::target(manifest);
    let Some(stored) = stored else {
        return ModuleLoadPlan::Initialize { versions: target };
    };
    let stored_revision = stored.revision();
    let target_revision = target.revision();

    if stored_revision == target_revision {
        return ModuleLoadPlan::Current { versions: target };
    }
    if stored_revision > target_revision {
        return ModuleLoadPlan::Downgrade {
            from: stored,
            to: target,
            policy: downgrade,
        };
    }

    let Some(migration) = manifest.migration.as_ref() else {
        return ModuleLoadPlan::Unavailable {
            from: Some(stored),
            reason: MigrationBlockReason::MissingMigration {
                from: stored_revision,
                to: target_revision,
            },
        };
    };
    if migration.to != target_revision {
        return ModuleLoadPlan::Unavailable {
            from: Some(stored),
            reason: MigrationBlockReason::MigrationToMismatch {
                target: target_revision,
                migration_to: migration.to,
            },
        };
    }
    if migration.from != stored_revision {
        return ModuleLoadPlan::Unavailable {
            from: Some(stored),
            reason: MigrationBlockReason::MigrationFromMismatch {
                stored: stored_revision,
                migration_from: migration.from,
                to: target_revision,
            },
        };
    }
    ModuleLoadPlan::Migrate {
        from: stored,
        to: target,
        migration: migration.clone(),
    }
}
