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
//!   directory is snapshotted first; on executor or state-write failure the
//!   snapshot is restored, the old data is preserved, the module is marked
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

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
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
const DOWNGRADE_BACKUP_DIR: &str = ".backups";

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
        /// Whether a data directory existed before deletion.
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
    /// Whether a module data directory existed and was removed.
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
        let backup = self.backup_dir(BACKUP_DIR, &manifest.id);
        if let Err(error) = copy_tree(dir, &backup) {
            return self
                .mark_unavailable(&manifest.id, format!("migration backup failed: {error}"));
        }
        if let Err(error) = fs::create_dir_all(dir) {
            let _ = remove_path(&backup);
            return self.mark_unavailable(
                &manifest.id,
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
        let _ = remove_path(&backup);
        ModuleLoadStatus::Migrated {
            from,
            to,
            path: migration.path,
        }
    }

    fn rollback_unavailable(
        &self,
        module: &ModuleId,
        dir: &Path,
        backup: &Path,
        detail: String,
    ) -> ModuleLoadStatus {
        let rollback = (|| -> Result<(), String> {
            remove_path(dir)?;
            copy_tree(backup, dir)?;
            Ok(())
        })();
        let _ = remove_path(backup);
        let detail = match rollback {
            Ok(()) => detail,
            Err(error) => format!("{detail}; rollback failed: {error}"),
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
                let backup = self.backup_dir(DOWNGRADE_BACKUP_DIR, &manifest.id);
                if let Err(error) = copy_tree(dir, &backup) {
                    return self.mark_unavailable(
                        &manifest.id,
                        format!("downgrade backup failed: {error}"),
                    );
                }
                let reset = (|| -> Result<(), String> {
                    remove_path(dir)?;
                    write_versions(dir, to)?;
                    Ok(())
                })();
                if let Err(error) = reset {
                    let _ = remove_path(dir);
                    let _ = copy_tree(&backup, dir);
                    let _ = remove_path(&backup);
                    return self.mark_unavailable(
                        &manifest.id,
                        format!("downgrade reset failed: {error}"),
                    );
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

    /// Applies the manifest `data_retention` policy when a module is disabled
    /// at Unix time `now`.
    pub(crate) fn disable_module_at(
        &self,
        manifest: &ModuleManifest,
        now: u64,
    ) -> Result<RetentionOutcome, String> {
        let dir = self.module_dir(&manifest.id)?;
        match disable_retention(manifest) {
            DisableRetention::Keep => Ok(RetentionOutcome::Kept),
            DisableRetention::Delete => {
                let existed = dir.exists();
                remove_path(&dir)?;
                Ok(RetentionOutcome::Deleted { existed })
            }
            DisableRetention::KeepDays(days) => {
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
                let deleted = dir.exists();
                remove_path(&dir)?;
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
/// Zero-version seed modules initialize without creating data directories.
/// Any manifest that later bumps a revision without a concrete executor is
/// marked `temporarily_unavailable` and audited; downgrades default to the
/// non-destructive read-only policy until per-module downgrade choices are
/// decided.
pub(crate) fn load_startup_manifests() {
    let Some(loader) = startup_loader() else {
        return;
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
    for outcome in report.outcomes {
        if let ModuleLoadStatus::TemporarilyUnavailable { detail } = outcome.status {
            warn!(
                module = outcome.module.as_str(),
                detail, "module is temporarily unavailable"
            );
        }
    }
}

fn read_versions(dir: &Path) -> Result<Option<ModuleVersions>, String> {
    let path = dir.join(STATE_FILE);
    match fs::read_to_string(&path) {
        Ok(text) => {
            let stored: StoredVersions = serde_json::from_str(&text).map_err(|error| {
                format!("invalid module state file {}: {error}", path.display())
            })?;
            Ok(Some(stored.into()))
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            if dir.exists() {
                Ok(Some(ModuleVersions::ZERO))
            } else {
                Ok(None)
            }
        }
        Err(error) => Err(format!(
            "cannot read module state file {}: {error}",
            path.display()
        )),
    }
}

fn write_versions(dir: &Path, versions: ModuleVersions) -> Result<(), String> {
    fs::create_dir_all(dir).map_err(|error| format!("module directory create failed: {error}"))?;
    let stored: StoredVersions = versions.into();
    let bytes = serde_json::to_vec_pretty(&stored).map_err(|error| error.to_string())?;
    let tmp = dir.join(STATE_TMP_FILE);
    fs::write(&tmp, bytes).map_err(|error| format!("module state write failed: {error}"))?;
    fs::rename(&tmp, dir.join(STATE_FILE))
        .map_err(|error| format!("module state replace failed: {error}"))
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
}
