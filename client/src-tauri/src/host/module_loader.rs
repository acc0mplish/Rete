//! M2 host module loader: settings/data migration, data retention and
//! asset/service lifecycle consumption (PRD-1 section 7 consumer table).
//!
//! The pure decisions live in [`rete_module::migration`],
//! [`rete_module::retention`], [`rete_module::shared_data`] and
//! [`rete_module::assets`]. This module is the host adapter that owns the
//! filesystem state and audit records:
//!
//! * module data lives under `<root>/<module-id>/` with a `state.json` storing
//!   the last applied `settings_version` and `data_version`; data directories
//!   without a state file are treated as revision 0 so pre-M2 data migrates
//!   with the manifest's `0 -> N` migration;
//! * all manifests are loaded, including disabled modules (the caller passes
//!   activity only for reporting), so disabled module data is migrated too;
//! * a migration is applied through a [`MigrationExecutor`]. The module
//!   directory is snapshotted first and a per-module pending marker is written
//!   before the executor runs, so an interrupted migration is recovered on the
//!   next boot: an uncommitted snapshot is restored before the migration is
//!   retried, and a committed revision keeps the migrated data while dropping
//!   the stale snapshot. On executor or state-write failure the snapshot is
//!   restored, the old data is preserved, the module is marked
//!   `temporarily_unavailable` and a `module_denied` audit record with reason
//!   `temporarily_unavailable` is appended;
//! * downgrade behavior is the caller-selected [`DowngradePolicy`] (`read
//!   only` preserves data untouched; `backup and reset` copies the data to a
//!   persistent backup and resets it to the manifest revision);
//! * disabling a module follows its manifest `data_retention` policy. The 61
//!   seed defaults are `KeepOnDisable`, so disabling alone never deletes data;
//!   `delete_module_data` is the explicit user deletion path and is allowed
//!   for every policy;
//! * profile switches plan asset/service removals for modules dropped from the
//!   profile and pass the actions to an [`AssetServiceInstaller`]. The actual
//!   OS installer/packaging implementation is shared with M2-08.

#[path = "module_loader_lock.rs"]
mod migration_lock;
#[path = "module_loader_delete.rs"]
mod deletion;

use std::collections::BTreeMap;
use std::ffi::OsStr;
use std::fs;
use std::io::Write;
use std::path::{Component, Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use rete_audit::storage::now_unix;
use rete_audit::{AuditEventValue, AuditLog};
use rete_module::assets::{
    AssetDescriptor, LifecycleAction, ServiceDescriptor, plan_profile_switch,
};
use rete_module::manifest::{MigrationRef, ModuleId, ModuleManifest, Platform};
use rete_module::migration::{DowngradePolicy, ModuleLoadPlan, ModuleVersions, plan_module_load};
use rete_module::reason::ReasonCode;
use rete_module::retention::{
    DisableRetention, ExplicitDeleteAction, disable_retention, explicit_user_delete, keep_deadline,
};
use serde::{Deserialize, Serialize};
use tracing::warn;

const STATE_FILE: &str = "state.json";
const RETENTION_FILE: &str = "retention.json";
const STATE_TMP_FILE: &str = "state.json.tmp";
const BACKUP_DIR: &str = ".migration-backup";
const BACKUP_DATA_DIR: &str = "data";
const PENDING_FILE: &str = "pending.json";
const PENDING_TMP_FILE: &str = "pending.json.tmp";
const RESTORE_DIR: &str = "restore";
const RETIRED_DIR: &str = "retired";
const DOWNGRADE_BACKUP_DIR: &str = ".backups";
const DOWNGRADE_STATE_DIR: &str = ".downgrade-state";
const DOWNGRADE_RESET_DIR: &str = "reset";
const DOWNGRADE_RETIRED_DIR: &str = "retired";

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
struct StoredVersions {
    settings_version: u32,
    data_version: u32,
}

impl From<ModuleVersions> for StoredVersions {
    fn from(versions: ModuleVersions) -> Self {
        Self {
            settings_version: versions.settings_version,
            data_version: versions.data_version,
        }
    }
}

impl From<StoredVersions> for ModuleVersions {
    fn from(stored: StoredVersions) -> Self {
        Self::new(stored.settings_version, stored.data_version)
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
struct RetentionMarker {
    disabled_at: u64,
    delete_after: u64,
}

/// Marker written before a migration executor may touch the module directory.
/// Its presence with the matching snapshot lets the next boot decide whether
/// the revision was committed or the snapshot must be restored.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
struct PendingMigration {
    from: StoredVersions,
    to: StoredVersions,
}

/// Marker written before a backup-and-reset downgrade swaps the live tree so
/// an interrupted reset can be finished without reading a partial live tree as
/// revision zero.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
struct PendingDowngrade {
    from: StoredVersions,
    to: StoredVersions,
    backup: String,
}

/// One migration request handed to a host [`MigrationExecutor`].
pub(crate) struct MigrationRequest<'a> {
    /// Module manifest that declares the migration.
    pub manifest: &'a ModuleManifest,
    /// Stored revisions before the migration.
    pub from: ModuleVersions,
    /// Manifest revisions after the migration.
    pub to: ModuleVersions,
    /// Manifest migration declaration, including its repository-relative path.
    pub migration: &'a MigrationRef,
    /// Module data directory the migration operates on.
    pub module_dir: &'a Path,
}

/// Host executor for one module migration step.
///
/// The 61 seed manifests currently declare version 0, so production loads do
/// not invoke an executor unless a manifest bumps a revision. Returning `Err`
/// leaves the module `temporarily_unavailable` with the previous data restored.
pub(crate) trait MigrationExecutor {
    /// Applies the migration to `request.module_dir`.
    fn execute(&self, request: &MigrationRequest<'_>) -> Result<(), String>;
}

/// Fail-closed executor used by the startup loader: any future version bump
/// without a concrete executor marks the module `temporarily_unavailable`
/// instead of pretending the data was migrated.
struct FailClosedExecutor;

impl MigrationExecutor for FailClosedExecutor {
    fn execute(&self, request: &MigrationRequest<'_>) -> Result<(), String> {
        Err(format!(
            "no migration executor configured for {} ({} -> {}) via {}",
            request.manifest.id,
            request.from.revision(),
            request.to.revision(),
            request.migration.path
        ))
    }
}

/// Result status of loading one module manifest.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum ModuleLoadStatus {
    /// No prior state existed and the module was initialized at the manifest
    /// revision.
    Initialized {
        /// Manifest revisions.
        versions: ModuleVersions,
    },
    /// Stored revisions already matched the manifest revision.
    Current {
        /// Manifest revisions.
        versions: ModuleVersions,
    },
    /// A migration succeeded and the state file advanced to the manifest
    /// revision.
    Migrated {
        /// Stored revisions before migration.
        from: ModuleVersions,
        /// Manifest revisions after migration.
        to: ModuleVersions,
        /// Manifest migration path.
        path: String,
    },
    /// The stored revision was newer; data was left untouched and the module
    /// is presented read-only.
    DowngradeReadOnly {
        /// Stored revisions.
        from: ModuleVersions,
        /// Manifest revisions.
        to: ModuleVersions,
    },
    /// The stored revision was newer; data was backed up and reset to the
    /// manifest revision.
    DowngradeReset {
        /// Stored revisions.
        from: ModuleVersions,
        /// Manifest revisions.
        to: ModuleVersions,
        /// Persistent backup directory.
        backup: PathBuf,
    },
    /// The module must be presented `temporarily_unavailable`.
    TemporarilyUnavailable {
        /// Human-readable failure detail.
        detail: String,
    },
}

impl ModuleLoadStatus {
    /// Returns whether the module must be presented `temporarily_unavailable`.
    pub(crate) fn temporarily_unavailable(&self) -> bool {
        matches!(self, ModuleLoadStatus::TemporarilyUnavailable { .. })
    }

    /// Returns the decision reason code for this status, if any.
    pub(crate) fn reason_code(&self) -> Option<ReasonCode> {
        self.temporarily_unavailable()
            .then_some(ReasonCode::TemporarilyUnavailable)
    }
}

/// Load result for one module.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct ModuleLoadOutcome {
    /// Module identifier.
    pub module: ModuleId,
    /// Whether the caller reported the module as enabled at runtime. Disabled
    /// modules are still loaded and migrated.
    pub enabled: bool,
    /// Resulting load status.
    pub status: ModuleLoadStatus,
}

/// Load results for a manifest list in declaration order.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct ModuleLoadReport {
    /// Per-module outcomes.
    pub outcomes: Vec<ModuleLoadOutcome>,
}

/// Outcome of a disable transition for one module's data.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum RetentionOutcome {
    /// Data kept as-is (`KeepOnDisable`).
    Kept,
    /// Data deleted during disable (`DeleteOnDisable`).
    Deleted {
        /// Whether live data or migration recovery state existed before
        /// deletion.
        existed: bool,
    },
    /// Data kept with a marker recording the `KeepDays` deadline.
    KeepUntil {
        /// Configured retention days.
        days: u32,
        /// Unix deletion deadline.
        deadline: u64,
    },
}

/// Outcome of an explicit user deletion.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct UserDeleteOutcome {
    /// Whether module data or migration recovery state existed and was
    /// removed.
    pub deleted: bool,
}

/// OS installer adapter consuming asset/service lifecycle actions.
pub(crate) trait AssetServiceInstaller {
    /// Installs one asset.
    fn install_asset(&self, asset: &AssetDescriptor) -> Result<(), String>;
    /// Removes one asset.
    fn remove_asset(&self, asset: &AssetDescriptor) -> Result<(), String>;
    /// Installs one service.
    fn install_service(&self, service: &ServiceDescriptor) -> Result<(), String>;
    /// Removes one service.
    fn remove_service(&self, service: &ServiceDescriptor) -> Result<(), String>;
}

/// Host module loader backed by `<root>/<module-id>/` data directories.
pub(crate) struct ModuleLoader {
    root: PathBuf,
    audit: Option<PathBuf>,
    statuses: Mutex<BTreeMap<ModuleId, ModuleLoadStatus>>,
}

impl ModuleLoader {
    /// Creates a loader rooted at `root`.
    pub(crate) fn new(root: impl Into<PathBuf>) -> Self {
        Self {
            root: root.into(),
            audit: None,
            statuses: Mutex::new(BTreeMap::new()),
        }
    }

    /// Attaches an audit log path; failure records are appended lazily.
    pub(crate) fn with_audit_path(mut self, path: impl Into<PathBuf>) -> Self {
        self.audit = Some(path.into());
        self
    }

    /// Returns the data directory for `module`, rejecting non-catalog module
    /// identifiers so a manifest cannot escape the loader root.
    pub(crate) fn module_dir(&self, module: &ModuleId) -> Result<PathBuf, String> {
        if !module.is_valid_format() {
            return Err(format!("invalid module identifier {:?}", module.as_str()));
        }
        Ok(self.root.join(module.as_str()))
    }

    /// Returns the last load status for `module`.
    pub(crate) fn status(&self, module: &ModuleId) -> Option<ModuleLoadStatus> {
        self.statuses
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .get(module)
            .cloned()
    }

    /// Lists modules currently marked `temporarily_unavailable`.
    pub(crate) fn unavailable_modules(&self) -> Vec<ModuleId> {
        self.statuses
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .iter()
            .filter(|(_, status)| status.temporarily_unavailable())
            .map(|(module, _)| module.clone())
            .collect()
    }

    /// Loads all manifests, including modules the caller reports as disabled.
    pub(crate) fn load_all(
        &self,
        manifests: &[ModuleManifest],
        enabled: &dyn Fn(&ModuleId) -> bool,
        downgrade: DowngradePolicy,
        executor: &dyn MigrationExecutor,
    ) -> ModuleLoadReport {
        let outcomes = manifests
            .iter()
            .map(|manifest| self.load_module(manifest, enabled(&manifest.id), downgrade, executor))
            .collect();
        ModuleLoadReport { outcomes }
    }

    /// Loads one module manifest and updates its runtime load status.
    pub(crate) fn load_module(
        &self,
        manifest: &ModuleManifest,
        enabled: bool,
        downgrade: DowngradePolicy,
        executor: &dyn MigrationExecutor,
    ) -> ModuleLoadOutcome {
        let status = self.apply_plan(manifest, downgrade, executor);
        self.statuses
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .insert(manifest.id.clone(), status.clone());
        ModuleLoadOutcome {
            module: manifest.id.clone(),
            enabled,
            status,
        }
    }

