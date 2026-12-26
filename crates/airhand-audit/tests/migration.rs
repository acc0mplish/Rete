//! Audit storage path migration tests: copies, moves, lock sidecars, conflicts,
//! partial-tail preservation, corruption handling and the operator CLI.

mod common;

use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

use airhand_audit::lock::{AuditLock, now_unix_secs};
use airhand_audit::migrate::{
    ConflictPolicy, FileMigration, MigrationMode, MigrationOptions, MigrationStatus,
    migrate_audit_storage,
};
use airhand_audit::paths::{
    AuditPlatform, AuditScope, PathRoots, ensure_default_audit_storage, resolve_audit_log_path,
    resolve_legacy_audit_log_path,
};
use airhand_audit::{
    AuditError, AuditEventValue, AuditLog, GrantConsumption, GrantLedger, GrantVerdict, ReasonCode,
    VerifyFailure, audit_lock_path, grant_ledger_path, verify_bytes,
};
use common::TempDir;

const PEER: [u8; 16] = [0x11; 16];
const SESSION: [u8; 16] = [0x22; 16];

fn dead_pid() -> u32 {
    let mut child = std::process::Command::new("true").spawn().unwrap();
    let pid = child.id();
    let _ = child.wait();
    pid
}

fn seed_audit_log(log_path: &Path) -> [u8; 32] {
    let log = AuditLog::open(log_path).unwrap();
    let first = log
        .append_event(
            100,
            AuditEventValue::SessionStart,
            "",
            None,
            PEER,
            SESSION,
            Vec::new(),
        )
        .unwrap()
        .written
        .unwrap();
    let second = log
        .append_event(
            101,
            AuditEventValue::ModuleDenied,
            "terminal",
            Some(ReasonCode::PolicyDenied),
            PEER,
            SESSION,
            Vec::new(),
        )
        .unwrap()
        .written
        .unwrap();
    assert_eq!(second.prev_hash, first.hash);
    second.hash
}

fn grant_request(id: u8) -> GrantConsumption {
    GrantConsumption {
        request_id: [id; 16],
        org_id: [0x0A; 16],
        session_nonce: [0x0B; 16],
        module: "terminal".to_owned(),
        params_hash: [0xA1; 32],
        peer_key_hash: [0xB2; 32],
        expires_at: 1_000,
    }
}

#[cfg(unix)]
fn mode_of(path: &Path) -> u32 {
    use std::os::unix::fs::PermissionsExt;
    fs::metadata(path).unwrap().permissions().mode() & 0o777
}

fn corrupt_grant_ledger() -> Vec<u8> {
    let mut bytes = Vec::new();
    bytes.extend_from_slice(&2u32.to_be_bytes());
    bytes.extend_from_slice(&[0xff, 0xff]);
    bytes
}

fn duplicate_request_grant_ledger(legacy_log: &Path) -> Vec<u8> {
    let ledger = GrantLedger::open(legacy_log).unwrap();
    assert_eq!(
        ledger.consume(&grant_request(7), 100).unwrap(),
        GrantVerdict::Consumed { consumed_at: 100 }
    );
    drop(ledger);
    let valid = fs::read(grant_ledger_path(legacy_log)).unwrap();
    let mut duplicate = valid.clone();
    duplicate.extend_from_slice(&valid);
    duplicate
}

fn assert_corrupt_grant_ledger_fails_then_allows(
    label: &str,
    build_grants: impl FnOnce(&Path) -> Vec<u8>,
) {
    let temp = TempDir::new(label);
    let legacy_dir = temp.join("airhand");
    let new_dir = temp.join("rete");
    let legacy_log = legacy_dir.join("audit.log");
    seed_audit_log(&legacy_log);
    let corrupt = build_grants(&legacy_log);
    let legacy_grants = legacy_dir.join("grants.log");
    fs::write(&legacy_grants, &corrupt).unwrap();
    let audit_bytes = fs::read(&legacy_log).unwrap();

    let new_log = new_dir.join("audit.log");
    let error =
        migrate_audit_storage(&legacy_log, &new_log, &MigrationOptions::default()).unwrap_err();
    assert!(matches!(error, AuditError::GrantCorrupt(_)), "{error:?}");
    assert_eq!(fs::read(&legacy_log).unwrap(), audit_bytes);
    assert_eq!(fs::read(&legacy_grants).unwrap(), corrupt);
    assert!(!new_dir.exists());
    assert!(!audit_lock_path(&legacy_log).exists());

    let options = MigrationOptions {
        allow_corrupt_legacy: true,
        ..MigrationOptions::default()
    };
    let report = migrate_audit_storage(&legacy_log, &new_log, &options).unwrap();
    assert_eq!(report.status, MigrationStatus::Migrated);
    assert_eq!(report.audit_log, FileMigration::Copied);
    assert_eq!(report.grant_ledger, FileMigration::Copied);
    assert_eq!(report.grant_bytes, corrupt.len() as u64);
    assert_eq!(fs::read(&new_log).unwrap(), audit_bytes);
    assert_eq!(fs::read(new_dir.join("grants.log")).unwrap(), corrupt);
    assert!(!audit_lock_path(&legacy_log).exists());
    assert!(!audit_lock_path(&new_log).exists());
}

