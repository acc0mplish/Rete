//! One-time migration of local audit storage between a legacy and new path.
//!
//! Migration operates on an `audit.log` path in each storage directory and
//! treats `grants.log` and `audit.lock` as sidecars beside that log, matching
//! [`crate::paths`]. Default path resolution lives in [`crate::paths`]: the
//! automatic default-path migration from legacy `airhand` to `rete`
//! directories calls [`migrate_audit_storage`] with [`MigrationMode::Move`]
//! and [`ConflictPolicy::Fail`] via
//! [`crate::paths::ensure_default_audit_storage`]. Explicit callers (including
//! the `airhand-audit-migrate` CLI) still pass legacy and new paths explicitly.
//!
//! Safety semantics:
//!
//! * A live legacy or destination `audit.lock` serializes the migration; a
//!   stale lock is reclaimed by the existing lock protocol. Locks are removed
//!   after migration, so `audit.lock` itself is never copied as stale state.
//! * Files are staged in the destination directory, fsynced, permissioned to
//!   match the source, renamed into place and fsynced by directory.
//! * The destination bytes are read back and compared exactly with the legacy
//!   bytes. Incomplete trailing frames are preserved verbatim for startup
//!   recovery; other hash-chain corruption fails unless explicitly allowed.
//! * The legacy `grants.log` is parsed and validated under the locks using the
//!   same rules as [`crate::grant::GrantLedger`]. Malformed complete records
//!   and duplicate or conflicting request identifiers fail closed unless
//!   [`MigrationOptions::allow_corrupt_legacy`] is set. A truncated trailing
//!   frame remains recoverable and is preserved verbatim like the audit log.
//! * Directories created by the migration are given the private 0700 mode.
//!   An existing destination directory keeps its mode, including on failure.
//! * With [`MigrationMode::Move`], legacy files are removed only after the
//!   destination is durable and verified. A failure restores both destination
//!   and legacy state before returning an error.
//! * If both locations contain audit data, [`ConflictPolicy::Fail`] returns
//!   [`AuditError::MigrationConflict`] without changing anything. The caller
//!   must resolve the conflict explicitly, for example with
//!   [`ConflictPolicy::OverwriteNew`].
//!
//! A hard process or machine crash can leave completed destination files (each
//! individual file is complete, never partially written), an orphaned
//! temporary file, or a stale lock. A retry then observes a normal conflict.

use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use crate::engine::{VerifyFailure, VerifyResult, verify_bytes};
use crate::error::AuditError;
use crate::lock::{AuditLock, DEFAULT_LOCK_TIMEOUT};
use crate::paths::{audit_lock_path, enforce_directory_permissions, grant_ledger_path};

static TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);

#[cfg(test)]
static TEST_FAIL_AFTER_FIRST_LEGACY_REMOVAL: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

#[cfg(test)]
static TEST_CREATE_LEGACY_LOG_UNDER_LOCK: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

/// How legacy files are handled after a verified copy reaches the new path.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum MigrationMode {
    /// Copy legacy storage and leave the legacy files in place.
    #[default]
    Copy,
    /// Remove legacy files only after the destination is durable and verified.
    Move,
}

/// How an existing destination storage is handled.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum ConflictPolicy {
    /// Fail without changes when both legacy and destination storage exist.
    #[default]
    Fail,
    /// Replace destination `audit.log` and `grants.log` with the legacy set.
    ///
    /// This mirrors the legacy data files exactly: a destination data file
    /// that is absent from legacy storage is removed. The transient
    /// `audit.lock` sidecar is acquired rather than copied.
    OverwriteNew,
}

/// Configuration for [`migrate_audit_storage`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MigrationOptions {
    /// Copy legacy storage or move it after verification.
    pub mode: MigrationMode,
    /// Behavior when destination storage already exists.
    pub conflict_policy: ConflictPolicy,
    /// Wait budget for acquiring the legacy and destination audit locks.
    pub lock_timeout: Duration,
    /// Allow migrating legacy audit bytes whose hash chain fails verification
    /// for reasons other than an incomplete trailing frame, and legacy grant
    /// ledger bytes with malformed records or conflicting request identifiers.
    pub allow_corrupt_legacy: bool,
}