    fn apply_plan(
        &self,
        manifest: &ModuleManifest,
        downgrade: DowngradePolicy,
        executor: &dyn MigrationExecutor,
    ) -> ModuleLoadStatus {
        let dir = match self.module_dir(&manifest.id) {
            Ok(dir) => dir,
            Err(error) => return self.mark_unavailable(&manifest.id, error),
        };
        let _lock = match migration_lock::acquire(&self.root, &manifest.id) {
            Ok(lock) => lock,
            Err(error) => {
                return self.mark_unavailable(&manifest.id, format!("module lock failed: {error}"));
            }
        };
        if let Err(error) = self.recover_interrupted_migration(&manifest.id, &dir) {
            return self.mark_unavailable(
                &manifest.id,
                format!("migration recovery failed: {error}"),
            );
        }
        if let Err(error) = self.recover_interrupted_downgrade(&manifest.id, &dir) {
            return self.mark_unavailable(
                &manifest.id,
                format!("downgrade recovery failed: {error}"),
            );
        }
        let stored = match read_versions(&dir) {
            Ok(stored) => stored,
            Err(error) => return self.mark_unavailable(&manifest.id, error),
        };
        let plan = plan_module_load(manifest, stored, downgrade);
        match plan {
            ModuleLoadPlan::Initialize { versions } => {
                if versions.revision() > 0
                    && let Err(error) = write_versions(&dir, versions)
                {
                    return self.mark_unavailable(&manifest.id, error);
                }
                ModuleLoadStatus::Initialized { versions }
            }
            ModuleLoadPlan::Current { versions } => {
                if versions.revision() > 0
                    && dir.exists()
                    && let Err(error) = write_versions(&dir, versions)
                {
                    return self.mark_unavailable(&manifest.id, error);
                }
                ModuleLoadStatus::Current { versions }
            }
            ModuleLoadPlan::Migrate {
                from,
                to,
                migration,
            } => self.run_migration(manifest, &dir, from, to, migration, executor),
            ModuleLoadPlan::Downgrade { from, to, policy } => {
                self.run_downgrade(manifest, &dir, from, to, policy)
            }
            ModuleLoadPlan::Unavailable { from: _, reason } => {
                self.mark_unavailable(&manifest.id, format!("migration blocked: {reason:?}"))
            }
        }
    }

    fn run_migration(
        &self,
        manifest: &ModuleManifest,
        dir: &Path,
        from: ModuleVersions,
        to: ModuleVersions,
        migration: MigrationRef,
        executor: &dyn MigrationExecutor,
    ) -> ModuleLoadStatus {
        let state_dir = self.migration_state_dir(&manifest.id);
        let backup = self.migration_backup_path(&manifest.id);
        let pending_path = self.pending_migration_path(&manifest.id);
        // Drop any orphaned snapshot left before the marker was written. Fail
        // closed if it cannot be removed so a new snapshot never merges with a
        // stale one.
        if let Err(error) = remove_path(&backup) {
            cleanup_migration_state_dir(&state_dir);
            return self.mark_unavailable(
                &manifest.id,
                format!("stale migration snapshot cleanup failed: {error}"),
            );
        }
        let tree_check = match entry_exists(dir) {
            Ok(true) => validate_snapshot_tree(dir),
            Ok(false) => Ok(()),
            Err(error) => Err(error),
        };
        if let Err(error) = tree_check {
            cleanup_migration_state_dir(&state_dir);
            return self.mark_unavailable(
                &manifest.id,
                format!("migration backup refused unsafe module tree: {error}"),
            );
        }
        if let Err(error) = copy_tree(dir, &backup) {
            let _ = remove_path(&backup);
            cleanup_migration_state_dir(&state_dir);
            return self
                .mark_unavailable(&manifest.id, format!("migration backup failed: {error}"));
        }
        let pending = PendingMigration {
            from: from.into(),
            to: to.into(),
        };
        if let Err(error) = write_pending_migration(&pending_path, &pending) {
            let _ = remove_path(&backup);
            cleanup_migration_state_dir(&state_dir);
            return self
                .mark_unavailable(&manifest.id, format!("migration marker failed: {error}"));
        }
        if let Err(error) = fs::create_dir_all(dir) {
            return self.rollback_unavailable(
                &manifest.id,
                dir,
                &backup,
                format!("module directory create failed: {error}"),
            );
        }
        let request = MigrationRequest {
            manifest,
            from,
            to,
            migration: &migration,
            module_dir: dir,
        };
        if let Err(error) = executor.execute(&request) {
            return self.rollback_unavailable(
                &manifest.id,
                dir,
                &backup,
                format!("migration failed: {error}"),
            );
        }
        if let Err(error) = write_versions(dir, to) {
            return self.rollback_unavailable(
                &manifest.id,
                dir,
                &backup,
                format!("migration state write failed: {error}"),
            );
        }
        // The new revision is committed: drop the snapshot before the marker
        // so an interruption here is finalized from the committed state. Keep
        // the marker when snapshot cleanup fails so the next boot retries.
        if let Err(error) = remove_path(&backup) {
            return self.mark_unavailable(
                &manifest.id,
                format!("migration snapshot cleanup failed: {error}"),
            );
        }
        if let Err(error) = remove_path(&pending_path) {
            return self.mark_unavailable(
                &manifest.id,
                format!("migration marker cleanup failed: {error}"),
            );
        }
        cleanup_migration_state_dir(&state_dir);
        ModuleLoadStatus::Migrated {
            from,
            to,
            path: migration.path,
        }
    }

    /// Recovers a migration interrupted between the snapshot and state commit.
    ///
    /// The marker is written after the snapshot and before the executor runs,
    /// so a marker without a committed target revision means the module
    /// directory may hold partial migration output and must be restored from
    /// the snapshot before the migration is retried. A committed target
    /// revision means the state rename won and the migrated data is kept.
    fn recover_interrupted_migration(
        &self,
        module: &ModuleId,
        dir: &Path,
    ) -> Result<(), String> {
        // Finish a pending deletion before any recovery can read live data or
        // the migration marker and resurrect deleted state.
        deletion::resume(self, module, dir)?;
        inspect_actual_directory(dir)
            .map_err(|error| format!("unsafe live module path: {error}"))?;
        let backup_root = self.root.join(BACKUP_DIR);
        if is_symlink(&backup_root)? {
            return Err(format!(
                "unsafe migration backup symlink at {}",
                backup_root.display()
            ));
        }
        if let Ok(metadata) = fs::symlink_metadata(&backup_root)
            && !metadata.is_dir()
        {
            return Err(format!(
                "unsafe migration backup root {} is not a directory",
                backup_root.display()
            ));
        }
        let state_dir = self.migration_state_dir(module);
        let backup = self.migration_backup_path(module);
        let pending_path = self.pending_migration_path(module);
        if is_symlink(&state_dir)? {
            return Err(format!(
                "unsafe migration state symlink at {}",
                state_dir.display()
            ));
        }
        if let Ok(metadata) = fs::symlink_metadata(&state_dir)
            && !metadata.is_dir()
        {
            return Err(format!(
                "unsafe migration state {} is not a directory",
                state_dir.display()
            ));
        }
        let Some(pending) = read_pending_migration(&pending_path)? else {
            // Reject a symlinked staging file before any cleanup can unlink it;
            // a suspicious temporary file must survive startup and fail closed.
            let pending_tmp = state_dir.join(PENDING_TMP_FILE);
            if is_symlink(&pending_tmp)? {
                return Err(format!(
                    "unsafe migration marker temporary symlink at {}",
                    pending_tmp.display()
                ));
            }
            // No marker means the executor never touched the directory; any
            // snapshot left behind is stale relative to the live data. Never
            // discard an orphan snapshot when live data is absent: it may be
            // the only remaining copy.
            if entry_exists(&backup)? {
                if is_symlink(&backup)? {
                    return Err(format!(
                        "unsafe migration snapshot symlink at {}",
                        backup.display()
                    ));
                }
                if !entry_exists(dir)? {
                    return Err(format!(
                        "orphan migration snapshot at {} has no live module directory",
                        backup.display()
                    ));
                }
                remove_path(&backup)?;
            }
            if entry_exists(dir)? {
                // With no marker and the live directory still present, any
                // staging or retired tree is discardable leftover cleanup.
                cleanup_migration_state_dir(&state_dir);
            }
            return Ok(());
        };
        let from = ModuleVersions::from(pending.from.clone());
        let to = ModuleVersions::from(pending.to.clone());
        if to.revision() <= from.revision() {
            return Err(format!(
                "invalid pending migration revisions ({} -> {})",
                from.revision(),
                to.revision()
            ));
        }
        if is_symlink(&backup)? {
            return Err(format!(
                "unsafe migration snapshot symlink at {}",
                backup.display()
            ));
        }
        // An unreadable live state is not proof that the migration did not
        // commit; fail closed and leave both copies untouched. Only the exact
        // pending source, an absent live directory (interrupted between
        // renames), or the exact pending target may proceed; any other stored
        // version, including an unversioned directory or a lower version or a
        // mismatched settings/data pair, keeps both copies intact. A directory
        // without state.json reads as revision zero, which is only a valid
        // source when the pending source itself is revision zero.
        let stored = read_versions(dir)?;
        let target_revision = to.revision();
        let committed = match &stored {
            Some(current) if *current == to => true,
            Some(current) if *current == from => false,
            Some(current) => {
                return Err(format!(
                    "live state {current:?} is neither pending migration source {from:?} nor target {to:?} (revisions {} -> {})",
                    from.revision(),
                    target_revision
                ));
            }
            None => false,
        };
        if committed {
            remove_path(&backup)
                .map_err(|error| format!("migration snapshot cleanup failed: {error}"))?;
            remove_path(&pending_path)
                .map_err(|error| format!("migration marker cleanup failed: {error}"))?;
            cleanup_migration_state_dir(&state_dir);
            return Ok(());
        }
        if !entry_exists(&backup)? {
            return Err(format!(
                "interrupted migration backup ({} -> {}) is missing at {}",
                from.revision(),
                target_revision,
                backup.display()
            ));
        }
        let metadata = fs::symlink_metadata(&backup)
            .map_err(|error| format!("{}: {error}", backup.display()))?;
        if !metadata.is_dir() {
            return Err(format!(
                "interrupted migration snapshot {} is not a directory",
                backup.display()
            ));
        }
        validate_snapshot_tree(&backup)?;
        let snapshot = read_versions(&backup)?.ok_or_else(|| {
            format!(
                "interrupted migration snapshot {} is missing",
                backup.display()
            )
        })?;
        if snapshot != from {
            return Err(format!(
                "interrupted migration snapshot version {snapshot:?} does not match pending source {from:?}"
            ));
        }
        let staging = self.migration_restore_path(module);
        let retired = self.migration_retired_path(module);
        restore_from_snapshot(&backup, dir, &staging, &retired)
            .map_err(|error| format!("interrupted migration restore failed: {error}"))?;
        // Restored data is authoritative again; drop the marker first so an
        // interruption cannot re-run the restore forever. Keep the snapshot
        // when the marker cannot be dropped so a later boot still finds it.
        remove_path(&pending_path)
            .map_err(|error| format!("migration marker cleanup failed: {error}"))?;
        remove_path(&backup)
            .map_err(|error| format!("migration snapshot cleanup failed: {error}"))?;
        cleanup_migration_state_dir(&state_dir);
        Ok(())
    }