#[test]
fn corrupt_legacy_grant_ledger_fails_by_default_and_can_be_allowed() {
    assert_corrupt_grant_ledger_fails_then_allows("migrate-grants-corrupt", |_| {
        corrupt_grant_ledger()
    });
}

#[test]
fn conflicting_duplicate_grant_request_fails_by_default_and_can_be_allowed() {
    assert_corrupt_grant_ledger_fails_then_allows("migrate-grants-duplicate", |legacy_log| {
        duplicate_request_grant_ledger(legacy_log)
    });
}

#[cfg(unix)]
#[test]
fn preexisting_destination_directory_mode_is_preserved() {
    use std::os::unix::fs::PermissionsExt;

    let temp = TempDir::new("migrate-shared-dir");
    let legacy_dir = temp.join("airhand");
    let shared_dir = temp.join("shared");
    let legacy_log = legacy_dir.join("audit.log");
    seed_audit_log(&legacy_log);
    fs::create_dir_all(&shared_dir).unwrap();
    fs::set_permissions(&shared_dir, fs::Permissions::from_mode(0o755)).unwrap();
    assert_eq!(mode_of(&shared_dir), 0o755);

    let new_log = shared_dir.join("audit.log");
    let report =
        migrate_audit_storage(&legacy_log, &new_log, &MigrationOptions::default()).unwrap();
    assert_eq!(report.status, MigrationStatus::Migrated);
    assert_eq!(mode_of(&shared_dir), 0o755);
    assert_eq!(mode_of(&new_log), 0o600);

    // A migration failure must also leave an existing shared directory mode
    // untouched.
    let legacy_fail_dir = temp.join("airhand-fail");
    let shared_fail_dir = temp.join("shared-fail");
    let legacy_fail_log = legacy_fail_dir.join("audit.log");
    seed_audit_log(&legacy_fail_log);
    fs::write(legacy_fail_dir.join("grants.log"), corrupt_grant_ledger()).unwrap();
    fs::create_dir_all(&shared_fail_dir).unwrap();
    fs::set_permissions(&shared_fail_dir, fs::Permissions::from_mode(0o755)).unwrap();

    let error = migrate_audit_storage(
        &legacy_fail_log,
        &shared_fail_dir.join("audit.log"),
        &MigrationOptions::default(),
    )
    .unwrap_err();
    assert!(matches!(error, AuditError::GrantCorrupt(_)), "{error:?}");
    assert_eq!(mode_of(&shared_fail_dir), 0o755);
}

#[test]
fn copy_mode_preserves_bytes_permissions_chain_and_grant_ledger() {
    let temp = TempDir::new("migrate-copy");
    let legacy_dir = temp.join("airhand");
    let new_dir = temp.join("rete");
    let legacy_log = legacy_dir.join("audit.log");
    let tip = seed_audit_log(&legacy_log);
    let grant = grant_request(1);
    let ledger = GrantLedger::open(&legacy_log).unwrap();
    assert_eq!(
        ledger.consume(&grant, 100).unwrap(),
        GrantVerdict::Consumed { consumed_at: 100 }
    );
    drop(ledger);

    let legacy_bytes = fs::read(&legacy_log).unwrap();
    let legacy_grants_bytes = fs::read(legacy_dir.join("grants.log")).unwrap();
    let new_log = new_dir.join("audit.log");
    let report =
        migrate_audit_storage(&legacy_log, &new_log, &MigrationOptions::default()).unwrap();

    assert_eq!(report.status, MigrationStatus::Migrated);
    assert_eq!(report.audit_log, FileMigration::Copied);
    assert_eq!(report.grant_ledger, FileMigration::Copied);
    assert_eq!(report.audit_bytes, legacy_bytes.len() as u64);
    assert_eq!(report.grant_bytes, legacy_grants_bytes.len() as u64);
    assert!(!report.legacy_lock_present);
    assert!(!report.new_preexisting);
    let verify = report.audit_verification.as_ref().unwrap();
    assert!(verify.valid);
    assert_eq!(verify.complete_frames, 2);

    let new_grants = new_dir.join("grants.log");
    assert_eq!(fs::read(&new_log).unwrap(), legacy_bytes);
    assert_eq!(fs::read(&new_grants).unwrap(), legacy_grants_bytes);
    assert!(verify_bytes(&fs::read(&new_log).unwrap()).valid);
    assert_eq!(fs::read(&legacy_log).unwrap(), legacy_bytes);
    assert_eq!(
        fs::read(legacy_dir.join("grants.log")).unwrap(),
        legacy_grants_bytes
    );
    assert!(!audit_lock_path(&legacy_log).exists());
    assert!(!audit_lock_path(&new_log).exists());
    #[cfg(unix)]
    {
        assert_eq!(mode_of(&new_dir), 0o700);
        assert_eq!(mode_of(&new_log), 0o600);
        assert_eq!(mode_of(&new_grants), 0o600);
    }

    let log = AuditLog::open(&new_log).unwrap();
    let next = log
        .append_event(
            102,
            AuditEventValue::SessionEnd,
            "",
            None,
            PEER,
            SESSION,
            Vec::new(),
        )
        .unwrap()
        .written
        .unwrap();
    assert_eq!(next.prev_hash, tip);
    let verification = log.verify().unwrap();
    assert!(verification.valid);
    assert_eq!(verification.complete_frames, 3);

    let ledger = GrantLedger::open(&new_log).unwrap();
    assert_eq!(
        ledger.consume(&grant, 101).unwrap(),
        GrantVerdict::AlreadyConsumed { consumed_at: 100 }
    );
}