impl Default for MigrationOptions {
    fn default() -> Self {
        Self {
            mode: MigrationMode::Copy,
            conflict_policy: ConflictPolicy::Fail,
            lock_timeout: DEFAULT_LOCK_TIMEOUT,
            allow_corrupt_legacy: false,
        }
    }
}

/// Overall result of a migration request.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MigrationStatus {
    /// Legacy storage was absent; nothing was created or changed.
    NoLegacy,
    /// No legacy data existed, but a legacy lock sidecar was reclaimed/cleared.
    LockCleared,
    /// Legacy audit data was copied or moved to the new path.
    Migrated,
}

/// Per-file migration outcome.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FileMigration {
    /// Legacy file was absent and no destination file was changed.
    Absent,
    /// Legacy file was copied; the legacy file remains in place.
    Copied,
    /// Legacy file was copied and the legacy file was removed.
    Moved,
    /// Legacy file was absent, so an existing destination file was removed.
    RemovedFromNew,
}

/// Report returned by a successful migration.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MigrationReport {
    /// Overall outcome.
    pub status: MigrationStatus,
    /// Legacy audit log path supplied by the caller.
    pub legacy_log: PathBuf,
    /// New audit log path supplied by the caller.
    pub new_log: PathBuf,
    /// Outcome for `audit.log`.
    pub audit_log: FileMigration,
    /// Outcome for `grants.log`.
    pub grant_ledger: FileMigration,
    /// Whether a legacy `audit.lock` existed when migration started.
    pub legacy_lock_present: bool,
    /// Whether destination artifacts existed before a data migration.
    pub new_preexisting: bool,
    /// Bytes copied for `audit.log`, or zero when absent.
    pub audit_bytes: u64,
    /// Bytes copied for `grants.log`, or zero when absent.
    pub grant_bytes: u64,
    /// Verification of the migrated audit log bytes, when present.
    pub audit_verification: Option<VerifyResult>,
}

/// Migrates audit storage between two storage directories.
///
/// Each directory holds `audit.log` plus its `grants.log` and `audit.lock`
/// sidecars. Equivalent to calling [`migrate_audit_storage`] with
/// `<dir>/audit.log` for both directories.
pub fn migrate_audit_directories(
    legacy_dir: &Path,
    new_dir: &Path,
    options: &MigrationOptions,
) -> Result<MigrationReport, AuditError> {
    migrate_audit_storage(
        &legacy_dir.join("audit.log"),
        &new_dir.join("audit.log"),
        options,
    )
}