    /// Finishes an interrupted backup-and-reset downgrade using the durable
    /// marker so a partially torn-down live tree is never read as revision 0.
    /// The persistent backup is validated against the pending source before
    /// any live tree is retired, so a wrong-version backup fails closed.
    fn recover_interrupted_downgrade(
        &self,
        module: &ModuleId,
        dir: &Path,
    ) -> Result<(), String> {
        inspect_actual_directory(dir)
            .map_err(|error| format!("unsafe live module path: {error}"))?;
        validate_real_dir_or_absent(
            &self.root.join(DOWNGRADE_STATE_DIR),
            "downgrade state root",
        )?;
        let state_dir = self.downgrade_state_dir(module);
        validate_real_dir_or_absent(&state_dir, "downgrade state")?;
        let pending_path = self.downgrade_pending_path(module);
        let Some(pending) = read_pending_downgrade(&pending_path)? else {
            let tmp = state_dir.join(PENDING_TMP_FILE);
            match fs::symlink_metadata(&tmp) {
                Ok(metadata) if is_link_like(&metadata) => {
                    return Err(format!(
                        "unsafe downgrade marker temporary symlink at {}",
                        tmp.display()
                    ));
                }
                Ok(_) => {
                    return Err(format!(
                        "incomplete downgrade marker temporary at {}",
                        tmp.display()
                    ));
                }
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => {
                    return Err(format!(
                        "cannot inspect downgrade marker temporary {}: {error}",
                        tmp.display()
                    ));
                }
            }
            if entry_exists(dir)? {
                cleanup_downgrade_state_dir(&state_dir);
            }
            return Ok(());
        };
        let from = ModuleVersions::from(pending.from.clone());
        let to = ModuleVersions::from(pending.to.clone());
        if to.revision() >= from.revision() {
            return Err(format!(
                "invalid pending downgrade revisions ({from:?} -> {to:?})"
            ));
        }
        if !is_single_normal_file_name(&pending.backup)
            || !is_pending_downgrade_backup_name(module, &pending.backup)
        {
            return Err(format!(
                "invalid pending downgrade backup name {:?}",
                pending.backup
            ));
        }
        let backup_root = self.root.join(DOWNGRADE_BACKUP_DIR);
        validate_real_dir_or_absent(&backup_root, "downgrade backup root")?;
        let backup = backup_root.join(&pending.backup);
        if is_symlink(&backup)? {
            return Err(format!(
                "unsafe downgrade backup symlink at {}",
                backup.display()
            ));
        }
        if !entry_exists(&backup)? {
            return Err(format!(
                "pending downgrade backup is missing at {}",
                backup.display()
            ));
        }
        let metadata = fs::symlink_metadata(&backup)
            .map_err(|error| format!("{}: {error}", backup.display()))?;
        if !metadata.is_dir() {
            return Err(format!(
                "pending downgrade backup {} is not a directory",
                backup.display()
            ));
        }
        validate_snapshot_tree(&backup)?;
        let snapshot = read_versions(&backup)?.ok_or_else(|| {
            format!(
                "pending downgrade backup {} is missing",
                backup.display()
            )
        })?;
        if snapshot != from {
            return Err(format!(
                "pending downgrade backup version {snapshot:?} does not match source {from:?}"
            ));
        }
        let stored = read_versions(dir)?;
        if stored.is_some() {
            let state_file = dir.join(STATE_FILE);
            match fs::symlink_metadata(&state_file) {
                Ok(_) => {}
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                    return Err(format!(
                        "pending downgrade live state file is missing at {}",
                        state_file.display()
                    ));
                }
                Err(error) => {
                    return Err(format!(
                        "cannot inspect pending downgrade state file {}: {error}",
                        state_file.display()
                    ));
                }
            }
        }
        match &stored {
            None => {}
            Some(current) if *current == from || *current == to => {}
            Some(current) => {
                return Err(format!(
                    "live state {current:?} is neither pending downgrade source {from:?} nor target {to:?}"
                ));
            }
        }
        if stored.as_ref() == Some(&to) {
            remove_path(&pending_path)
                .map_err(|error| format!("downgrade marker cleanup failed: {error}"))?;
            cleanup_downgrade_state_dir(&state_dir);
            return Ok(());
        }
        self.finish_downgrade_reset(module, dir, to)
    }

    /// Installs the empty target-revision tree through a validated same-volume
    /// staging directory and an atomic retirement swap. Leftover staging and
    /// retired trees are discardable because the persistent backup holds the
    /// original downgraded data.
    fn finish_downgrade_reset(
        &self,
        module: &ModuleId,
        dir: &Path,
        to: ModuleVersions,
    ) -> Result<(), String> {
        let state_dir = self.downgrade_state_dir(module);
        let pending_path = self.downgrade_pending_path(module);
        let staging = self.downgrade_reset_path(module);
        let retired = self.downgrade_retired_path(module);
        remove_path(&staging)
            .map_err(|error| format!("downgrade staging cleanup failed: {error}"))?;
        remove_path(&retired)
            .map_err(|error| format!("downgrade retired cleanup failed: {error}"))?;
        write_versions(&staging, to)
            .map_err(|error| format!("downgrade reset staging failed: {error}"))?;
        if entry_exists(dir)? {
            fs::rename(dir, &retired)
                .map_err(|error| format!("downgrade live retirement failed: {error}"))?;
        }
        if let Err(rename_error) = fs::rename(&staging, dir) {
            let _ = fs::rename(&retired, dir);
            return Err(format!("downgrade reset rename failed: {rename_error}"));
        }
        remove_path(&retired)
            .map_err(|error| format!("downgrade retired cleanup failed: {error}"))?;
        remove_path(&pending_path)
            .map_err(|error| format!("downgrade marker cleanup failed: {error}"))?;
        cleanup_downgrade_state_dir(&state_dir);
        Ok(())
    }

    fn validate_downgrade_layout(&self, module: &ModuleId) -> Result<(), String> {
        validate_real_dir_or_absent(&self.root.join(DOWNGRADE_BACKUP_DIR), "downgrade backup root")?;
        validate_real_dir_or_absent(
            &self.root.join(DOWNGRADE_STATE_DIR),
            "downgrade state root",
        )?;
        let state_dir = self.downgrade_state_dir(module);
        validate_real_dir_or_absent(&state_dir, "downgrade state")?;
        let tmp = state_dir.join(PENDING_TMP_FILE);
        if is_symlink(&tmp)? {
            return Err(format!(
                "unsafe downgrade marker temporary symlink at {}",
                tmp.display()
            ));
        }
        Ok(())
    }

    fn rollback_unavailable(
        &self,
        module: &ModuleId,
        dir: &Path,
        backup: &Path,
        detail: String,
    ) -> ModuleLoadStatus {
        let staging = self.migration_restore_path(module);
        let retired = self.migration_retired_path(module);
        let rollback = restore_from_snapshot(backup, dir, &staging, &retired);
        let pending_path = self.pending_migration_path(module);
        let state_dir = self.migration_state_dir(module);
        let detail = match rollback {
            Ok(()) => match remove_path(&pending_path) {
                Ok(()) => match remove_path(backup) {
                    Ok(()) => {
                        cleanup_migration_state_dir(&state_dir);
                        detail
                    }
                    Err(error) => format!("{detail}; snapshot cleanup failed: {error}"),
                },
                Err(error) => {
                    // Keep the snapshot so the next boot can retry cleanup.
                    format!("{detail}; marker cleanup failed: {error}")
                }
            },
            Err(error) => {
                // Keep the marker and snapshot so the next boot can retry the
                // restore instead of discarding the only original copy.
                format!("{detail}; rollback failed: {error}")
            }
        };
        self.mark_unavailable(module, detail)
    }

    fn run_downgrade(
        &self,
        manifest: &ModuleManifest,
        dir: &Path,
        from: ModuleVersions,
        to: ModuleVersions,
        policy: DowngradePolicy,
    ) -> ModuleLoadStatus {
        match policy {
            DowngradePolicy::ReadOnly => ModuleLoadStatus::DowngradeReadOnly { from, to },
            DowngradePolicy::BackupAndReset => {
                let module = &manifest.id;
                if let Err(error) = self.validate_downgrade_layout(module) {
                    return self.mark_unavailable(
                        module,
                        format!("downgrade state unsafe: {error}"),
                    );
                }
                let state_dir = self.downgrade_state_dir(module);
                let pending_path = self.downgrade_pending_path(module);
                let backup = self.backup_dir(DOWNGRADE_BACKUP_DIR, module);
                if let Err(error) = copy_tree(dir, &backup) {
                    let _ = remove_path(&backup);
                    cleanup_downgrade_state_dir(&state_dir);
                    return self.mark_unavailable(
                        module,
                        format!("downgrade backup failed: {error}"),
                    );
                }
                let backup_name = match backup.file_name().and_then(|name| name.to_str()) {
                    Some(name) => name.to_owned(),
                    None => {
                        let _ = remove_path(&backup);
                        cleanup_downgrade_state_dir(&state_dir);
                        return self.mark_unavailable(
                            module,
                            format!("invalid downgrade backup name {}", backup.display()),
                        );
                    }
                };
                let pending = PendingDowngrade {
                    from: from.into(),
                    to: to.into(),
                    backup: backup_name,
                };
                if let Err(error) = write_pending_downgrade(&pending_path, &pending) {
                    let _ = remove_path(&backup);
                    cleanup_downgrade_state_dir(&state_dir);
                    return self.mark_unavailable(
                        module,
                        format!("downgrade marker failed: {error}"),
                    );
                }
                if let Err(error) = self.finish_downgrade_reset(module, dir, to) {
                    let already_reset =
                        matches!(read_versions(dir), Ok(Some(current)) if current == to);
                    if already_reset {
                        return self.mark_unavailable(
                            module,
                            format!("downgrade reset cleanup failed: {error}"),
                        );
                    }
                    let staging = self.downgrade_reset_path(module);
                    let retired = self.downgrade_retired_path(module);
                    let detail = match restore_from_snapshot(&backup, dir, &staging, &retired) {
                        Ok(()) => match remove_path(&pending_path) {
                            Ok(()) => match remove_path(&backup) {
                                Ok(()) => {
                                    cleanup_downgrade_state_dir(&state_dir);
                                    format!("downgrade reset failed: {error}")
                                }
                                Err(cleanup) => format!(
                                    "downgrade reset failed: {error}; backup cleanup failed: {cleanup}"
                                ),
                            },
                            Err(cleanup) => format!(
                                "downgrade reset failed: {error}; marker cleanup failed: {cleanup}"
                            ),
                        },
                        Err(rollback) => format!(
                            "downgrade reset failed: {error}; rollback failed: {rollback}"
                        ),
                    };
                    return self.mark_unavailable(module, detail);
                }
                ModuleLoadStatus::DowngradeReset { from, to, backup }
            }
        }
    }

    fn mark_unavailable(&self, module: &ModuleId, detail: String) -> ModuleLoadStatus {
        self.record_unavailable_audit(module, &detail);
        ModuleLoadStatus::TemporarilyUnavailable { detail }
    }

    fn record_unavailable_audit(&self, module: &ModuleId, detail: &str) {
        let Some(path) = &self.audit else {
            return;
        };
        let result = (|| -> Result<(), String> {
            let log = AuditLog::open(path.clone()).map_err(|error| error.to_string())?;
            log.append_event(
                now_unix(),
                AuditEventValue::ModuleDenied,
                module.as_str(),
                Some(ReasonCode::TemporarilyUnavailable),
                [0u8; 16],
                [0u8; 16],
                Vec::new(),
            )
            .map(|_| ())
            .map_err(|error| error.to_string())
        })();
        if let Err(error) = result {
            warn!(
                module = module.as_str(),
                %error,
                detail,
                "module loader could not append the audit record"
            );
        }
    }

    fn backup_dir(&self, prefix: &str, module: &ModuleId) -> PathBuf {
        self.root
            .join(prefix)
            .join(format!("{}-{}", module.as_str(), unique_suffix()))
    }

    fn migration_state_dir(&self, module: &ModuleId) -> PathBuf {
        self.root.join(BACKUP_DIR).join(module.as_str())
    }

    fn migration_backup_path(&self, module: &ModuleId) -> PathBuf {
        self.migration_state_dir(module).join(BACKUP_DATA_DIR)
    }

    fn pending_migration_path(&self, module: &ModuleId) -> PathBuf {
        self.migration_state_dir(module).join(PENDING_FILE)
    }

    fn migration_restore_path(&self, module: &ModuleId) -> PathBuf {
        self.migration_state_dir(module).join(RESTORE_DIR)
    }

    /// Dedicated same-volume path a live directory is atomically retired to
    /// while a validated staging tree is renamed into place.
    fn migration_retired_path(&self, module: &ModuleId) -> PathBuf {
        self.migration_state_dir(module).join(RETIRED_DIR)
    }

    fn downgrade_state_dir(&self, module: &ModuleId) -> PathBuf {
        self.root.join(DOWNGRADE_STATE_DIR).join(module.as_str())
    }

    fn downgrade_pending_path(&self, module: &ModuleId) -> PathBuf {
        self.downgrade_state_dir(module).join(PENDING_FILE)
    }

    fn downgrade_reset_path(&self, module: &ModuleId) -> PathBuf {
        self.downgrade_state_dir(module).join(DOWNGRADE_RESET_DIR)
    }

    fn downgrade_retired_path(&self, module: &ModuleId) -> PathBuf {
        self.downgrade_state_dir(module).join(DOWNGRADE_RETIRED_DIR)
    }

    /// Invalidates and removes all module-specific migration recovery state so
    /// a later load cannot restore deleted data from an interrupted migration
    /// snapshot. The marker is dropped before the snapshot so an interruption
    /// leaves either the intact pair or an orphan snapshot, never a marker that
    /// would resurrect data. Returns whether any recovery state existed.
    fn invalidate_module_recovery_state(&self, module: &ModuleId) -> Result<bool, String> {
        let backup_root = self.root.join(BACKUP_DIR);
        if is_symlink(&backup_root)? {
            return Err(format!(
                "unsafe migration backup symlink at {}",
                backup_root.display()
            ));
        }
        if let Ok(metadata) = fs::symlink_metadata(&backup_root)
            && !metadata.is_dir()
        {
            return Err(format!(
                "unsafe migration backup root {} is not a directory",
                backup_root.display()
            ));
        }
        validate_real_dir_or_absent(
            &self.root.join(DOWNGRADE_STATE_DIR),
            "downgrade state root",
        )?;
        let downgrade_state = self.downgrade_state_dir(module);
        let downgrade_existed = if is_symlink(&downgrade_state)? {
            remove_path(&downgrade_state)?;
            true
        } else if let Ok(metadata) = fs::symlink_metadata(&downgrade_state)
            && !metadata.is_dir()
        {
            remove_path(&downgrade_state)?;
            true
        } else {
            let existed = entry_exists(&downgrade_state)?;
            remove_path(&downgrade_state)?;
            existed
        };
        let state_dir = self.migration_state_dir(module);
        if is_symlink(&state_dir)? {
            // Never traverse a symlinked recovery directory; unlinking the
            // link invalidates it without touching the target.
            remove_path(&state_dir)?;
            return Ok(true);
        }
        if let Ok(metadata) = fs::symlink_metadata(&state_dir)
            && !metadata.is_dir()
        {
            remove_path(&state_dir)?;
            return Ok(true);
        }
        let backup = self.migration_backup_path(module);
        let pending = self.pending_migration_path(module);
        let pending_tmp = state_dir.join(PENDING_TMP_FILE);
        let existed = entry_exists(&backup)?
            || entry_exists(&pending)?
            || entry_exists(&pending_tmp)?
            || entry_exists(&state_dir.join(RESTORE_DIR))?
            || entry_exists(&state_dir.join(RETIRED_DIR))?;
        remove_path(&pending)?;
        remove_path(&pending_tmp)?;
        remove_path(&backup)?;
        remove_path(&state_dir)?;
        Ok(existed || downgrade_existed)
    }

    /// Deletes live module data together with its migration recovery state
    /// through the durable pending-delete intent.
    fn delete_module_storage(&self, module: &ModuleId, dir: &Path) -> Result<bool, String> {
        deletion::begin(self, module, dir)
    }

    /// Applies the manifest `data_retention` policy when a module is disabled
    /// at Unix time `now`.
    pub(crate) fn disable_module_at(
        &self,
        manifest: &ModuleManifest,
        now: u64,
    ) -> Result<RetentionOutcome, String> {
        let dir = self.module_dir(&manifest.id)?;
        let _lock = migration_lock::acquire(&self.root, &manifest.id)?;
        match disable_retention(manifest) {
            DisableRetention::Keep => {
                deletion::resume(self, &manifest.id, &dir)?;
                Ok(RetentionOutcome::Kept)
            }
            DisableRetention::Delete => {
                let existed = self.delete_module_storage(&manifest.id, &dir)?;
                Ok(RetentionOutcome::Deleted { existed })
            }
            DisableRetention::KeepDays(days) => {
                self.recover_interrupted_migration(&manifest.id, &dir)?;
                self.recover_interrupted_downgrade(&manifest.id, &dir)?;
                let deadline = keep_deadline(manifest, now).unwrap_or(now);
                if dir.exists() {
                    let marker = RetentionMarker {
                        disabled_at: now,
                        delete_after: deadline,
                    };
                    let bytes =
                        serde_json::to_vec_pretty(&marker).map_err(|error| error.to_string())?;
                    fs::write(dir.join(RETENTION_FILE), bytes)
                        .map_err(|error| format!("cannot write retention marker: {error}"))?;
                }
                Ok(RetentionOutcome::KeepUntil { days, deadline })
            }
        }
    }

    /// Applies the manifest `data_retention` policy using the current clock.
    #[cfg_attr(not(test), allow(dead_code))]
    pub(crate) fn disable_module(
        &self,
        manifest: &ModuleManifest,
    ) -> Result<RetentionOutcome, String> {
        self.disable_module_at(manifest, now_unix())
    }

    /// Explicit user deletion path. Deletes module data regardless of the
    /// manifest's `data_retention` policy.
    pub(crate) fn delete_module_data(
        &self,
        manifest: &ModuleManifest,
    ) -> Result<UserDeleteOutcome, String> {
        match explicit_user_delete(manifest) {
            ExplicitDeleteAction::Delete => {
                let dir = self.module_dir(&manifest.id)?;
                let _lock = migration_lock::acquire(&self.root, &manifest.id)?;
                let deleted = self.delete_module_storage(&manifest.id, &dir)?;
                Ok(UserDeleteOutcome { deleted })
            }
        }
    }

    /// Plans and applies a profile switch's asset/service lifecycle actions.
    ///
    /// The pure planner emits removals for modules dropped from the profile
    /// and installs for newly included modules. The installer adapter owns
    /// platform-specific installation; packaging evidence is shared with
    /// M2-08.
    pub(crate) fn apply_profile_switch(
        &self,
        manifests: &[ModuleManifest],
        previous_modules: &[ModuleId],
        next_modules: &[ModuleId],
        platforms: &[Platform],
        installer: &dyn AssetServiceInstaller,
    ) -> Result<Vec<LifecycleAction>, String> {
        let actions = plan_profile_switch(manifests, previous_modules, next_modules, platforms);
        for action in &actions {
            match action {
                LifecycleAction::RemoveAsset(asset) => installer.remove_asset(asset)?,
                LifecycleAction::InstallAsset(asset) => installer.install_asset(asset)?,
                LifecycleAction::RemoveService(service) => installer.remove_service(service)?,
                LifecycleAction::InstallService(service) => installer.install_service(service)?,
            }
        }
        Ok(actions)
    }
}