#[test]
fn move_mode_reclaims_stale_lock_and_removes_legacy_only_after_copy() {
    let temp = TempDir::new("migrate-move");
    let legacy_dir = temp.join("airhand");
    let new_dir = temp.join("rete");
    let legacy_log = legacy_dir.join("audit.log");
    let tip = seed_audit_log(&legacy_log);
    let grant = grant_request(2);
    let ledger = GrantLedger::open(&legacy_log).unwrap();
    assert_eq!(
        ledger.consume(&grant, 100).unwrap(),
        GrantVerdict::Consumed { consumed_at: 100 }
    );
    drop(ledger);
    let legacy_bytes = fs::read(&legacy_log).unwrap();
    let legacy_grants_bytes = fs::read(legacy_dir.join("grants.log")).unwrap();

    let stale_lock_path = audit_lock_path(&legacy_log);
    fs::write(
        &stale_lock_path,
        format!(
            "pid={}\nstarted_at={}\ntoken=stale\n",
            dead_pid(),
            now_unix_secs() - 61
        ),
    )
    .unwrap();

    let options = MigrationOptions {
        mode: MigrationMode::Move,
        ..MigrationOptions::default()
    };
    let new_log = new_dir.join("audit.log");
    let report = migrate_audit_storage(&legacy_log, &new_log, &options).unwrap();
    assert_eq!(report.status, MigrationStatus::Migrated);
    assert_eq!(report.audit_log, FileMigration::Moved);
    assert_eq!(report.grant_ledger, FileMigration::Moved);
    assert!(report.legacy_lock_present);
    assert_eq!(fs::read(&new_log).unwrap(), legacy_bytes);
    assert_eq!(
        fs::read(new_dir.join("grants.log")).unwrap(),
        legacy_grants_bytes
    );
    assert!(!legacy_log.exists());
    assert!(!legacy_dir.join("grants.log").exists());
    assert!(!stale_lock_path.exists());
    assert!(!audit_lock_path(&new_log).exists());

    let log = AuditLog::open(&new_log).unwrap();
    let next = log
        .append_event(
            105,
            AuditEventValue::SessionEnd,
            "",
            None,
            PEER,
            SESSION,
            Vec::new(),
        )
        .unwrap()
        .written
        .unwrap();
    assert_eq!(next.prev_hash, tip);
    assert!(log.verify().unwrap().valid);
    let ledger = GrantLedger::open(&new_log).unwrap();
    assert_eq!(
        ledger.consume(&grant, 105).unwrap(),
        GrantVerdict::AlreadyConsumed { consumed_at: 100 }
    );
}

#[test]
fn active_legacy_lock_blocks_migration_and_leaves_storage_unchanged() {
    let temp = TempDir::new("migrate-active-legacy");
    let legacy_dir = temp.join("airhand");
    let new_dir = temp.join("rete");
    let legacy_log = legacy_dir.join("audit.log");
    seed_audit_log(&legacy_log);
    let legacy_bytes = fs::read(&legacy_log).unwrap();
    let holder = AuditLock::acquire(&legacy_log).unwrap();
    let options = MigrationOptions {
        mode: MigrationMode::Move,
        lock_timeout: Duration::from_millis(20),
        ..MigrationOptions::default()
    };
    let new_log = new_dir.join("audit.log");
    let error = migrate_audit_storage(&legacy_log, &new_log, &options).unwrap_err();
    assert!(matches!(error, AuditError::LockBusy), "{error:?}");
    assert_eq!(fs::read(&legacy_log).unwrap(), legacy_bytes);
    assert!(!new_dir.exists());
    assert!(audit_lock_path(&legacy_log).exists());
    drop(holder);
    assert!(!audit_lock_path(&legacy_log).exists());

    let report = migrate_audit_storage(&legacy_log, &new_log, &options).unwrap();
    assert_eq!(report.audit_log, FileMigration::Moved);
    assert!(!legacy_log.exists());
    assert_eq!(fs::read(&new_log).unwrap(), legacy_bytes);
}

#[test]
fn conflict_when_both_exist_requires_explicit_overwrite_resolution() {
    let temp = TempDir::new("migrate-conflict");
    let legacy_dir = temp.join("airhand");
    let new_dir = temp.join("rete");
    let legacy_log = legacy_dir.join("audit.log");
    seed_audit_log(&legacy_log);
    let legacy_bytes = fs::read(&legacy_log).unwrap();

    fs::create_dir_all(&new_dir).unwrap();
    let new_log = new_dir.join("audit.log");
    let new_grants = new_dir.join("grants.log");
    fs::write(&new_log, b"existing-destination").unwrap();
    fs::write(&new_grants, b"existing-grants").unwrap();

    let options = MigrationOptions {
        mode: MigrationMode::Move,
        ..MigrationOptions::default()
    };
    let error = migrate_audit_storage(&legacy_log, &new_log, &options).unwrap_err();
    assert!(
        matches!(error, AuditError::MigrationConflict(_)),
        "{error:?}"
    );
    assert_eq!(fs::read(&legacy_log).unwrap(), legacy_bytes);
    assert_eq!(fs::read(&new_log).unwrap(), b"existing-destination");
    assert_eq!(fs::read(&new_grants).unwrap(), b"existing-grants");

    let options = MigrationOptions {
        mode: MigrationMode::Move,
        conflict_policy: ConflictPolicy::OverwriteNew,
        ..MigrationOptions::default()
    };
    let report = migrate_audit_storage(&legacy_log, &new_log, &options).unwrap();
    assert_eq!(report.status, MigrationStatus::Migrated);
    assert_eq!(report.audit_log, FileMigration::Moved);
    assert_eq!(report.grant_ledger, FileMigration::RemovedFromNew);
    assert!(report.new_preexisting);
    assert_eq!(fs::read(&new_log).unwrap(), legacy_bytes);
    assert!(!new_grants.exists());
    assert!(!legacy_log.exists());
    assert!(!audit_lock_path(&legacy_log).exists());
    assert!(!audit_lock_path(&new_log).exists());
}