/// Migrates `audit.log`, `grants.log` and lock state from `legacy_log` to
/// `new_log`.
///
/// Both arguments name the audit log file; sidecars are derived with the
/// rules in [`crate::paths`]. The legacy and new storage directories must
/// differ because the sidecar names are fixed per directory.
pub fn migrate_audit_storage(
    legacy_log: &Path,
    new_log: &Path,
    options: &MigrationOptions,
) -> Result<MigrationReport, AuditError> {
    validate_path_pair(legacy_log, new_log)?;

    let legacy_grants = grant_ledger_path(legacy_log);
    let legacy_lock = audit_lock_path(legacy_log);

    let legacy_log_present = path_exists(legacy_log)?;
    let legacy_grants_present = path_exists(&legacy_grants)?;
    let legacy_lock_present = path_exists(&legacy_lock)?;

    if !legacy_log_present && !legacy_grants_present && !legacy_lock_present {
        return Ok(empty_report(legacy_log, new_log, MigrationStatus::NoLegacy));
    }

    if !legacy_log_present && !legacy_grants_present {
        // Only a lock sidecar exists: acquire it to wait out a live writer or
        // reclaim a stale one, then release it so legacy lock state is cleared.
        let guard = AuditLock::acquire_with_timeout(legacy_log, options.lock_timeout)?;
        #[cfg(test)]
        if TEST_CREATE_LEGACY_LOG_UNDER_LOCK.swap(false, Ordering::SeqCst) {
            fs::write(legacy_log, [])?;
        }
        // A legacy writer may have created data before releasing the lock or
        // between the preflight check and lock acquisition. Re-check under the
        // lock and fall through to the full migration below instead of
        // clearing the lock alone.
        if !path_exists(legacy_log)? && !path_exists(&legacy_grants)? {
            drop(guard);
            let _ = sync_directory(parent_dir(legacy_log));
            let mut report = empty_report(legacy_log, new_log, MigrationStatus::LockCleared);
            report.legacy_lock_present = legacy_lock_present;
            return Ok(report);
        }
        // The full path re-acquires both locks in canonical order and re-checks
        // the legacy data under them.
        drop(guard);
    }

    let new_grants = grant_ledger_path(new_log);
    let new_lock = audit_lock_path(new_log);

    let mut existing_destination = Vec::new();
    if path_exists(new_log)? {
        existing_destination.push(new_log.display().to_string());
    }
    if path_exists(&new_grants)? {
        existing_destination.push(new_grants.display().to_string());
    }
    if path_exists(&new_lock)? {
        existing_destination.push(new_lock.display().to_string());
    }
    let new_preexisting = !existing_destination.is_empty();
    if options.conflict_policy == ConflictPolicy::Fail && new_preexisting {
        return Err(AuditError::MigrationConflict(format!(
            "destination audit storage already exists: {}",
            existing_destination.join(", ")
        )));
    }

    let new_dir = parent_dir(new_log);
    let mut created_dirs = CreatedDirs::capture(new_dir)?;
    fs::create_dir_all(new_dir)?;
    created_dirs.enforce_private()?;

    let locks = acquire_migration_locks(legacy_log, new_log, options.lock_timeout)?;
    let mut temps = TemporaryPaths::default();

    let source_audit = read_artifact(legacy_log)?;
    let source_grants = read_artifact(&legacy_grants)?;
    if source_audit.is_none() && source_grants.is_none() {
        // The legacy data disappeared between the preflight check and taking
        // the lock. The locks (and any newly created destination directory)
        // are released by their guards on return.
        let mut report = empty_report(legacy_log, new_log, MigrationStatus::LockCleared);
        report.legacy_lock_present = legacy_lock_present;
        report.new_preexisting = new_preexisting;
        return Ok(report);
    }

    if options.conflict_policy == ConflictPolicy::Fail {
        let mut existing = Vec::new();
        if path_exists(new_log)? {
            existing.push(new_log.display().to_string());
        }
        if path_exists(&new_grants)? {
            existing.push(new_grants.display().to_string());
        }
        if !existing.is_empty() {
            return Err(AuditError::MigrationConflict(format!(
                "destination audit storage appeared during migration: {}",
                existing.join(", ")
            )));
        }
    }

    let audit_verification = match &source_audit {
        Some(data) => {
            let verify = verify_bytes(&data.bytes);
            if !verify.valid && !only_partial_tail(&verify) && !options.allow_corrupt_legacy {
                return Err(AuditError::Corrupt(format!(
                    "legacy audit log failed verification: {:?}",
                    verify.first_failure()
                )));
            }
            Some(verify)
        }
        None => None,
    };

    if let Some(data) = &source_grants
        && let Err(error) = crate::grant::validate_ledger_bytes(&data.bytes)
        && !options.allow_corrupt_legacy
    {
        return Err(error);
    }

    let target_audit_backup = read_artifact(new_log)?;
    let target_grants_backup = read_artifact(&new_grants)?;
    let backups = TargetBackups {
        audit: target_audit_backup,
        grants: target_grants_backup,
    };

    let mut staged: Vec<(PathBuf, PathBuf)> = Vec::new();
    if let Some(data) = &source_audit {
        let temp = stage_file(new_log, &data.bytes, &data.permissions)?;
        temps.push(temp.clone());
        staged.push((temp, new_log.to_path_buf()));
    }
    if let Some(data) = &source_grants {
        let temp = stage_file(&new_grants, &data.bytes, &data.permissions)?;
        temps.push(temp.clone());
        staged.push((temp, new_grants.clone()));
    }

    let mut removals: Vec<&Path> = Vec::new();
    if source_audit.is_none() && backups.audit.is_some() {
        removals.push(new_log);
    }
    if source_grants.is_none() && backups.grants.is_some() {
        removals.push(&new_grants);
    }

    let commit_result: Result<(), AuditError> = (|| {
        for (temp, target) in &staged {
            fs::rename(temp, target)?;
        }
        for path in &removals {
            match fs::remove_file(path) {
                Ok(()) => {}
                Err(error) if error.kind() == io::ErrorKind::NotFound => {}
                Err(error) => return Err(AuditError::Io(error)),
            }
        }
        sync_directory(new_dir)?;
        verify_destination(
            new_log,
            &new_grants,
            source_audit.as_ref(),
            source_grants.as_ref(),
        )
    })();
    if let Err(error) = commit_result {
        let rollback = restore_target_storage(new_log, &new_grants, &backups);
        return Err(combine_with_rollback(error, rollback));
    }

    if options.mode == MigrationMode::Move {
        let mut legacy_sources: Vec<&FileData> = Vec::new();
        if let Some(data) = &source_audit {
            legacy_sources.push(data);
        }
        if let Some(data) = &source_grants {
            legacy_sources.push(data);
        }
        let move_result = delete_legacy_sources(parent_dir(legacy_log), &legacy_sources);
        if let Err(error) = move_result {
            let rollback = restore_target_storage(new_log, &new_grants, &backups);
            return Err(combine_with_rollback(error, rollback));
        }
    }

    let audit_log_outcome = match (&source_audit, options.mode) {
        (Some(_), MigrationMode::Copy) => FileMigration::Copied,
        (Some(_), MigrationMode::Move) => FileMigration::Moved,
        (None, _) if backups.audit.is_some() => FileMigration::RemovedFromNew,
        (None, _) => FileMigration::Absent,
    };
    let grant_ledger_outcome = match (&source_grants, options.mode) {
        (Some(_), MigrationMode::Copy) => FileMigration::Copied,
        (Some(_), MigrationMode::Move) => FileMigration::Moved,
        (None, _) if backups.grants.is_some() => FileMigration::RemovedFromNew,
        (None, _) => FileMigration::Absent,
    };

    let report = MigrationReport {
        status: MigrationStatus::Migrated,
        legacy_log: legacy_log.to_path_buf(),
        new_log: new_log.to_path_buf(),
        audit_log: audit_log_outcome,
        grant_ledger: grant_ledger_outcome,
        legacy_lock_present,
        new_preexisting,
        audit_bytes: source_audit
            .as_ref()
            .map(|data| data.bytes.len() as u64)
            .unwrap_or(0),
        grant_bytes: source_grants
            .as_ref()
            .map(|data| data.bytes.len() as u64)
            .unwrap_or(0),
        audit_verification,
    };

    created_dirs.disarm();
    drop(locks);
    let _ = sync_directory(new_dir);
    let _ = sync_directory(parent_dir(legacy_log));
    Ok(report)
}