/// Startup loader for the host process. Returns `None` when no configuration
/// directory is available (for example in unit tests without a config path).
pub(crate) fn startup_loader() -> Option<ModuleLoader> {
    let config_path = crate::config::path()?;
    let root = config_path.parent()?.join("modules");
    let mut loader = ModuleLoader::new(root);
    if let Ok(audit_path) = crate::audit::default_host_audit_path() {
        loader = loader.with_audit_path(audit_path);
    }
    Some(loader)
}

/// Runs the production startup load over the frozen seed manifests.
///
/// Seed revisions start at zero. Missing migration executors fail closed and
/// are audited. Downgrades default to read-only.
pub(crate) fn load_startup_manifests() -> ModuleLoadReport {
    let Some(loader) = startup_loader() else {
        return ModuleLoadReport {
            outcomes: Vec::new(),
        };
    };
    // test-no-terminal builds must not pull the full seed table into the
    // binary: its terminal manifest carries the excluded action strings that
    // the M0-17 artifact inspection checks for.
    #[cfg(feature = "test-no-terminal")]
    let manifests = Vec::new();
    #[cfg(not(feature = "test-no-terminal"))]
    let manifests = rete_module::manifest::seeds::seed_manifests();
    if let Err(error) = rete_module::shared_data::resolve_m2_consumers(&manifests) {
        warn!(%error, "M2 shared-data consumer declarations are invalid");
    }
    let report = loader.load_all(
        &manifests,
        &|_| true,
        DowngradePolicy::ReadOnly,
        &FailClosedExecutor,
    );
    for outcome in &report.outcomes {
        if let ModuleLoadStatus::TemporarilyUnavailable { detail } = &outcome.status {
            warn!(
                module = outcome.module.as_str(),
                detail, "module is temporarily unavailable"
            );
        }
    }
    report
}

fn read_versions(dir: &Path) -> Result<Option<ModuleVersions>, String> {
    if inspect_actual_directory(dir)?.is_none() {
        return Ok(None);
    }
    let path = dir.join(STATE_FILE);
    let metadata = match fs::symlink_metadata(&path) {
        Ok(metadata) => metadata,
        // An absent state file in a real directory reads as revision zero so
        // pre-M2 data migrates with the manifest's 0 -> N migration.
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(Some(ModuleVersions::ZERO));
        }
        Err(error) => {
            return Err(format!(
                "cannot inspect module state file {}: {error}",
                path.display()
            ));
        }
    };
    if is_link_like(&metadata) || !metadata.is_file() {
        return Err(format!(
            "unsafe module state file {}: expected a regular file",
            path.display()
        ));
    }
    let text = fs::read_to_string(&path)
        .map_err(|error| format!("cannot read module state file {}: {error}", path.display()))?;
    let stored: StoredVersions = serde_json::from_str(&text)
        .map_err(|error| format!("invalid module state file {}: {error}", path.display()))?;
    Ok(Some(stored.into()))
}

fn write_versions(dir: &Path, versions: ModuleVersions) -> Result<(), String> {
    if inspect_actual_directory(dir)?.is_none() {
        fs::create_dir_all(dir)
            .map_err(|error| format!("module directory create failed: {error}"))?;
    }
    let stored: StoredVersions = versions.into();
    let bytes = serde_json::to_vec_pretty(&stored).map_err(|error| error.to_string())?;
    let tmp = dir.join(STATE_TMP_FILE);
    match fs::symlink_metadata(&tmp) {
        Ok(metadata) if is_link_like(&metadata) => {
            return Err(format!(
                "unsafe module state temporary symlink at {}",
                tmp.display()
            ));
        }
        Ok(metadata) if !metadata.is_file() => {
            return Err(format!(
                "invalid module state temporary {}: not a regular file",
                tmp.display()
            ));
        }
        Ok(_) => {
            fs::remove_file(&tmp)
                .map_err(|error| format!("module state temporary removal failed: {error}"))?;
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => {
            return Err(format!(
                "cannot inspect module state temporary {}: {error}",
                tmp.display()
            ));
        }
    }
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&tmp)
        .map_err(|error| format!("module state write failed: {error}"))?;
    if let Err(error) = file.write_all(&bytes).and_then(|()| file.flush()) {
        let _ = fs::remove_file(&tmp);
        return Err(format!("module state write failed: {error}"));
    }
    drop(file);
    fs::rename(&tmp, dir.join(STATE_FILE))
        .map_err(|error| format!("module state replace failed: {error}"))
}

fn write_pending_migration(path: &Path, pending: &PendingMigration) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| format!("invalid migration marker path {}", path.display()))?;
    fs::create_dir_all(parent)
        .map_err(|error| format!("migration marker directory create failed: {error}"))?;
    let bytes = serde_json::to_vec_pretty(pending).map_err(|error| error.to_string())?;
    let tmp = parent.join(PENDING_TMP_FILE);
    match fs::symlink_metadata(&tmp) {
        Ok(metadata) if is_link_like(&metadata) => {
            return Err(format!(
                "unsafe migration marker temporary symlink at {}",
                tmp.display()
            ));
        }
        Ok(metadata) if !metadata.is_file() => {
            return Err(format!(
                "invalid migration marker temporary {}: not a regular file",
                tmp.display()
            ));
        }
        Ok(_) => {
            fs::remove_file(&tmp)
                .map_err(|error| format!("migration marker temporary removal failed: {error}"))?;
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => {
            return Err(format!(
                "cannot inspect migration marker temporary {}: {error}",
                tmp.display()
            ));
        }
    }
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&tmp)
        .map_err(|error| format!("migration marker write failed: {error}"))?;
    if let Err(error) = file.write_all(&bytes).and_then(|()| file.flush()) {
        let _ = fs::remove_file(&tmp);
        return Err(format!("migration marker write failed: {error}"));
    }
    drop(file);
    fs::rename(&tmp, path).map_err(|error| format!("migration marker replace failed: {error}"))
}

fn read_pending_migration(path: &Path) -> Result<Option<PendingMigration>, String> {
    match fs::symlink_metadata(path) {
        Ok(metadata) if is_link_like(&metadata) => {
            return Err(format!(
                "unsafe pending migration marker symlink at {}",
                path.display()
            ));
        }
        Ok(metadata) if !metadata.is_file() => {
            return Err(format!(
                "invalid pending migration marker {}: not a regular file",
                path.display()
            ));
        }
        Ok(_) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => {
            return Err(format!(
                "cannot inspect pending migration marker {}: {error}",
                path.display()
            ));
        }
    }
    match fs::read_to_string(path) {
        Ok(text) => serde_json::from_str(&text).map(Some).map_err(|error| {
            format!(
                "invalid pending migration marker {}: {error}",
                path.display()
            )
        }),
        Err(error) => Err(format!(
            "cannot read pending migration marker {}: {error}",
            path.display()
        )),
    }
}