#[test]
fn active_destination_lock_blocks_overwrite_until_released() {
    let temp = TempDir::new("migrate-target-lock");
    let legacy_dir = temp.join("airhand");
    let new_dir = temp.join("rete");
    let legacy_log = legacy_dir.join("audit.log");
    seed_audit_log(&legacy_log);
    let legacy_bytes = fs::read(&legacy_log).unwrap();
    fs::create_dir_all(&new_dir).unwrap();
    let new_log = new_dir.join("audit.log");
    fs::write(&new_log, b"existing").unwrap();
    let holder = AuditLock::acquire(&new_log).unwrap();
    let options = MigrationOptions {
        mode: MigrationMode::Move,
        conflict_policy: ConflictPolicy::OverwriteNew,
        lock_timeout: Duration::from_millis(20),
        ..MigrationOptions::default()
    };
    let error = migrate_audit_storage(&legacy_log, &new_log, &options).unwrap_err();
    assert!(matches!(error, AuditError::LockBusy), "{error:?}");
    assert_eq!(fs::read(&legacy_log).unwrap(), legacy_bytes);
    assert_eq!(fs::read(&new_log).unwrap(), b"existing");
    drop(holder);

    let report = migrate_audit_storage(&legacy_log, &new_log, &options).unwrap();
    assert_eq!(report.audit_log, FileMigration::Moved);
    assert_eq!(fs::read(&new_log).unwrap(), legacy_bytes);
    assert!(!legacy_log.exists());
}

#[test]
fn partial_tail_is_preserved_verbatim_and_recovers_at_new_path() {
    let temp = TempDir::new("migrate-partial");
    let legacy_dir = temp.join("airhand");
    let new_dir = temp.join("rete");
    let legacy_log = legacy_dir.join("audit.log");
    let log = AuditLog::open(&legacy_log).unwrap();
    let first = log
        .append_event(
            100,
            AuditEventValue::SessionStart,
            "",
            None,
            PEER,
            SESSION,
            Vec::new(),
        )
        .unwrap()
        .written
        .unwrap();
    drop(log);

    let mut bytes = fs::read(&legacy_log).unwrap();
    bytes.extend_from_slice(&20u32.to_be_bytes());
    bytes.extend_from_slice(&[0x83, 0x01, 0x02]);
    fs::write(&legacy_log, &bytes).unwrap();

    let options = MigrationOptions {
        mode: MigrationMode::Move,
        ..MigrationOptions::default()
    };
    let new_log = new_dir.join("audit.log");
    let report = migrate_audit_storage(&legacy_log, &new_log, &options).unwrap();
    assert_eq!(report.audit_log, FileMigration::Moved);
    let verify = report.audit_verification.as_ref().unwrap();
    assert!(!verify.valid);
    assert_eq!(verify.complete_frames, 1);
    assert!(
        matches!(
            verify.failures.as_slice(),
            [VerifyFailure::TailPartial { .. }]
        ),
        "{:?}",
        verify.failures
    );
    assert_eq!(fs::read(&new_log).unwrap(), bytes);

    let log = AuditLog::open(&new_log).unwrap();
    let recovery = log.recover().unwrap();
    assert_eq!(recovery.truncated_bytes, 7);
    assert!(recovery.verify.valid);
    let next = log
        .append_event(
            101,
            AuditEventValue::SessionEnd,
            "",
            None,
            PEER,
            SESSION,
            Vec::new(),
        )
        .unwrap()
        .written
        .unwrap();
    assert_eq!(next.prev_hash, first.hash);
    assert!(log.verify().unwrap().valid);
}

#[test]
fn corrupt_legacy_chain_fails_by_default_and_can_be_allowed_explicitly() {
    let temp = TempDir::new("migrate-corrupt");
    let legacy_dir = temp.join("airhand");
    let new_dir = temp.join("rete");
    let legacy_log = legacy_dir.join("audit.log");
    let log = AuditLog::open(&legacy_log).unwrap();
    log.append_event(
        100,
        AuditEventValue::SessionStart,
        "",
        None,
        PEER,
        SESSION,
        Vec::new(),
    )
    .unwrap();
    drop(log);

    let mut corrupt = fs::read(&legacy_log).unwrap();
    let last = corrupt.len() - 1;
    corrupt[last] ^= 0xFF;
    fs::write(&legacy_log, &corrupt).unwrap();
    assert!(!verify_bytes(&corrupt).valid);

    let new_log = new_dir.join("audit.log");
    let options = MigrationOptions {
        mode: MigrationMode::Move,
        ..MigrationOptions::default()
    };
    let error = migrate_audit_storage(&legacy_log, &new_log, &options).unwrap_err();
    assert!(matches!(error, AuditError::Corrupt(_)), "{error:?}");
    assert_eq!(fs::read(&legacy_log).unwrap(), corrupt);
    assert!(!new_dir.exists());
    assert!(!audit_lock_path(&legacy_log).exists());

    let options = MigrationOptions {
        mode: MigrationMode::Copy,
        allow_corrupt_legacy: true,
        ..MigrationOptions::default()
    };
    let report = migrate_audit_storage(&legacy_log, &new_log, &options).unwrap();
    assert_eq!(report.audit_log, FileMigration::Copied);
    assert!(!report.audit_verification.as_ref().unwrap().valid);
    assert_eq!(fs::read(&new_log).unwrap(), corrupt);
    assert_eq!(fs::read(&legacy_log).unwrap(), corrupt);
}