fn empty_report(legacy_log: &Path, new_log: &Path, status: MigrationStatus) -> MigrationReport {
    MigrationReport {
        status,
        legacy_log: legacy_log.to_path_buf(),
        new_log: new_log.to_path_buf(),
        audit_log: FileMigration::Absent,
        grant_ledger: FileMigration::Absent,
        legacy_lock_present: false,
        new_preexisting: false,
        audit_bytes: 0,
        grant_bytes: 0,
        audit_verification: None,
    }
}

#[derive(Clone, Debug)]
struct FileData {
    path: PathBuf,
    bytes: Vec<u8>,
    permissions: fs::Permissions,
}

struct TargetBackups {
    audit: Option<FileData>,
    grants: Option<FileData>,
}

struct MigrationLocks {
    _legacy: Option<AuditLock>,
    _target: Option<AuditLock>,
}

fn acquire_migration_locks(
    legacy_log: &Path,
    new_log: &Path,
    timeout: Duration,
) -> Result<MigrationLocks, AuditError> {
    let mut order: Vec<(PathBuf, &Path, bool)> = vec![
        (
            absolute_normalized(&audit_lock_path(legacy_log))?,
            legacy_log,
            true,
        ),
        (
            absolute_normalized(&audit_lock_path(new_log))?,
            new_log,
            false,
        ),
    ];
    order.sort_by(|left, right| left.0.cmp(&right.0));

    let mut locks = MigrationLocks {
        _legacy: None,
        _target: None,
    };
    for (_, log_path, is_legacy) in order {
        let guard = AuditLock::acquire_with_timeout(log_path, timeout)?;
        if is_legacy {
            locks._legacy = Some(guard);
        } else {
            locks._target = Some(guard);
        }
    }
    Ok(locks)
}