fn write_pending_downgrade(path: &Path, pending: &PendingDowngrade) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| format!("invalid downgrade marker path {}", path.display()))?;
    fs::create_dir_all(parent)
        .map_err(|error| format!("downgrade marker directory create failed: {error}"))?;
    let bytes = serde_json::to_vec_pretty(pending).map_err(|error| error.to_string())?;
    let tmp = parent.join(PENDING_TMP_FILE);
    match fs::symlink_metadata(&tmp) {
        Ok(metadata) if is_link_like(&metadata) => {
            return Err(format!(
                "unsafe downgrade marker temporary symlink at {}",
                tmp.display()
            ));
        }
        Ok(metadata) if !metadata.is_file() => {
            return Err(format!(
                "invalid downgrade marker temporary {}: not a regular file",
                tmp.display()
            ));
        }
        Ok(_) => {
            fs::remove_file(&tmp).map_err(|error| {
                format!("downgrade marker temporary removal failed: {error}")
            })?;
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => {
            return Err(format!(
                "cannot inspect downgrade marker temporary {}: {error}",
                tmp.display()
            ));
        }
    }
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&tmp)
        .map_err(|error| format!("downgrade marker write failed: {error}"))?;
    if let Err(error) = file.write_all(&bytes).and_then(|()| file.flush()) {
        let _ = fs::remove_file(&tmp);
        return Err(format!("downgrade marker write failed: {error}"));
    }
    drop(file);
    fs::rename(&tmp, path).map_err(|error| format!("downgrade marker replace failed: {error}"))
}

fn read_pending_downgrade(path: &Path) -> Result<Option<PendingDowngrade>, String> {
    match fs::symlink_metadata(path) {
        Ok(metadata) if is_link_like(&metadata) => {
            return Err(format!(
                "unsafe pending downgrade marker symlink at {}",
                path.display()
            ));
        }
        Ok(metadata) if !metadata.is_file() => {
            return Err(format!(
                "invalid pending downgrade marker {}: not a regular file",
                path.display()
            ));
        }
        Ok(_) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => {
            return Err(format!(
                "cannot inspect pending downgrade marker {}: {error}",
                path.display()
            ));
        }
    }
    match fs::read_to_string(path) {
        Ok(text) => serde_json::from_str(&text).map(Some).map_err(|error| {
            format!(
                "invalid pending downgrade marker {}: {error}",
                path.display()
            )
        }),
        Err(error) => Err(format!(
            "cannot read pending downgrade marker {}: {error}",
            path.display()
        )),
    }
}

fn cleanup_downgrade_state_dir(state_dir: &Path) {
    let _ = remove_path(&state_dir.join(PENDING_TMP_FILE));
    let _ = remove_path(&state_dir.join(DOWNGRADE_RESET_DIR));
    let _ = remove_path(&state_dir.join(DOWNGRADE_RETIRED_DIR));
    let _ = fs::remove_dir(state_dir);
    if let Some(parent) = state_dir.parent() {
        let _ = fs::remove_dir(parent);
    }
}

fn validate_real_dir_or_absent(path: &Path, what: &str) -> Result<(), String> {
    if is_symlink(path)? {
        return Err(format!("unsafe {what} symlink at {}", path.display()));
    }
    if let Ok(metadata) = fs::symlink_metadata(path)
        && !metadata.is_dir()
    {
        return Err(format!("unsafe {what} {} is not a directory", path.display()));
    }
    Ok(())
}

fn is_single_normal_file_name(name: &str) -> bool {
    let mut components = Path::new(name).components();
    matches!(
        components.next(),
        Some(Component::Normal(part)) if part == OsStr::new(name)
    ) && components.next().is_none()
}

fn cleanup_migration_state_dir(state_dir: &Path) {
    let _ = remove_path(&state_dir.join(PENDING_TMP_FILE));
    let _ = remove_path(&state_dir.join(RESTORE_DIR));
    let _ = remove_path(&state_dir.join(RETIRED_DIR));
    let _ = fs::remove_dir(state_dir);
}

fn entry_exists(path: &Path) -> Result<bool, String> {
    match fs::symlink_metadata(path) {
        Ok(_) => Ok(true),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(format!("{}: {error}", path.display())),
    }
}

fn is_link_like(metadata: &fs::Metadata) -> bool {
    if metadata.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
        if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return true;
        }
    }
    false
}

fn is_symlink(path: &Path) -> Result<bool, String> {
    match fs::symlink_metadata(path) {
        Ok(metadata) => Ok(is_link_like(&metadata)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(format!("{}: {error}", path.display())),
    }
}

/// Accepts `path` only when absent or an actual directory. Symlinks,
/// Windows reparse points and non-directory entries fail closed.
fn inspect_actual_directory(path: &Path) -> Result<Option<fs::Metadata>, String> {
    match fs::symlink_metadata(path) {
        Ok(metadata) if !is_link_like(&metadata) && metadata.is_dir() => Ok(Some(metadata)),
        Ok(_) => Err(format!("{} is not an actual directory", path.display())),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(format!("{}: {error}", path.display())),
    }
}

fn validate_snapshot_tree(path: &Path) -> Result<(), String> {
    let metadata = fs::symlink_metadata(path)
        .map_err(|error| format!("snapshot {}: {error}", path.display()))?;
    if is_link_like(&metadata) {
        return Err(format!("snapshot contains a symlink at {}", path.display()));
    }
    if metadata.is_dir() {
        for entry in
            fs::read_dir(path).map_err(|error| format!("snapshot {}: {error}", path.display()))?
        {
            let entry = entry.map_err(|error| format!("snapshot {}: {error}", path.display()))?;
            validate_snapshot_tree(&entry.path())?;
        }
    } else if !metadata.is_file() {
        return Err(format!(
            "snapshot contains an unsupported entry at {}",
            path.display()
        ));
    }
    Ok(())
}

/// Restores `backup` into `dir` through a validated staging directory on the
/// same volume. The live directory is atomically renamed to `retired` before
/// the staged tree is atomically renamed into place, so an interrupted restore
/// never removes state files piecemeal and never falls back to a partial copy.
/// Leftover `staging`/`retired` trees are discardable and cleaned on the next
/// attempt. The snapshot stays untouched until the caller removes it.
fn restore_from_snapshot(
    backup: &Path,
    dir: &Path,
    staging: &Path,
    retired: &Path,
) -> Result<(), String> {
    validate_snapshot_tree(backup)?;
    remove_path(staging).map_err(|error| format!("restore staging cleanup failed: {error}"))?;
    remove_path(retired).map_err(|error| format!("restore retired cleanup failed: {error}"))?;
    copy_tree(backup, staging).map_err(|error| format!("snapshot staging failed: {error}"))?;
    if entry_exists(dir)? {
        fs::rename(dir, retired)
            .map_err(|error| format!("module directory retirement failed: {error}"))?;
    }
    if let Err(rename_error) = fs::rename(staging, dir) {
        // Put the retired live tree back when the swap fails so the live path
        // is not left absent; the snapshot remains untouched for a retry.
        let _ = fs::rename(retired, dir);
        return Err(format!("snapshot restore rename failed: {rename_error}"));
    }
    remove_path(retired).map_err(|error| format!("restore retired cleanup failed: {error}"))?;
    Ok(())
}

fn copy_tree(source: &Path, destination: &Path) -> Result<(), String> {
    let metadata = match fs::symlink_metadata(source) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(format!("{}: {error}", source.display())),
    };
    if metadata.is_dir() {
        fs::create_dir_all(destination)
            .map_err(|error| format!("{}: {error}", destination.display()))?;
        for entry in
            fs::read_dir(source).map_err(|error| format!("{}: {error}", source.display()))?
        {
            let entry = entry.map_err(|error| error.to_string())?;
            copy_tree(&entry.path(), &destination.join(entry.file_name()))?;
        }
    } else {
        if let Some(parent) = destination.parent() {
            fs::create_dir_all(parent).map_err(|error| format!("{}: {error}", parent.display()))?;
        }
        fs::copy(source, destination).map_err(|error| {
            format!(
                "copy {} -> {}: {error}",
                source.display(),
                destination.display()
            )
        })?;
    }
    Ok(())
}

fn remove_path(path: &Path) -> Result<(), String> {
    match fs::symlink_metadata(path) {
        Ok(metadata) if metadata.is_dir() => {
            fs::remove_dir_all(path).map_err(|error| format!("remove {}: {error}", path.display()))
        }
        Ok(_) => {
            fs::remove_file(path).map_err(|error| format!("remove {}: {error}", path.display()))
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(format!("{}: {error}", path.display())),
    }
}

fn is_pending_downgrade_backup_name(module: &ModuleId, name: &str) -> bool {
    let prefix = format!("{}-", module.as_str());
    let Some(rest) = name.strip_prefix(&prefix) else {
        return false;
    };
    let Some((pid, nanos)) = rest.split_once('-') else {
        return false;
    };
    let is_numeric = |part: &str| {
        !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_digit())
    };
    if !is_numeric(pid) || !is_numeric(nanos) {
        return false;
    }
    match (pid.parse::<u32>(), nanos.parse::<u128>()) {
        (Ok(pid_num), Ok(nanos_num)) => pid_num.to_string() == pid && nanos_num.to_string() == nanos,
        _ => false,
    }
}