#[test]
fn absent_legacy_is_noop_and_lock_only_is_cleared() {
    let temp = TempDir::new("migrate-none");
    let legacy_dir = temp.join("airhand");
    let new_dir = temp.join("rete");
    let legacy_log = legacy_dir.join("audit.log");
    let new_log = new_dir.join("audit.log");

    let report =
        migrate_audit_storage(&legacy_log, &new_log, &MigrationOptions::default()).unwrap();
    assert_eq!(report.status, MigrationStatus::NoLegacy);
    assert_eq!(report.audit_log, FileMigration::Absent);
    assert!(!legacy_dir.exists());
    assert!(!new_dir.exists());

    fs::create_dir_all(&new_dir).unwrap();
    fs::write(&new_log, b"existing-target").unwrap();
    let report =
        migrate_audit_storage(&legacy_log, &new_log, &MigrationOptions::default()).unwrap();
    assert_eq!(report.status, MigrationStatus::NoLegacy);
    assert_eq!(fs::read(&new_log).unwrap(), b"existing-target");

    fs::create_dir_all(&legacy_dir).unwrap();
    let lock_path = audit_lock_path(&legacy_log);
    fs::write(
        &lock_path,
        format!(
            "pid={}\nstarted_at={}\ntoken=stale\n",
            dead_pid(),
            now_unix_secs() - 61
        ),
    )
    .unwrap();
    let report =
        migrate_audit_storage(&legacy_log, &new_log, &MigrationOptions::default()).unwrap();
    assert_eq!(report.status, MigrationStatus::LockCleared);
    assert!(report.legacy_lock_present);
    assert!(!lock_path.exists());
    assert_eq!(fs::read(&new_log).unwrap(), b"existing-target");
}

#[test]
fn same_path_or_shared_directory_is_rejected() {
    let temp = TempDir::new("migrate-paths");
    let log = temp.audit_log();
    let error = migrate_audit_storage(&log, &log, &MigrationOptions::default()).unwrap_err();
    assert!(matches!(error, AuditError::Path(_)), "{error:?}");
    let sibling = temp.join("other.log");
    let error = migrate_audit_storage(&log, &sibling, &MigrationOptions::default()).unwrap_err();
    assert!(matches!(error, AuditError::Path(_)), "{error:?}");
    assert!(!log.exists());
    assert!(!sibling.exists());
}