fn validate_path_pair(legacy_log: &Path, new_log: &Path) -> Result<(), AuditError> {
    if legacy_log.file_name().is_none() || new_log.file_name().is_none() {
        return Err(AuditError::Path(
            "audit log paths must name a file".to_owned(),
        ));
    }
    let legacy_abs = absolute_normalized(legacy_log)?;
    let new_abs = absolute_normalized(new_log)?;
    if legacy_abs == new_abs {
        return Err(AuditError::Path(format!(
            "legacy and new audit log paths are identical: {}",
            legacy_log.display()
        )));
    }

    let legacy_dir = parent_dir(legacy_log);
    let new_dir = parent_dir(new_log);
    if absolute_normalized(legacy_dir)? == absolute_normalized(new_dir)? {
        return Err(AuditError::Path(format!(
            "legacy and new audit storage share directory {}; sidecar files would collide",
            legacy_dir.display()
        )));
    }
    if let (Ok(legacy_canonical), Ok(new_canonical)) =
        (fs::canonicalize(legacy_dir), fs::canonicalize(new_dir))
        && legacy_canonical == new_canonical
    {
        return Err(AuditError::Path(format!(
            "legacy and new audit storage directories resolve to the same location: {}",
            legacy_dir.display()
        )));
    }
    if let (Ok(legacy_canonical), Ok(new_canonical)) =
        (fs::canonicalize(legacy_log), fs::canonicalize(new_log))
        && legacy_canonical == new_canonical
    {
        return Err(AuditError::Path(format!(
            "legacy and new audit log paths resolve to the same file: {}",
            legacy_log.display()
        )));
    }
    Ok(())
}

fn absolute_normalized(path: &Path) -> Result<PathBuf, AuditError> {
    let absolute = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()?.join(path)
    };
    let mut normalized = PathBuf::new();
    for component in absolute.components() {
        match component {
            Component::Prefix(prefix) => normalized.push(prefix.as_os_str()),
            Component::RootDir => normalized.push(component.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => {
                normalized.pop();
            }
            Component::Normal(part) => normalized.push(part),
        }
    }
    Ok(normalized)
}

fn parent_dir(path: &Path) -> &Path {
    match path.parent() {
        Some(parent) if !parent.as_os_str().is_empty() => parent,
        _ => Path::new("."),
    }
}

fn path_exists(path: &Path) -> Result<bool, AuditError> {
    match fs::symlink_metadata(path) {
        Ok(_) => Ok(true),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(AuditError::Io(error)),
    }
}

fn read_artifact(path: &Path) -> Result<Option<FileData>, AuditError> {
    let metadata = match fs::metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(AuditError::Io(error)),
    };
    if !metadata.is_file() {
        return Err(AuditError::Path(format!(
            "audit storage path is not a regular file: {}",
            path.display()
        )));
    }
    let bytes = fs::read(path)?;
    Ok(Some(FileData {
        path: path.to_path_buf(),
        bytes,
        permissions: metadata.permissions(),
    }))
}

fn only_partial_tail(verify: &VerifyResult) -> bool {
    !verify.valid
        && !verify.failures.is_empty()
        && verify
            .failures
            .iter()
            .all(|failure| matches!(failure, VerifyFailure::TailPartial { .. }))
}