fn unique_suffix() -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or(0);
    format!("{}-{nanos}", std::process::id())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    use rete_audit::engine::scan;
    use rete_module::manifest::{
        AssetKind, AssetRef, DataRetention, LifecycleHook, ServiceKind, ServiceRef,
        seeds::seed_manifests,
    };

    static TEMP_SEQUENCE: AtomicU64 = AtomicU64::new(0);

    struct TempDir(PathBuf);

    impl TempDir {
        fn new(label: &str) -> Self {
            let nanos = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos();
            let path = std::env::temp_dir().join(format!(
                "rete-module-loader-{label}-{}-{nanos}-{}",
                std::process::id(),
                TEMP_SEQUENCE.fetch_add(1, Ordering::Relaxed)
            ));
            fs::create_dir_all(&path).unwrap();
            Self(path)
        }

        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn seed(id: &str) -> ModuleManifest {
        seed_manifests()
            .into_iter()
            .find(|manifest| manifest.id.as_str() == id)
            .unwrap_or_else(|| panic!("missing seed {id}"))
    }

    fn bumped_manifest(settings_version: u32, data_version: u32) -> ModuleManifest {
        let mut manifest = seed("terminal");
        manifest.settings_version = settings_version;
        manifest.data_version = data_version;
        manifest.migration = Some(MigrationRef {
            from: 0,
            to: settings_version.max(data_version),
            path: "client/src-tauri/src/host/module_loader.rs".to_owned(),
        });
        manifest.validate().expect("fixture manifest is valid");
        manifest
    }

    fn chained_manifest(from: u32, to: u32) -> ModuleManifest {
        let mut manifest = bumped_manifest(to, 0);
        manifest.migration = Some(MigrationRef {
            from,
            to,
            path: "client/src-tauri/src/host/module_loader.rs".to_owned(),
        });
        manifest.validate().expect("fixture manifest is valid");
        manifest
    }

    fn write_state(dir: &Path, versions: ModuleVersions) {
        write_versions(dir, versions).unwrap();
    }

    struct SuccessExecutor;

    impl MigrationExecutor for SuccessExecutor {
        fn execute(&self, request: &MigrationRequest<'_>) -> Result<(), String> {
            fs::write(request.module_dir.join("migrated"), b"ok").unwrap();
            Ok(())
        }
    }

    struct FailingExecutor;

    impl MigrationExecutor for FailingExecutor {
        fn execute(&self, request: &MigrationRequest<'_>) -> Result<(), String> {
            fs::write(request.module_dir.join("partial"), b"partial").unwrap();
            Err("injected migration failure".to_owned())
        }
    }

    /// Simulates a process dying mid-migration after touching both the data
    /// and a partially written next state file.
    struct CrashingExecutor;

    impl MigrationExecutor for CrashingExecutor {
        fn execute(&self, request: &MigrationRequest<'_>) -> Result<(), String> {
            fs::write(request.module_dir.join("partial"), b"partial").unwrap();
            fs::write(request.module_dir.join("data.bin"), b"overwritten").unwrap();
            fs::write(
                request.module_dir.join(STATE_TMP_FILE),
                br#"{"settings_version":1,"data_version":0}"#,
            )
            .unwrap();
            panic!("simulated interruption during migration");
        }
    }

    /// Fails unless the previous data was restored before the retry runs.
    struct AssertRestoredExecutor;

    impl MigrationExecutor for AssertRestoredExecutor {
        fn execute(&self, request: &MigrationRequest<'_>) -> Result<(), String> {
            let data = fs::read(request.module_dir.join("data.bin"))
                .map_err(|error| format!("original data missing: {error}"))?;
            if data != b"precious" {
                return Err(format!(
                    "partial migration output was not rolled back: {:?}",
                    String::from_utf8_lossy(&data)
                ));
            }
            if request.module_dir.join("partial").exists()
                || request.module_dir.join(STATE_TMP_FILE).exists()
            {
                return Err("partial migration artifacts survived recovery".to_owned());
            }
            fs::write(request.module_dir.join("migrated"), b"ok").unwrap();
            Ok(())
        }
    }

    struct PanicExecutor;

    impl MigrationExecutor for PanicExecutor {
        fn execute(&self, _: &MigrationRequest<'_>) -> Result<(), String> {
            panic!("a committed migration must not execute again");
        }
    }

    #[test]
    fn successful_migration_advances_state_and_preserves_data() {
        let temp = TempDir::new("migrate-ok");
        let loader = ModuleLoader::new(temp.path());
        let manifest = bumped_manifest(1, 0);
        let dir = loader.module_dir(&manifest.id).unwrap();
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("data.bin"), b"old-data").unwrap();
        write_state(&dir, ModuleVersions::ZERO);

        let outcome =
            loader.load_module(&manifest, true, DowngradePolicy::ReadOnly, &SuccessExecutor);
        assert!(matches!(
            outcome.status,
            ModuleLoadStatus::Migrated { from, to, .. }
                if from == ModuleVersions::ZERO && to == ModuleVersions::new(1, 0)
        ));
        assert_eq!(fs::read(dir.join("data.bin")).unwrap(), b"old-data");
        assert_eq!(fs::read(dir.join("migrated")).unwrap(), b"ok");
        assert_eq!(
            read_versions(&dir).unwrap(),
            Some(ModuleVersions::new(1, 0))
        );
        assert_eq!(loader.status(&manifest.id), Some(outcome.status));
    }

    #[test]
    fn failed_migration_rolls_back_previous_data_marks_unavailable_and_audits() {
        let temp = TempDir::new("migrate-fail");
        let audit_path = temp.path().join("audit.log");
        let loader = ModuleLoader::new(temp.path()).with_audit_path(&audit_path);
        let manifest = bumped_manifest(1, 0);
        let dir = loader.module_dir(&manifest.id).unwrap();
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("data.bin"), b"precious").unwrap();
        write_state(&dir, ModuleVersions::ZERO);

        let outcome =
            loader.load_module(&manifest, true, DowngradePolicy::ReadOnly, &FailingExecutor);
        assert_eq!(
            outcome.status.reason_code(),
            Some(ReasonCode::TemporarilyUnavailable)
        );
        assert!(outcome.status.temporarily_unavailable());
        assert_eq!(loader.unavailable_modules(), vec![manifest.id.clone()]);
        assert_eq!(fs::read(dir.join("data.bin")).unwrap(), b"precious");
        assert!(
            !dir.join("partial").exists(),
            "partial migration output rolled back"
        );
        assert_eq!(read_versions(&dir).unwrap(), Some(ModuleVersions::ZERO));

        let bytes = fs::read(&audit_path).unwrap();
        let scanned = scan(&bytes);
        let record = scanned
            .frames
            .last()
            .expect("one audit frame")
            .record
            .as_ref()
            .expect("valid audit record");
        assert_eq!(record.event, AuditEventValue::ModuleDenied.as_u8());
        assert_eq!(record.module, "terminal");
        assert_eq!(record.reason, ReasonCode::TemporarilyUnavailable.as_u8());
    }

    #[test]
    fn interrupted_migration_restores_snapshot_and_retries_on_next_boot() {
        let temp = TempDir::new("migrate-interrupted");
        let manifest = bumped_manifest(1, 0);
        let loader = ModuleLoader::new(temp.path());
        let dir = loader.module_dir(&manifest.id).unwrap();
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("data.bin"), b"precious").unwrap();
        write_state(&dir, ModuleVersions::ZERO);

        let crashed = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            loader.load_module(
                &manifest,
                false,
                DowngradePolicy::ReadOnly,
                &CrashingExecutor,
            )
        }));
        assert!(crashed.is_err());
        assert_eq!(fs::read(dir.join("data.bin")).unwrap(), b"overwritten");
        assert!(dir.join("partial").exists());
        assert!(dir.join(STATE_TMP_FILE).exists());
        assert_eq!(read_versions(&dir).unwrap(), Some(ModuleVersions::ZERO));

        // Next boot: a fresh loader finds the pending marker and snapshot,
        // restores the original data first, then retries the migration for a
        // disabled module.
        let next = ModuleLoader::new(temp.path());
        let report = next.load_all(
            std::slice::from_ref(&manifest),
            &|_| false,
            DowngradePolicy::ReadOnly,
            &AssertRestoredExecutor,
        );
        assert_eq!(report.outcomes.len(), 1);
        assert!(!report.outcomes[0].enabled);
        assert_eq!(
            report.outcomes[0].status,
            ModuleLoadStatus::Migrated {
                from: ModuleVersions::ZERO,
                to: ModuleVersions::new(1, 0),
                path: "client/src-tauri/src/host/module_loader.rs".to_owned(),
            }
        );
        assert_eq!(fs::read(dir.join("data.bin")).unwrap(), b"precious");
        assert!(!dir.join("partial").exists());
        assert!(!dir.join(STATE_TMP_FILE).exists());
        assert_eq!(fs::read(dir.join("migrated")).unwrap(), b"ok");
        assert_eq!(
            read_versions(&dir).unwrap(),
            Some(ModuleVersions::new(1, 0))
        );
        assert!(!next.migration_backup_path(&manifest.id).exists());
        assert!(!next.pending_migration_path(&manifest.id).exists());
    }

    #[test]
    fn interrupted_migration_after_state_commit_keeps_migrated_data() {
        let temp = TempDir::new("migrate-committed");
        let loader = ModuleLoader::new(temp.path());
        let manifest = bumped_manifest(1, 0);
        let dir = loader.module_dir(&manifest.id).unwrap();
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("data.bin"), b"migrated-data").unwrap();
        fs::write(dir.join("migrated"), b"ok").unwrap();
        write_state(&dir, ModuleVersions::new(1, 0));

        let backup = loader.migration_backup_path(&manifest.id);
        fs::create_dir_all(&backup).unwrap();
        fs::write(backup.join("data.bin"), b"old-data").unwrap();
        write_state(&backup, ModuleVersions::ZERO);
        write_pending_migration(
            &loader.pending_migration_path(&manifest.id),
            &PendingMigration {
                from: ModuleVersions::ZERO.into(),
                to: ModuleVersions::new(1, 0).into(),
            },
        )
        .unwrap();

        // The state rename won before the interruption; the migrated data is
        // authoritative and the stale snapshot is dropped without re-running.
        let outcome =
            loader.load_module(&manifest, true, DowngradePolicy::ReadOnly, &PanicExecutor);
        assert_eq!(
            outcome.status,
            ModuleLoadStatus::Current {
                versions: ModuleVersions::new(1, 0),
            }
        );
        assert_eq!(fs::read(dir.join("data.bin")).unwrap(), b"migrated-data");
        assert_eq!(fs::read(dir.join("migrated")).unwrap(), b"ok");
        assert_eq!(
            read_versions(&dir).unwrap(),
            Some(ModuleVersions::new(1, 0))
        );
        assert!(!backup.exists());
        assert!(!loader.pending_migration_path(&manifest.id).exists());
    }

    #[test]
    fn explicit_delete_after_interrupted_migration_is_not_resurrected() {
        let temp = TempDir::new("delete-interrupted");
        let manifest = bumped_manifest(1, 0);
        let loader = ModuleLoader::new(temp.path());
        let dir = loader.module_dir(&manifest.id).unwrap();
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("data.bin"), b"precious").unwrap();
        write_state(&dir, ModuleVersions::ZERO);

        let crashed = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            loader.load_module(
                &manifest,
                true,
                DowngradePolicy::ReadOnly,
                &CrashingExecutor,
            )
        }));
        assert!(crashed.is_err());
        assert!(loader.pending_migration_path(&manifest.id).exists());
        assert!(loader.migration_backup_path(&manifest.id).exists());

        assert_eq!(
            loader.delete_module_data(&manifest).unwrap(),
            UserDeleteOutcome { deleted: true }
        );
        assert!(!dir.exists());
        assert!(!loader.pending_migration_path(&manifest.id).exists());
        assert!(!loader.migration_backup_path(&manifest.id).exists());

        let next = ModuleLoader::new(temp.path());
        let outcome =
            next.load_module(&manifest, true, DowngradePolicy::ReadOnly, &PanicExecutor);
        assert_eq!(
            outcome.status,
            ModuleLoadStatus::Initialized {
                versions: ModuleVersions::new(1, 0),
            }
        );
        assert!(
            !dir.join("data.bin").exists(),
            "deleted data must not be resurrected"
        );
        assert!(!next.migration_state_dir(&manifest.id).exists());
    }

    #[test]
    fn delete_on_disable_after_interrupted_migration_is_not_resurrected() {
        let temp = TempDir::new("disable-delete-interrupted");
        let mut manifest = bumped_manifest(1, 0);
        manifest.data_retention = DataRetention::DeleteOnDisable;
        let loader = ModuleLoader::new(temp.path());
        let dir = loader.module_dir(&manifest.id).unwrap();
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("data.bin"), b"precious").unwrap();
        write_state(&dir, ModuleVersions::ZERO);

        let crashed = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            loader.load_module(
                &manifest,
                true,
                DowngradePolicy::ReadOnly,
                &CrashingExecutor,
            )
        }));
        assert!(crashed.is_err());
        assert!(loader.pending_migration_path(&manifest.id).exists());
        assert!(loader.migration_backup_path(&manifest.id).exists());

        assert_eq!(
            loader.disable_module_at(&manifest, 1_000).unwrap(),
            RetentionOutcome::Deleted { existed: true }
        );
        assert!(!dir.exists());
        assert!(!loader.pending_migration_path(&manifest.id).exists());
        assert!(!loader.migration_backup_path(&manifest.id).exists());

        let next = ModuleLoader::new(temp.path());
        let outcome =
            next.load_module(&manifest, true, DowngradePolicy::ReadOnly, &PanicExecutor);
        assert_eq!(
            outcome.status,
            ModuleLoadStatus::Initialized {
                versions: ModuleVersions::new(1, 0),
            }
        );
        assert!(
            !dir.join("data.bin").exists(),
            "deleted data must not be resurrected"
        );
    }

    #[test]
    fn delete_with_absent_live_directory_cleans_recovery_snapshot() {
        let temp = TempDir::new("delete-absent-live");
        let manifest = bumped_manifest(1, 0);
        let loader = ModuleLoader::new(temp.path());
        let dir = loader.module_dir(&manifest.id).unwrap();
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("data.bin"), b"precious").unwrap();
        write_state(&dir, ModuleVersions::ZERO);

        let crashed = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            loader.load_module(
                &manifest,
                true,
                DowngradePolicy::ReadOnly,
                &CrashingExecutor,
            )
        }));
        assert!(crashed.is_err());
        fs::remove_dir_all(&dir).unwrap();
        assert!(!dir.exists());
        assert!(loader.pending_migration_path(&manifest.id).exists());
        assert!(loader.migration_backup_path(&manifest.id).exists());

        assert_eq!(
            loader.delete_module_data(&manifest).unwrap(),
            UserDeleteOutcome { deleted: true }
        );
        assert!(!loader.pending_migration_path(&manifest.id).exists());
        assert!(!loader.migration_backup_path(&manifest.id).exists());

        let next = ModuleLoader::new(temp.path());
        let outcome =
            next.load_module(&manifest, true, DowngradePolicy::ReadOnly, &PanicExecutor);
        assert_eq!(
            outcome.status,
            ModuleLoadStatus::Initialized {
                versions: ModuleVersions::new(1, 0),
            }
        );
        assert!(
            !dir.join("data.bin").exists(),
            "snapshot data must not be resurrected"
        );
        assert!(!next.migration_state_dir(&manifest.id).exists());
    }

    #[test]
    fn interrupted_rollback_with_partial_live_directory_restores_snapshot() {
        let temp = TempDir::new("rollback-interrupted");
        let manifest = bumped_manifest(1, 0);
        let loader = ModuleLoader::new(temp.path());
        let dir = loader.module_dir(&manifest.id).unwrap();
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("data.bin"), b"precious").unwrap();
        write_state(&dir, ModuleVersions::ZERO);

        let crashed = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            loader.load_module(
                &manifest,
                true,
                DowngradePolicy::ReadOnly,
                &CrashingExecutor,
            )
        }));
        assert!(crashed.is_err());
        // Simulate a rollback interrupted after removing part of the live
        // directory with the marker and snapshot still intact.
        fs::remove_file(dir.join(STATE_FILE)).unwrap();
        fs::remove_file(dir.join("data.bin")).unwrap();
        assert!(dir.join("partial").exists());
        assert_eq!(read_versions(&dir).unwrap(), Some(ModuleVersions::ZERO));

        let next = ModuleLoader::new(temp.path());
        let outcome = next.load_module(
            &manifest,
            true,
            DowngradePolicy::ReadOnly,
            &AssertRestoredExecutor,
        );
        assert!(matches!(
            outcome.status,
            ModuleLoadStatus::Migrated { .. }
        ));
        assert_eq!(fs::read(dir.join("data.bin")).unwrap(), b"precious");
        assert!(!dir.join("partial").exists());
        assert_eq!(
            read_versions(&dir).unwrap(),
            Some(ModuleVersions::new(1, 0))
        );
    }

    #[test]
    fn interrupted_rollback_between_renames_restores_nonzero_snapshot() {
        let temp = TempDir::new("rollback-between-renames");
        let manifest = chained_manifest(1, 2);
        let loader = ModuleLoader::new(temp.path());
        let dir = loader.module_dir(&manifest.id).unwrap();
        let backup = loader.migration_backup_path(&manifest.id);
        let pending = loader.pending_migration_path(&manifest.id);
        let staging = loader.migration_restore_path(&manifest.id);
        let retired = loader.migration_retired_path(&manifest.id);

        // A revision 1 -> 2 migration failed and its rollback was interrupted
        // after the staged tree was copied and the live directory renamed
        // aside, before the staged tree was renamed live.
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("data.bin"), b"precious").unwrap();
        write_state(&dir, ModuleVersions::new(1, 0));
        copy_tree(&dir, &backup).unwrap();
        write_pending_migration(
            &pending,
            &PendingMigration {
                from: ModuleVersions::new(1, 0).into(),
                to: ModuleVersions::new(2, 0).into(),
            },
        )
        .unwrap();
        copy_tree(&backup, &staging).unwrap();
        fs::rename(&dir, &retired).unwrap();
        // The retired tree is discardable and may already have lost its state
        // file while being removed.
        fs::remove_file(retired.join(STATE_FILE)).unwrap();
        assert!(!dir.exists());
        assert!(retired.join("data.bin").exists());
        assert!(staging.exists());
        assert!(backup.exists());

        let next = ModuleLoader::new(temp.path());
        let outcome = next.load_module(
            &manifest,
            true,
            DowngradePolicy::ReadOnly,
            &AssertRestoredExecutor,
        );
        assert_eq!(
            outcome.status,
            ModuleLoadStatus::Migrated {
                from: ModuleVersions::new(1, 0),
                to: ModuleVersions::new(2, 0),
                path: "client/src-tauri/src/host/module_loader.rs".to_owned(),
            }
        );
        assert_eq!(fs::read(dir.join("data.bin")).unwrap(), b"precious");
        assert_eq!(fs::read(dir.join("migrated")).unwrap(), b"ok");
        assert!(!dir.join("partial").exists());
        assert_eq!(
            read_versions(&dir).unwrap(),
            Some(ModuleVersions::new(2, 0))
        );
        assert!(!next.migration_state_dir(&manifest.id).exists());
        assert!(!retired.exists());
        assert!(!staging.exists());
    }

    #[test]
    fn interrupted_rollback_with_missing_live_state_preserves_both_copies_and_refuses() {
        let temp = TempDir::new("rollback-missing-live-state");
        let manifest = chained_manifest(1, 2);
        let loader = ModuleLoader::new(temp.path());
        let dir = loader.module_dir(&manifest.id).unwrap();
        let backup = loader.migration_backup_path(&manifest.id);
        let pending = loader.pending_migration_path(&manifest.id);

        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("data.bin"), b"precious").unwrap();
        fs::write(dir.join("precious.bin"), b"precious").unwrap();
        write_state(&dir, ModuleVersions::new(1, 0));
        copy_tree(&dir, &backup).unwrap();
        write_pending_migration(
            &pending,
            &PendingMigration {
                from: ModuleVersions::new(1, 0).into(),
                to: ModuleVersions::new(2, 0).into(),
            },
        )
        .unwrap();
        // The live state file vanished while the live directory still exists;
        // the tree reads as revision zero, which is ambiguous against the
        // revision 1 source and must be left untouched.
        fs::remove_file(dir.join(STATE_FILE)).unwrap();
        fs::write(dir.join("data.bin"), b"partial").unwrap();
        fs::write(dir.join("partial"), b"partial").unwrap();
        assert_eq!(read_versions(&dir).unwrap(), Some(ModuleVersions::ZERO));

        let next = ModuleLoader::new(temp.path());
        let outcome = next.load_module(
            &manifest,
            true,
            DowngradePolicy::ReadOnly,
            &AssertRestoredExecutor,
        );
        assert!(outcome.status.temporarily_unavailable());
        assert_eq!(fs::read(dir.join("data.bin")).unwrap(), b"partial");
        assert_eq!(fs::read(dir.join("precious.bin")).unwrap(), b"precious");
        assert!(dir.join("partial").exists());
        assert!(!dir.join(STATE_FILE).exists());
        assert!(!dir.join("migrated").exists());
        assert_eq!(read_versions(&dir).unwrap(), Some(ModuleVersions::ZERO));
        assert_eq!(
            read_versions(&backup).unwrap(),
            Some(ModuleVersions::new(1, 0))
        );
        assert_eq!(fs::read(backup.join("data.bin")).unwrap(), b"precious");
        assert!(pending.exists());
        assert!(backup.exists());
        assert!(next.migration_state_dir(&manifest.id).exists());
    }

    #[test]
    fn unrelated_live_revision_is_rejected_even_with_staging_present() {
        let temp = TempDir::new("rollback-unrelated-live");
        let manifest = chained_manifest(1, 2);
        let loader = ModuleLoader::new(temp.path());
        let dir = loader.module_dir(&manifest.id).unwrap();
        let backup = loader.migration_backup_path(&manifest.id);
        let pending = loader.pending_migration_path(&manifest.id);
        let staging = loader.migration_restore_path(&manifest.id);

        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("data.bin"), b"foreign").unwrap();
        write_state(&dir, ModuleVersions::new(1, 0));
        copy_tree(&dir, &backup).unwrap();
        write_pending_migration(
            &pending,
            &PendingMigration {
                from: ModuleVersions::new(1, 0).into(),
                to: ModuleVersions::new(2, 0).into(),
            },
        )
        .unwrap();
        copy_tree(&backup, &staging).unwrap();
        fs::write(dir.join("data.bin"), b"foreign-newer").unwrap();
        write_state(&dir, ModuleVersions::new(3, 0));

        let next = ModuleLoader::new(temp.path());
        let outcome =
            next.load_module(&manifest, true, DowngradePolicy::ReadOnly, &PanicExecutor);
        assert!(outcome.status.temporarily_unavailable());
        assert_eq!(
            fs::read(dir.join("data.bin")).unwrap(),
            b"foreign-newer"
        );
        assert_eq!(
            read_versions(&dir).unwrap(),
            Some(ModuleVersions::new(3, 0))
        );
        assert!(backup.exists());
        assert!(pending.exists());
        assert!(staging.exists());
    }

    #[test]
    fn unreadable_state_fails_closed_without_overwriting_live_data() {
        let temp = TempDir::new("recovery-unreadable-state");
        let manifest = bumped_manifest(1, 0);
        let loader = ModuleLoader::new(temp.path());
        let dir = loader.module_dir(&manifest.id).unwrap();
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("data.bin"), b"precious").unwrap();
        write_state(&dir, ModuleVersions::ZERO);

        let crashed = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            loader.load_module(
                &manifest,
                true,
                DowngradePolicy::ReadOnly,
                &CrashingExecutor,
            )
        }));
        assert!(crashed.is_err());
        fs::write(dir.join(STATE_FILE), b"not-json").unwrap();

        let next = ModuleLoader::new(temp.path());
        let outcome =
            next.load_module(&manifest, true, DowngradePolicy::ReadOnly, &PanicExecutor);
        assert!(outcome.status.temporarily_unavailable());
        assert_eq!(fs::read(dir.join("data.bin")).unwrap(), b"overwritten");
        assert!(dir.join("partial").exists());
        assert!(next.pending_migration_path(&manifest.id).exists());
        assert!(next.migration_backup_path(&manifest.id).exists());
    }

    #[test]
    fn mismatched_snapshot_version_fails_closed_without_overwriting_live_data() {
        let temp = TempDir::new("recovery-mismatched-snapshot");
        let manifest = bumped_manifest(1, 0);
        let loader = ModuleLoader::new(temp.path());
        let dir = loader.module_dir(&manifest.id).unwrap();
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("data.bin"), b"precious").unwrap();
        write_state(&dir, ModuleVersions::ZERO);

        let crashed = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            loader.load_module(
                &manifest,
                true,
                DowngradePolicy::ReadOnly,
                &CrashingExecutor,
            )
        }));
        assert!(crashed.is_err());
        let backup = loader.migration_backup_path(&manifest.id);
        write_state(&backup, ModuleVersions::new(2, 0));

        let next = ModuleLoader::new(temp.path());
        let outcome =
            next.load_module(&manifest, true, DowngradePolicy::ReadOnly, &PanicExecutor);
        assert!(outcome.status.temporarily_unavailable());
        assert_eq!(fs::read(dir.join("data.bin")).unwrap(), b"overwritten");
        assert_eq!(read_versions(&dir).unwrap(), Some(ModuleVersions::ZERO));
        assert!(dir.join("partial").exists());
        assert!(next.pending_migration_path(&manifest.id).exists());
        assert!(backup.exists());
    }

    #[test]
    fn stale_snapshot_without_marker_is_discarded_before_migration() {
        let temp = TempDir::new("migrate-orphan-backup");
        let loader = ModuleLoader::new(temp.path());
        let manifest = bumped_manifest(1, 0);
        let dir = loader.module_dir(&manifest.id).unwrap();
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("data.bin"), b"precious").unwrap();
        write_state(&dir, ModuleVersions::ZERO);

        let backup = loader.migration_backup_path(&manifest.id);
        fs::create_dir_all(&backup).unwrap();
        fs::write(backup.join("data.bin"), b"stale-snapshot").unwrap();

        let outcome =
            loader.load_module(&manifest, true, DowngradePolicy::ReadOnly, &AssertRestoredExecutor);
        assert!(matches!(
            outcome.status,
            ModuleLoadStatus::Migrated { .. }
        ));
        assert_eq!(fs::read(dir.join("data.bin")).unwrap(), b"precious");
        assert_eq!(fs::read(dir.join("migrated")).unwrap(), b"ok");
        assert!(!backup.exists());
    }

    #[test]
    fn migration_state_write_failure_rolls_back_original_data() {
        let temp = TempDir::new("migrate-state-write-fail");
        let audit_path = temp.path().join("audit.log");
        let loader = ModuleLoader::new(temp.path()).with_audit_path(&audit_path);
        let manifest = bumped_manifest(1, 0);
        let dir = loader.module_dir(&manifest.id).unwrap();
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("data.bin"), b"precious").unwrap();
        write_state(&dir, ModuleVersions::ZERO);
        // Block the atomic state temp path so the post-migration write fails.
        fs::create_dir(dir.join(STATE_TMP_FILE)).unwrap();

        let outcome =
            loader.load_module(&manifest, true, DowngradePolicy::ReadOnly, &SuccessExecutor);
        assert!(outcome.status.temporarily_unavailable());
        assert_eq!(fs::read(dir.join("data.bin")).unwrap(), b"precious");
        assert!(
            !dir.join("migrated").exists(),
            "executor output rolled back"
        );
        assert_eq!(read_versions(&dir).unwrap(), Some(ModuleVersions::ZERO));
        assert!(dir.join(STATE_TMP_FILE).is_dir());
        assert!(!loader.migration_backup_path(&manifest.id).exists());
        assert!(!loader.pending_migration_path(&manifest.id).exists());
        let bytes = fs::read(&audit_path).unwrap();
        assert_eq!(scan(&bytes).frames.len(), 1);
    }

    #[test]
    fn disabled_modules_and_legacy_data_without_state_are_migrated() {
        let temp = TempDir::new("migrate-disabled");
        let loader = ModuleLoader::new(temp.path());
        let manifest = bumped_manifest(2, 0);
        let dir = loader.module_dir(&manifest.id).unwrap();
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("data.bin"), b"legacy").unwrap();
        // Existing data without state.json represents revision 0.
        let report = loader.load_all(
            std::slice::from_ref(&manifest),
            &|_| false,
            DowngradePolicy::ReadOnly,
            &SuccessExecutor,
        );
        assert_eq!(report.outcomes.len(), 1);
        assert!(!report.outcomes[0].enabled);
        assert!(matches!(
            report.outcomes[0].status,
            ModuleLoadStatus::Migrated { .. }
        ));
        assert_eq!(fs::read(dir.join("data.bin")).unwrap(), b"legacy");
        assert_eq!(
            read_versions(&dir).unwrap(),
            Some(ModuleVersions::new(2, 0))
        );
    }

    #[test]
    fn missing_migration_marks_unavailable_without_touching_data() {
        let temp = TempDir::new("missing-migration");
        let audit_path = temp.path().join("audit.log");
        let loader = ModuleLoader::new(temp.path()).with_audit_path(&audit_path);
        let mut manifest = seed("terminal");
        manifest.settings_version = 1;
        manifest.migration = None;
        let dir = loader.module_dir(&manifest.id).unwrap();
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("data.bin"), b"kept").unwrap();
        write_state(&dir, ModuleVersions::ZERO);

        let outcome =
            loader.load_module(&manifest, true, DowngradePolicy::ReadOnly, &SuccessExecutor);
        assert!(outcome.status.temporarily_unavailable());
        assert_eq!(fs::read(dir.join("data.bin")).unwrap(), b"kept");
        let bytes = fs::read(&audit_path).unwrap();
        assert_eq!(scan(&bytes).frames.len(), 1);
    }

    #[test]
    fn corrupt_state_file_fails_closed_without_touching_data() {
        let temp = TempDir::new("corrupt-state");
        let audit_path = temp.path().join("audit.log");
        let loader = ModuleLoader::new(temp.path()).with_audit_path(&audit_path);
        let manifest = seed("terminal");
        let dir = loader.module_dir(&manifest.id).unwrap();
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("data.bin"), b"kept").unwrap();
        fs::write(dir.join(STATE_FILE), b"not-json").unwrap();

        let outcome =
            loader.load_module(&manifest, true, DowngradePolicy::ReadOnly, &SuccessExecutor);
        assert!(outcome.status.temporarily_unavailable());
        assert_eq!(fs::read(dir.join("data.bin")).unwrap(), b"kept");
        assert_eq!(fs::read(dir.join(STATE_FILE)).unwrap(), b"not-json");
        let bytes = fs::read(&audit_path).unwrap();
        assert_eq!(scan(&bytes).frames.len(), 1);
    }

    #[test]
    fn zero_version_seeds_initialize_without_creating_directories() {
        let temp = TempDir::new("zero-init");
        let loader = ModuleLoader::new(temp.path());
        let manifests = seed_manifests();
        let report = loader.load_all(
            &manifests,
            &|_| true,
            DowngradePolicy::ReadOnly,
            &SuccessExecutor,
        );
        assert_eq!(report.outcomes.len(), 61);
        for outcome in &report.outcomes {
            assert!(matches!(
                outcome.status,
                ModuleLoadStatus::Initialized { .. } | ModuleLoadStatus::Current { .. }
            ));
            assert!(!loader.module_dir(&outcome.module).unwrap().exists());
        }
    }

    #[test]
    fn downgrade_read_only_preserves_data_and_state() {
        let temp = TempDir::new("downgrade-ro");
        let loader = ModuleLoader::new(temp.path());
        let manifest = bumped_manifest(1, 0);
        let dir = loader.module_dir(&manifest.id).unwrap();
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("data.bin"), b"newer-format").unwrap();
        write_state(&dir, ModuleVersions::new(2, 0));

        let outcome =
            loader.load_module(&manifest, true, DowngradePolicy::ReadOnly, &SuccessExecutor);
        assert_eq!(
            outcome.status,
            ModuleLoadStatus::DowngradeReadOnly {
                from: ModuleVersions::new(2, 0),
                to: ModuleVersions::new(1, 0),
            }
        );
        assert_eq!(fs::read(dir.join("data.bin")).unwrap(), b"newer-format");
        assert_eq!(
            read_versions(&dir).unwrap(),
            Some(ModuleVersions::new(2, 0))
        );
    }

    #[test]
    fn downgrade_backup_and_reset_keeps_a_backup_and_resets_state() {
        let temp = TempDir::new("downgrade-reset");
        let loader = ModuleLoader::new(temp.path());
        let manifest = bumped_manifest(1, 0);
        let dir = loader.module_dir(&manifest.id).unwrap();
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("data.bin"), b"newer-format").unwrap();
        write_state(&dir, ModuleVersions::new(2, 0));

        let outcome = loader.load_module(
            &manifest,
            true,
            DowngradePolicy::BackupAndReset,
            &SuccessExecutor,
        );
        let ModuleLoadStatus::DowngradeReset { backup, .. } = &outcome.status else {
            panic!("expected downgrade reset, got {:?}", outcome.status);
        };
        assert_eq!(fs::read(backup.join("data.bin")).unwrap(), b"newer-format");
        assert!(
            !dir.join("data.bin").exists(),
            "data reset to the manifest revision"
        );
        assert_eq!(
            read_versions(&dir).unwrap(),
            Some(ModuleVersions::new(1, 0))
        );
    }

    #[test]
    fn keep_on_disable_seed_data_is_not_deleted_by_disable() {
        let temp = TempDir::new("retention-keep");
        let loader = ModuleLoader::new(temp.path());
        for manifest in seed_manifests() {
            let dir = loader.module_dir(&manifest.id).unwrap();
            fs::create_dir_all(&dir).unwrap();
            fs::write(dir.join("data.bin"), b"keep").unwrap();
            assert_eq!(
                loader.disable_module(&manifest).unwrap(),
                RetentionOutcome::Kept,
                "{} must keep data on disable",
                manifest.id
            );
            assert_eq!(fs::read(dir.join("data.bin")).unwrap(), b"keep");
        }
    }

    #[test]
    fn delete_on_disable_and_keep_days_follow_the_policy() {
        let temp = TempDir::new("retention-policies");
        let loader = ModuleLoader::new(temp.path());

        let mut delete = seed("terminal");
        delete.data_retention = DataRetention::DeleteOnDisable;
        let dir = loader.module_dir(&delete.id).unwrap();
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("data.bin"), b"delete-me").unwrap();
        assert_eq!(
            loader.disable_module_at(&delete, 1_000).unwrap(),
            RetentionOutcome::Deleted { existed: true }
        );
        assert!(!dir.exists());

        let mut keep_days = seed("terminal");
        keep_days.data_retention = DataRetention::KeepDays(7);
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("data.bin"), b"keep-days").unwrap();
        assert_eq!(
            loader.disable_module_at(&keep_days, 1_000).unwrap(),
            RetentionOutcome::KeepUntil {
                days: 7,
                deadline: 1_000 + 7 * rete_module::retention::SECONDS_PER_DAY,
            }
        );
        assert_eq!(fs::read(dir.join("data.bin")).unwrap(), b"keep-days");
        let marker: RetentionMarker =
            serde_json::from_slice(&fs::read(dir.join(RETENTION_FILE)).unwrap()).unwrap();
        assert_eq!(marker.disabled_at, 1_000);
        assert_eq!(
            marker.delete_after,
            1_000 + 7 * rete_module::retention::SECONDS_PER_DAY
        );
    }

    #[test]
    fn explicit_user_delete_removes_data_for_every_policy() {
        let temp = TempDir::new("user-delete");
        let loader = ModuleLoader::new(temp.path());
        for policy in [
            DataRetention::KeepOnDisable,
            DataRetention::DeleteOnDisable,
            DataRetention::KeepDays(30),
        ] {
            let mut manifest = seed("terminal");
            manifest.data_retention = policy;
            let dir = loader.module_dir(&manifest.id).unwrap();
            fs::create_dir_all(&dir).unwrap();
            fs::write(dir.join("data.bin"), b"user-data").unwrap();
            assert_eq!(
                loader.delete_module_data(&manifest).unwrap(),
                UserDeleteOutcome { deleted: true }
            );
            assert!(!dir.exists());
            assert_eq!(
                loader.delete_module_data(&manifest).unwrap(),
                UserDeleteOutcome { deleted: false }
            );
        }
    }

    #[derive(Default)]
    struct RecordingInstaller {
        calls: Mutex<Vec<String>>,
    }

    impl RecordingInstaller {
        fn take(&self) -> Vec<String> {
            std::mem::take(&mut self.calls.lock().unwrap())
        }
    }

    impl AssetServiceInstaller for RecordingInstaller {
        fn install_asset(&self, asset: &AssetDescriptor) -> Result<(), String> {
            self.calls
                .lock()
                .unwrap()
                .push(format!("install-asset:{}:{}", asset.module, asset.name));
            Ok(())
        }

        fn remove_asset(&self, asset: &AssetDescriptor) -> Result<(), String> {
            self.calls
                .lock()
                .unwrap()
                .push(format!("remove-asset:{}:{}", asset.module, asset.name));
            Ok(())
        }

        fn install_service(&self, service: &ServiceDescriptor) -> Result<(), String> {
            self.calls.lock().unwrap().push(format!(
                "install-service:{}:{}",
                service.module, service.name
            ));
            Ok(())
        }

        fn remove_service(&self, service: &ServiceDescriptor) -> Result<(), String> {
            self.calls.lock().unwrap().push(format!(
                "remove-service:{}:{}",
                service.module, service.name
            ));
            Ok(())
        }
    }

    #[test]
    fn profile_switch_apply_removes_leftover_assets_and_services() {
        let temp = TempDir::new("profile-switch");
        let loader = ModuleLoader::new(temp.path());
        let mut manifests = seed_manifests();
        for manifest in &mut manifests {
            match manifest.id.as_str() {
                "terminal" => {
                    manifest.assets.push(AssetRef {
                        name: "old-helper".to_owned(),
                        kind: AssetKind::Helper,
                        platforms: vec![Platform::Windows],
                    });
                    manifest.lifecycle_hooks =
                        vec![LifecycleHook::OnEnable, LifecycleHook::OnDisable];
                }
                "display.privacy" => {
                    manifest.services.push(ServiceRef {
                        name: "Rete Privacy".to_owned(),
                        kind: ServiceKind::Foreground,
                        platforms: vec![Platform::Windows],
                    });
                }
                _ => {}
            }
        }
        let installer = RecordingInstaller::default();
        let actions = loader
            .apply_profile_switch(
                &manifests,
                &[ModuleId::new("terminal")],
                &[ModuleId::new("display.privacy")],
                &[Platform::Windows],
                &installer,
            )
            .unwrap();
        assert_eq!(
            actions,
            vec![
                LifecycleAction::RemoveAsset(AssetDescriptor {
                    module: ModuleId::new("terminal"),
                    name: "old-helper".to_owned(),
                    kind: AssetKind::Helper,
                    platforms: vec![Platform::Windows],
                }),
                LifecycleAction::InstallService(ServiceDescriptor {
                    module: ModuleId::new("display.privacy"),
                    name: "Rete Privacy".to_owned(),
                    kind: ServiceKind::Foreground,
                    platforms: vec![Platform::Windows],
                }),
            ]
        );
        assert_eq!(
            installer.take(),
            vec![
                "remove-asset:terminal:old-helper",
                "install-service:display.privacy:Rete Privacy",
            ]
        );

        let actions = loader
            .apply_profile_switch(
                &manifests,
                &[ModuleId::new("display.privacy")],
                &[ModuleId::new("terminal")],
                &[Platform::Windows],
                &installer,
            )
            .unwrap();
        assert_eq!(
            actions,
            vec![
                LifecycleAction::RemoveService(ServiceDescriptor {
                    module: ModuleId::new("display.privacy"),
                    name: "Rete Privacy".to_owned(),
                    kind: ServiceKind::Foreground,
                    platforms: vec![Platform::Windows],
                }),
                LifecycleAction::InstallAsset(AssetDescriptor {
                    module: ModuleId::new("terminal"),
                    name: "old-helper".to_owned(),
                    kind: AssetKind::Helper,
                    platforms: vec![Platform::Windows],
                }),
            ]
        );
        assert_eq!(
            installer.take(),
            vec![
                "remove-service:display.privacy:Rete Privacy",
                "install-asset:terminal:old-helper",
            ]
        );

        let actions = loader
            .apply_profile_switch(
                &manifests,
                &[ModuleId::new("display.privacy")],
                &[],
                &[Platform::Windows],
                &installer,
            )
            .unwrap();
        assert!(matches!(
            actions.as_slice(),
            [LifecycleAction::RemoveService(_)]
        ));
        assert_eq!(
            installer.take(),
            vec!["remove-service:display.privacy:Rete Privacy"]
        );
    }

    include!("module_loader_recovery_tests.rs");
}