#[test]
fn cli_migrates_and_requires_overwrite_on_conflict() {
    let temp = TempDir::new("migrate-cli");
    let legacy_dir = temp.join("airhand");
    let new_dir = temp.join("rete");
    let legacy_log = legacy_dir.join("audit.log");
    seed_audit_log(&legacy_log);
    let legacy_bytes = fs::read(&legacy_log).unwrap();

    let output = std::process::Command::new(env!("CARGO_BIN_EXE_airhand-audit-migrate"))
        .args([
            "--legacy",
            legacy_dir.to_str().unwrap(),
            "--new",
            new_dir.to_str().unwrap(),
            "--mode",
            "move",
        ])
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "stderr: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(stdout.contains("status=migrated"), "{stdout}");
    assert!(stdout.contains("audit_log=moved"), "{stdout}");
    let new_log = new_dir.join("audit.log");
    assert_eq!(fs::read(&new_log).unwrap(), legacy_bytes);
    assert!(!legacy_log.exists());

    let legacy_dir2 = temp.join("airhand2");
    let legacy_log2 = legacy_dir2.join("audit.log");
    let log = AuditLog::open(&legacy_log2).unwrap();
    log.append_event(
        200,
        AuditEventValue::SessionStart,
        "",
        None,
        PEER,
        SESSION,
        Vec::new(),
    )
    .unwrap();
    drop(log);
    let legacy_bytes2 = fs::read(&legacy_log2).unwrap();
    assert_ne!(legacy_bytes2, legacy_bytes);

    let output = std::process::Command::new(env!("CARGO_BIN_EXE_airhand-audit-migrate"))
        .args([
            "--legacy",
            legacy_dir2.to_str().unwrap(),
            "--new",
            new_dir.to_str().unwrap(),
            "--mode",
            "move",
        ])
        .output()
        .unwrap();
    assert_eq!(
        output.status.code(),
        Some(3),
        "stderr: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(fs::read(&new_log).unwrap(), legacy_bytes);
    assert_eq!(fs::read(&legacy_log2).unwrap(), legacy_bytes2);

    let output = std::process::Command::new(env!("CARGO_BIN_EXE_airhand-audit-migrate"))
        .args([
            "--legacy",
            legacy_dir2.to_str().unwrap(),
            "--new",
            new_dir.to_str().unwrap(),
            "--mode",
            "move",
            "--on-conflict",
            "overwrite",
        ])
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "stderr: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(fs::read(&new_log).unwrap(), legacy_bytes2);
    assert!(!legacy_log2.exists());
}

/// Platform/scope combinations whose paths are supplied through `PathRoots`,
/// so automatic default-path migration can be exercised in temporary trees.
const ROOTED_CASES: [(AuditPlatform, AuditScope); 4] = [
    (AuditPlatform::Windows, AuditScope::System),
    (AuditPlatform::Windows, AuditScope::UserProfile),
    (AuditPlatform::MacOs, AuditScope::UserProfile),
    (AuditPlatform::Linux, AuditScope::UserProfile),
];

fn default_paths_for(
    temp: &TempDir,
    platform: AuditPlatform,
    scope: AuditScope,
) -> (PathBuf, PathBuf, PathBuf, PathBuf) {
    let program_data = temp.join("ProgramData");
    let user_data = temp.join("UserData");
    let roots = PathRoots {
        program_data: Some(program_data.as_path()),
        user_data: Some(user_data.as_path()),
    };
    let new_log = resolve_audit_log_path(platform, scope, &roots).unwrap();
    let legacy_log = resolve_legacy_audit_log_path(platform, scope, &roots).unwrap();
    (program_data, user_data, new_log, legacy_log)
}

fn ensure_default_at(
    temp: &TempDir,
    platform: AuditPlatform,
    scope: AuditScope,
) -> (Result<PathBuf, AuditError>, PathBuf, PathBuf) {
    let program_data = temp.join("ProgramData");
    let user_data = temp.join("UserData");
    let roots = PathRoots {
        program_data: Some(program_data.as_path()),
        user_data: Some(user_data.as_path()),
    };
    let new_log = resolve_audit_log_path(platform, scope, &roots).unwrap();
    let legacy_log = resolve_legacy_audit_log_path(platform, scope, &roots).unwrap();
    let result = ensure_default_audit_storage(platform, scope, &roots);
    (result, new_log, legacy_log)
}

#[test]
fn automatic_migration_moves_legacy_set_and_preserves_chain_grants_permissions() {
    for (index, (platform, scope)) in ROOTED_CASES.into_iter().enumerate() {
        let temp = TempDir::new(&format!("auto-migrate-{index}"));
        let legacy_log = {
            let (_, _, _, legacy_log) = default_paths_for(&temp, platform, scope);
            legacy_log
        };
        let tip = seed_audit_log(&legacy_log);
        let grant = grant_request(3);
        let ledger = GrantLedger::open(&legacy_log).unwrap();
        assert_eq!(
            ledger.consume(&grant, 100).unwrap(),
            GrantVerdict::Consumed { consumed_at: 100 }
        );
        drop(ledger);
        let legacy_grants = grant_ledger_path(&legacy_log);
        let legacy_bytes = fs::read(&legacy_log).unwrap();
        let legacy_grants_bytes = fs::read(&legacy_grants).unwrap();

        let (result, new_log, resolved_legacy) = ensure_default_at(&temp, platform, scope);
        assert_eq!(resolved_legacy, legacy_log);
        assert_eq!(
            result.unwrap(),
            new_log,
            "{platform:?}/{scope:?} must resolve the rete path"
        );
        let new_grants = grant_ledger_path(&new_log);
        assert_eq!(fs::read(&new_log).unwrap(), legacy_bytes);
        assert_eq!(fs::read(&new_grants).unwrap(), legacy_grants_bytes);
        let verify = verify_bytes(&fs::read(&new_log).unwrap());
        assert!(verify.valid, "{:?}", verify.failures);
        assert_eq!(verify.complete_frames, 2);

        // Automatic migration uses move semantics: legacy data files are
        // removed after the verified destination is durable; the legacy
        // directory itself may remain.
        assert!(!legacy_log.exists());
        assert!(!legacy_grants.exists());
        assert!(!audit_lock_path(&legacy_log).exists());
        assert!(!audit_lock_path(&new_log).exists());
        #[cfg(unix)]
        {
            assert_eq!(mode_of(new_log.parent().unwrap()), 0o700);
            assert_eq!(mode_of(&new_log), 0o600);
            assert_eq!(mode_of(&new_grants), 0o600);
        }

        let log = AuditLog::open(&new_log).unwrap();
        let next = log
            .append_event(
                102,
                AuditEventValue::SessionEnd,
                "",
                None,
                PEER,
                SESSION,
                Vec::new(),
            )
            .unwrap()
            .written
            .unwrap();
        assert_eq!(next.prev_hash, tip);
        let verification = log.verify().unwrap();
        assert!(verification.valid, "{:?}", verification.failures);
        assert_eq!(verification.complete_frames, 3);

        let ledger = GrantLedger::open(&new_log).unwrap();
        assert_eq!(
            ledger.consume(&grant, 105).unwrap(),
            GrantVerdict::AlreadyConsumed { consumed_at: 100 }
        );

        // A second startup is idempotent and does not conflict with anything.
        let bytes_after = fs::read(&new_log).unwrap();
        let grants_after = fs::read(&new_grants).unwrap();
        let (result, _, _) = ensure_default_at(&temp, platform, scope);
        assert_eq!(result.unwrap(), new_log);
        assert_eq!(fs::read(&new_log).unwrap(), bytes_after);
        assert_eq!(fs::read(&new_grants).unwrap(), grants_after);
    }
}

#[test]
fn automatic_migration_conflict_when_both_exist_fails_closed_without_changes() {
    let temp = TempDir::new("auto-conflict");
    let (_, _, new_log, legacy_log) =
        default_paths_for(&temp, AuditPlatform::Linux, AuditScope::UserProfile);
    seed_audit_log(&legacy_log);
    let legacy_grants = grant_ledger_path(&legacy_log);
    fs::write(&legacy_grants, b"legacy-grants").unwrap();
    let legacy_bytes = fs::read(&legacy_log).unwrap();
    fs::create_dir_all(new_log.parent().unwrap()).unwrap();
    fs::write(&new_log, b"existing-new-audit").unwrap();
    fs::write(grant_ledger_path(&new_log), b"existing-new-grants").unwrap();

    let (result, _, _) = ensure_default_at(&temp, AuditPlatform::Linux, AuditScope::UserProfile);
    let error = result.unwrap_err();
    assert!(
        matches!(error, AuditError::MigrationConflict(_)),
        "{error:?}"
    );
    assert_eq!(fs::read(&legacy_log).unwrap(), legacy_bytes);
    assert_eq!(fs::read(&legacy_grants).unwrap(), b"legacy-grants");
    assert_eq!(fs::read(&new_log).unwrap(), b"existing-new-audit");
    assert_eq!(
        fs::read(grant_ledger_path(&new_log)).unwrap(),
        b"existing-new-grants"
    );
    assert!(!audit_lock_path(&legacy_log).exists());
    assert!(!audit_lock_path(&new_log).exists());

    // A destination holding only grants.log still conflicts with legacy data.
    let temp = TempDir::new("auto-conflict-grants");
    let (_, _, new_log, legacy_log) =
        default_paths_for(&temp, AuditPlatform::Windows, AuditScope::UserProfile);
    seed_audit_log(&legacy_log);
    let legacy_bytes = fs::read(&legacy_log).unwrap();
    fs::create_dir_all(new_log.parent().unwrap()).unwrap();
    fs::write(grant_ledger_path(&new_log), b"existing-new-grants").unwrap();

    let (result, _, _) = ensure_default_at(&temp, AuditPlatform::Windows, AuditScope::UserProfile);
    let error = result.unwrap_err();
    assert!(
        matches!(error, AuditError::MigrationConflict(_)),
        "{error:?}"
    );
    assert_eq!(fs::read(&legacy_log).unwrap(), legacy_bytes);
    assert_eq!(
        fs::read(grant_ledger_path(&new_log)).unwrap(),
        b"existing-new-grants"
    );
    assert!(!new_log.exists());
}

#[test]
fn automatic_migration_corrupt_legacy_fails_closed_without_creating_new_storage() {
    // Corrupt audit chain.
    let temp = TempDir::new("auto-corrupt-audit");
    let (_, _, new_log, legacy_log) =
        default_paths_for(&temp, AuditPlatform::Linux, AuditScope::UserProfile);
    seed_audit_log(&legacy_log);
    let mut corrupt = fs::read(&legacy_log).unwrap();
    let last = corrupt.len() - 1;
    corrupt[last] ^= 0xFF;
    fs::write(&legacy_log, &corrupt).unwrap();

    let (result, _, _) = ensure_default_at(&temp, AuditPlatform::Linux, AuditScope::UserProfile);
    let error = result.unwrap_err();
    assert!(matches!(error, AuditError::Corrupt(_)), "{error:?}");
    assert_eq!(fs::read(&legacy_log).unwrap(), corrupt);
    assert!(!new_log.exists());
    assert!(!new_log.parent().unwrap().exists());
    assert!(!audit_lock_path(&legacy_log).exists());
    assert!(!audit_lock_path(&new_log).exists());

    // Corrupt grant ledger.
    let temp = TempDir::new("auto-corrupt-grants");
    let (_, _, new_log, legacy_log) =
        default_paths_for(&temp, AuditPlatform::MacOs, AuditScope::UserProfile);
    seed_audit_log(&legacy_log);
    let legacy_grants = grant_ledger_path(&legacy_log);
    let corrupt = corrupt_grant_ledger();
    fs::write(&legacy_grants, &corrupt).unwrap();
    let audit_bytes = fs::read(&legacy_log).unwrap();

    let (result, _, _) = ensure_default_at(&temp, AuditPlatform::MacOs, AuditScope::UserProfile);
    let error = result.unwrap_err();
    assert!(matches!(error, AuditError::GrantCorrupt(_)), "{error:?}");
    assert_eq!(fs::read(&legacy_log).unwrap(), audit_bytes);
    assert_eq!(fs::read(&legacy_grants).unwrap(), corrupt);
    assert!(!new_log.exists());
    assert!(!new_log.parent().unwrap().exists());
    assert!(!audit_lock_path(&legacy_log).exists());
    assert!(!audit_lock_path(&new_log).exists());
}

#[test]
fn automatic_fresh_install_creates_private_storage_at_the_rete_path() {
    for (index, (platform, scope)) in ROOTED_CASES.into_iter().enumerate() {
        let temp = TempDir::new(&format!("auto-fresh-{index}"));
        let (result, new_log, legacy_log) = ensure_default_at(&temp, platform, scope);
        assert_eq!(result.unwrap(), new_log);
        assert!(new_log.is_file());
        assert_eq!(fs::read(&new_log).unwrap(), b"");
        assert!(!legacy_log.exists());
        assert!(!legacy_log.parent().unwrap().exists());
        assert!(!grant_ledger_path(&new_log).exists());
        #[cfg(unix)]
        {
            assert_eq!(mode_of(new_log.parent().unwrap()), 0o700);
            assert_eq!(mode_of(&new_log), 0o600);
        }

        let log = AuditLog::open(&new_log).unwrap();
        let first = log
            .append_event(
                100,
                AuditEventValue::SessionStart,
                "",
                None,
                PEER,
                SESSION,
                Vec::new(),
            )
            .unwrap()
            .written
            .unwrap();
        assert_eq!(first.prev_hash, [0u8; 32]);
        assert!(log.verify().unwrap().valid);
    }
}

#[test]
fn automatic_existing_new_storage_is_used_unchanged_without_legacy() {
    let temp = TempDir::new("auto-new-exists");
    let (_, _, new_log, legacy_log) =
        default_paths_for(&temp, AuditPlatform::Linux, AuditScope::UserProfile);
    let log = AuditLog::open(&new_log).unwrap();
    let tip = log
        .append_event(
            100,
            AuditEventValue::SessionStart,
            "",
            None,
            PEER,
            SESSION,
            Vec::new(),
        )
        .unwrap()
        .written
        .unwrap()
        .hash;
    drop(log);
    let bytes = fs::read(&new_log).unwrap();
    // An empty legacy directory is not legacy storage.
    fs::create_dir_all(legacy_log.parent().unwrap()).unwrap();

    let (result, _, _) = ensure_default_at(&temp, AuditPlatform::Linux, AuditScope::UserProfile);
    assert_eq!(result.unwrap(), new_log);
    assert_eq!(fs::read(&new_log).unwrap(), bytes);

    let log = AuditLog::open(&new_log).unwrap();
    let next = log
        .append_event(
            101,
            AuditEventValue::SessionEnd,
            "",
            None,
            PEER,
            SESSION,
            Vec::new(),
        )
        .unwrap()
        .written
        .unwrap();
    assert_eq!(next.prev_hash, tip);
    let verify = log.verify().unwrap();
    assert!(verify.valid, "{:?}", verify.failures);
    assert_eq!(verify.complete_frames, 2);
}

#[test]
fn automatic_migration_handles_a_grants_only_legacy_set() {
    let temp = TempDir::new("auto-grants-only");
    let (_, _, new_log, legacy_log) =
        default_paths_for(&temp, AuditPlatform::Windows, AuditScope::System);
    assert!(!legacy_log.exists());
    let grant = grant_request(9);
    let ledger = GrantLedger::open(&legacy_log).unwrap();
    assert_eq!(
        ledger.consume(&grant, 100).unwrap(),
        GrantVerdict::Consumed { consumed_at: 100 }
    );
    drop(ledger);
    assert!(!legacy_log.exists());
    let legacy_grants = grant_ledger_path(&legacy_log);
    let grants_bytes = fs::read(&legacy_grants).unwrap();

    let (result, _, _) = ensure_default_at(&temp, AuditPlatform::Windows, AuditScope::System);
    assert_eq!(result.unwrap(), new_log);
    assert_eq!(fs::read(grant_ledger_path(&new_log)).unwrap(), grants_bytes);
    assert!(!legacy_grants.exists());
    assert!(new_log.is_file());
    assert_eq!(fs::read(&new_log).unwrap(), b"");
    let ledger = GrantLedger::open(&new_log).unwrap();
    assert_eq!(
        ledger.consume(&grant, 101).unwrap(),
        GrantVerdict::AlreadyConsumed { consumed_at: 100 }
    );
}

#[test]
fn automatic_migration_active_legacy_lock_fails_closed_then_succeeds() {
    let temp = TempDir::new("auto-lock");
    let (_, _, new_log, legacy_log) =
        default_paths_for(&temp, AuditPlatform::Linux, AuditScope::UserProfile);
    seed_audit_log(&legacy_log);
    let legacy_bytes = fs::read(&legacy_log).unwrap();
    let holder = AuditLock::acquire(&legacy_log).unwrap();

    let (result, _, _) = ensure_default_at(&temp, AuditPlatform::Linux, AuditScope::UserProfile);
    let error = result.unwrap_err();
    assert!(matches!(error, AuditError::LockBusy), "{error:?}");
    assert_eq!(fs::read(&legacy_log).unwrap(), legacy_bytes);
    assert!(!new_log.exists());
    assert!(!new_log.parent().unwrap().exists());
    assert!(audit_lock_path(&legacy_log).exists());
    drop(holder);
    assert!(!audit_lock_path(&legacy_log).exists());

    let (result, _, _) = ensure_default_at(&temp, AuditPlatform::Linux, AuditScope::UserProfile);
    assert_eq!(result.unwrap(), new_log);
    assert_eq!(fs::read(&new_log).unwrap(), legacy_bytes);
    assert!(!legacy_log.exists());
    assert!(!audit_lock_path(&new_log).exists());
}