fn stage_file(
    target_path: &Path,
    bytes: &[u8],
    permissions: &fs::Permissions,
) -> Result<PathBuf, AuditError> {
    let parent = parent_dir(target_path);
    let name = target_path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("audit-storage");
    let counter = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
    let temp_path = parent.join(format!(
        ".{name}.migrate.{}.{}.{counter}",
        std::process::id(),
        now_nanos()
    ));

    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let result = (|| -> Result<(), AuditError> {
        let mut file = options.open(&temp_path)?;
        file.write_all(bytes)?;
        fs::set_permissions(&temp_path, permissions.clone())?;
        file.sync_all()?;
        drop(file);
        let readback = fs::read(&temp_path)?;
        if readback != bytes {
            return Err(AuditError::Migration(format!(
                "staged file verification failed for {}",
                target_path.display()
            )));
        }
        Ok(())
    })();
    if let Err(error) = result {
        let _ = fs::remove_file(&temp_path);
        return Err(error);
    }
    Ok(temp_path)
}

fn verify_destination(
    new_log: &Path,
    new_grants: &Path,
    source_audit: Option<&FileData>,
    source_grants: Option<&FileData>,
) -> Result<(), AuditError> {
    verify_destination_file(new_log, source_audit, "audit.log")?;
    verify_destination_file(new_grants, source_grants, "grants.log")
}

fn verify_destination_file(
    path: &Path,
    source: Option<&FileData>,
    label: &str,
) -> Result<(), AuditError> {
    match source {
        Some(source) => {
            let bytes = match fs::read(path) {
                Ok(bytes) => bytes,
                Err(error) if error.kind() == io::ErrorKind::NotFound => {
                    return Err(AuditError::Migration(format!(
                        "destination {label} missing after migration: {}",
                        path.display()
                    )));
                }
                Err(error) => return Err(AuditError::Io(error)),
            };
            if bytes != source.bytes {
                return Err(AuditError::Migration(format!(
                    "destination {label} bytes differ from legacy: {}",
                    path.display()
                )));
            }
        }
        None => match fs::metadata(path) {
            Ok(_) => {
                return Err(AuditError::Migration(format!(
                    "destination {label} should be absent after migration: {}",
                    path.display()
                )));
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(AuditError::Io(error)),
        },
    }
    Ok(())
}

fn delete_legacy_sources(legacy_dir: &Path, sources: &[&FileData]) -> Result<(), AuditError> {
    let mut removed: Vec<&FileData> = Vec::new();
    let result: Result<(), AuditError> = (|| {
        for source in sources {
            match fs::remove_file(&source.path) {
                Ok(()) => {}
                Err(error) if error.kind() == io::ErrorKind::NotFound => {}
                Err(error) => return Err(AuditError::Io(error)),
            }
            removed.push(source);
            #[cfg(test)]
            if removed.len() == 1
                && TEST_FAIL_AFTER_FIRST_LEGACY_REMOVAL.swap(false, Ordering::SeqCst)
            {
                return Err(AuditError::Io(io::Error::other(
                    "injected legacy removal failure",
                )));
            }
        }
        sync_directory(legacy_dir)
    })();
    if let Err(error) = result {
        let restore = restore_legacy_files(legacy_dir, &removed);
        return Err(combine_with_rollback(error, restore));
    }
    Ok(())
}

fn restore_legacy_files(legacy_dir: &Path, removed: &[&FileData]) -> Result<(), AuditError> {
    for source in removed {
        write_file_durable_atomic(&source.path, &source.bytes, &source.permissions)?;
    }
    sync_directory(legacy_dir)
}

fn restore_target_storage(
    new_log: &Path,
    new_grants: &Path,
    backups: &TargetBackups,
) -> Result<(), AuditError> {
    restore_target_file(new_log, backups.audit.as_ref())?;
    restore_target_file(new_grants, backups.grants.as_ref())?;
    sync_directory(parent_dir(new_log))
}

fn restore_target_file(path: &Path, backup: Option<&FileData>) -> Result<(), AuditError> {
    match backup {
        Some(data) => write_file_durable_atomic(path, &data.bytes, &data.permissions),
        None => match fs::remove_file(path) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(AuditError::Io(error)),
        },
    }
}

fn write_file_durable_atomic(
    path: &Path,
    bytes: &[u8],
    permissions: &fs::Permissions,
) -> Result<(), AuditError> {
    let temp = stage_file(path, bytes, permissions)?;
    if let Err(error) = fs::rename(&temp, path) {
        let _ = fs::remove_file(&temp);
        return Err(AuditError::Io(error));
    }
    sync_directory(parent_dir(path))
}

fn combine_with_rollback(
    operation_error: AuditError,
    rollback: Result<(), AuditError>,
) -> AuditError {
    match rollback {
        Ok(()) => operation_error,
        Err(rollback_error) => AuditError::Migration(format!(
            "{operation_error}; rollback failed: {rollback_error}"
        )),
    }
}

fn sync_directory(path: &Path) -> Result<(), AuditError> {
    #[cfg(unix)]
    {
        let directory = File::open(path)?;
        directory.sync_all()?;
    }
    #[cfg(not(unix))]
    {
        let _ = path;
    }
    Ok(())
}

fn now_nanos() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos()
}

#[derive(Default)]
struct TemporaryPaths {
    paths: Vec<PathBuf>,
}

impl TemporaryPaths {
    fn push(&mut self, path: PathBuf) {
        self.paths.push(path);
    }
}

impl Drop for TemporaryPaths {
    fn drop(&mut self) {
        for path in &self.paths {
            let _ = fs::remove_file(path);
        }
    }
}

struct CreatedDirs {
    dirs: Vec<PathBuf>,
}

impl CreatedDirs {
    fn capture(dir: &Path) -> Result<Self, AuditError> {
        let mut dirs = Vec::new();
        let mut current = Some(dir);
        while let Some(path) = current {
            if path.as_os_str().is_empty() {
                break;
            }
            match fs::symlink_metadata(path) {
                Ok(_) => break,
                Err(error) if error.kind() == io::ErrorKind::NotFound => {
                    dirs.push(path.to_path_buf());
                    current = path
                        .parent()
                        .filter(|parent| !parent.as_os_str().is_empty());
                }
                Err(error) => return Err(AuditError::Io(error)),
            }
        }
        Ok(Self { dirs })
    }

    fn disarm(&mut self) {
        self.dirs.clear();
    }

    fn enforce_private(&self) -> Result<(), AuditError> {
        for dir in &self.dirs {
            if dir != Path::new(".") {
                enforce_directory_permissions(dir)?;
            }
        }
        Ok(())
    }
}

impl Drop for CreatedDirs {
    fn drop(&mut self) {
        for dir in &self.dirs {
            let _ = fs::remove_dir(dir);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TempDir(PathBuf);

    impl TempDir {
        fn new(label: &str) -> Self {
            let path = std::env::temp_dir().join(format!(
                "airhand-audit-migrate-unit-{label}-{}-{}",
                std::process::id(),
                now_nanos()
            ));
            fs::create_dir_all(&path).unwrap();
            Self(path)
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn lock_only_preflight_falls_through_when_legacy_data_appears_under_lock() {
        let temp = TempDir::new("lock-race");
        let legacy_dir = temp.0.join("legacy");
        let new_dir = temp.0.join("rete");
        fs::create_dir_all(&legacy_dir).unwrap();
        let legacy_log = legacy_dir.join("audit.log");
        let legacy_lock = audit_lock_path(&legacy_log);
        fs::write(&legacy_lock, "pid=0\nstarted_at=0\ntoken=stale\n").unwrap();
        assert!(!legacy_log.exists());

        TEST_CREATE_LEGACY_LOG_UNDER_LOCK.store(true, Ordering::SeqCst);
        let new_log = new_dir.join("audit.log");
        let report =
            migrate_audit_storage(&legacy_log, &new_log, &MigrationOptions::default()).unwrap();
        assert!(!TEST_CREATE_LEGACY_LOG_UNDER_LOCK.load(Ordering::SeqCst));
        assert_eq!(report.status, MigrationStatus::Migrated);
        assert_eq!(report.audit_log, FileMigration::Copied);
        assert_eq!(report.grant_ledger, FileMigration::Absent);
        assert!(report.legacy_lock_present);
        assert_eq!(fs::read(&new_log).unwrap(), b"");
        assert!(!legacy_lock.exists());
        assert!(!audit_lock_path(&new_log).exists());
    }

    #[test]
    fn failure_after_legacy_removal_restores_target_and_legacy() {
        let temp = TempDir::new("rollback");

        // Scenario A: explicit overwrite of existing destination data.
        let legacy_dir = temp.0.join("legacy-overwrite");
        let new_dir = temp.0.join("new-overwrite");
        fs::create_dir_all(&legacy_dir).unwrap();
        fs::create_dir_all(&new_dir).unwrap();
        let legacy_log = legacy_dir.join("audit.log");
        let legacy_grants = legacy_dir.join("grants.log");
        let new_log = new_dir.join("audit.log");
        let new_grants = new_dir.join("grants.log");
        fs::write(&legacy_log, []).unwrap();
        fs::write(&legacy_grants, b"legacy-grants").unwrap();
        fs::write(&new_log, b"old-target-audit").unwrap();
        fs::write(&new_grants, b"old-target-grants").unwrap();

        TEST_FAIL_AFTER_FIRST_LEGACY_REMOVAL.store(true, Ordering::SeqCst);
        let options = MigrationOptions {
            mode: MigrationMode::Move,
            conflict_policy: ConflictPolicy::OverwriteNew,
            ..MigrationOptions::default()
        };
        let error = migrate_audit_storage(&legacy_log, &new_log, &options).unwrap_err();
        assert!(matches!(error, AuditError::Io(_)), "{error:?}");
        assert!(!TEST_FAIL_AFTER_FIRST_LEGACY_REMOVAL.load(Ordering::SeqCst));
        assert_eq!(fs::read(&legacy_log).unwrap(), b"");
        assert_eq!(fs::read(&legacy_grants).unwrap(), b"legacy-grants");
        assert_eq!(fs::read(&new_log).unwrap(), b"old-target-audit");
        assert_eq!(fs::read(&new_grants).unwrap(), b"old-target-grants");
        assert!(!audit_lock_path(&legacy_log).exists());
        assert!(!audit_lock_path(&new_log).exists());

        // Scenario B: fresh destination; rollback removes created files and dir.
        let legacy_dir = temp.0.join("legacy-fresh");
        let new_dir = temp.0.join("new-fresh");
        fs::create_dir_all(&legacy_dir).unwrap();
        let legacy_log = legacy_dir.join("audit.log");
        let legacy_grants = legacy_dir.join("grants.log");
        let new_log = new_dir.join("audit.log");
        let new_grants = new_dir.join("grants.log");
        fs::write(&legacy_log, []).unwrap();
        fs::write(&legacy_grants, b"legacy-grants").unwrap();

        TEST_FAIL_AFTER_FIRST_LEGACY_REMOVAL.store(true, Ordering::SeqCst);
        let options = MigrationOptions {
            mode: MigrationMode::Move,
            conflict_policy: ConflictPolicy::Fail,
            ..MigrationOptions::default()
        };
        let error = migrate_audit_storage(&legacy_log, &new_log, &options).unwrap_err();
        assert!(matches!(error, AuditError::Io(_)), "{error:?}");
        assert!(!TEST_FAIL_AFTER_FIRST_LEGACY_REMOVAL.load(Ordering::SeqCst));
        assert_eq!(fs::read(&legacy_log).unwrap(), b"");
        assert_eq!(fs::read(&legacy_grants).unwrap(), b"legacy-grants");
        assert!(!new_log.exists());
        assert!(!new_grants.exists());
        assert!(!new_dir.exists());
        assert!(!audit_lock_path(&legacy_log).exists());
    }
}
