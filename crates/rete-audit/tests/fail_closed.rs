//! Fail-closed hook interface and GuardedAudit integration tests.

mod common;

use std::fs;
use std::time::Duration;

use common::TempDir;
use rete_audit::{
    AuditConfig, AuditError, AuditEventValue, AuditFailureKind, AuditLog, FailClosedHook,
    GuardedAudit, ReasonCode, RecordingSessions, RecoveryKind,
};

const PEER: [u8; 16] = [0x11; 16];
const SESSION: [u8; 16] = [0x22; 16];

#[test]
fn fail_closed_hook_blocks_risky_and_invokes_all_session_actions() {
    let mut hook = FailClosedHook::new();
    let mut sessions = RecordingSessions::default();
    assert!(hook.is_available());
    for module in FailClosedHook::risky_modules() {
        assert_eq!(hook.check_new_session(module), Ok(()));
    }
    let report = hook.audit_failed(&mut sessions);
    assert_eq!(
        report,
        rete_audit::FailClosedReport {
            terminal_killed: true,
            mic_leases_released: true,
            files_sessions_ended: true,
        }
    );
    assert_eq!(sessions.terminal_kills, 1);
    assert_eq!(sessions.mic_releases, 1);
    assert_eq!(sessions.files_session_ends, 1);
    assert_eq!(
        hook.availability(),
        rete_audit::decision::AuditAvailability::Unavailable
    );

    for module in [
        "terminal",
        "files.manager",
        "net.port-forward",
        "automation.mcp",
        "media.mic",
    ] {
        assert_eq!(
            hook.check_new_session(module),
            Err(ReasonCode::AuditUnavailable),
            "{module} must fail closed"
        );
    }
    for module in [
        "ui.branding",
        "clipboard.text-image",
        "session.recording",
        "unknown.module",
    ] {
        assert_eq!(
            hook.check_new_session(module),
            Ok(()),
            "{module} is non-risky"
        );
    }

    hook.audit_succeeded();
    assert!(hook.is_available());
    assert_eq!(
        hook.availability(),
        rete_audit::decision::AuditAvailability::Available
    );
    for module in FailClosedHook::risky_modules() {
        assert_eq!(hook.check_new_session(module), Ok(()));
    }
}

#[test]
fn observe_result_maps_storage_outcome_to_fail_closed_state() {
    let mut hook = FailClosedHook::new();
    let mut sessions = RecordingSessions::default();
    assert!(hook.observe_result(Ok(()), &mut sessions));
    assert_eq!(sessions.terminal_kills, 0);

    assert!(!hook.observe_result(Err(AuditError::LockBusy), &mut sessions));
    assert_eq!(sessions.terminal_kills, 1);
    assert_eq!(sessions.mic_releases, 1);
    assert_eq!(sessions.files_session_ends, 1);
    assert_eq!(
        hook.check_new_session("terminal"),
        Err(ReasonCode::AuditUnavailable)
    );

    assert!(hook.observe_result(Ok(()), &mut sessions));
    assert_eq!(hook.check_new_session("terminal"), Ok(()));
    assert_eq!(sessions.terminal_kills, 1);
}

#[test]
fn guarded_audit_fails_closed_on_corrupt_log_and_recovers_after_repair() {
    let temp = TempDir::new("guarded-corrupt");
    let log_path = temp.audit_log();
    let log = AuditLog::open(&log_path).unwrap();
    let mut guarded = GuardedAudit::new(log, RecordingSessions::default());

    let outcome = guarded
        .record_event(
            100,
            AuditEventValue::SessionStart,
            "",
            None,
            PEER,
            SESSION,
            Vec::new(),
        )
        .unwrap();
    assert!(outcome.written.is_some());
    assert!(guarded.hook().is_available());
    assert_eq!(guarded.sessions().terminal_kills, 0);

    // Inject a complete but invalid frame after the good record.
    let good_bytes = fs::read(&log_path).unwrap();
    let mut corrupt = good_bytes.clone();
    corrupt.extend_from_slice(&3u32.to_be_bytes());
    corrupt.extend_from_slice(&[0x83, 0x01, 0x02]);
    fs::write(&log_path, &corrupt).unwrap();

    let error = guarded.health_check().unwrap_err();
    assert!(matches!(error, AuditError::Corrupt(_)));
    assert!(!guarded.hook().is_available());
    assert_eq!(guarded.sessions().terminal_kills, 1);
    assert_eq!(guarded.sessions().mic_releases, 1);
    assert_eq!(guarded.sessions().files_session_ends, 1);
    assert_eq!(
        guarded.check_new_session("terminal"),
        Err(ReasonCode::AuditUnavailable)
    );
    assert_eq!(guarded.check_new_session("ui.branding"), Ok(()));

    // A failed typed write also triggers fail-closed and must not modify bytes.
    let error = guarded
        .record_event(
            101,
            AuditEventValue::SessionEnd,
            "",
            None,
            PEER,
            SESSION,
            Vec::new(),
        )
        .unwrap_err();
    assert!(matches!(error, AuditError::Corrupt(_)));
    assert_eq!(guarded.sessions().terminal_kills, 2);
    assert_eq!(fs::read(&log_path).unwrap(), corrupt);

    // Repair the log: a later successful write restores availability.
    fs::write(&log_path, &good_bytes).unwrap();
    let recovered = guarded
        .record_event(
            102,
            AuditEventValue::SessionEnd,
            "",
            None,
            PEER,
            SESSION,
            Vec::new(),
        )
        .unwrap();
    assert!(recovered.written.is_some());
    assert!(guarded.hook().is_available());
    assert_eq!(guarded.check_new_session("terminal"), Ok(()));
    assert_eq!(guarded.sessions().terminal_kills, 2);
    assert!(guarded.log().verify().unwrap().valid);
}

#[test]
fn guarded_audit_lock_busy_also_fails_closed() {
    let temp = TempDir::new("guarded-lock");
    let log_path = temp.audit_log();
    let config = AuditConfig {
        lock_timeout: Duration::from_millis(20),
        ..AuditConfig::default()
    };
    let log = AuditLog::open_with_config(&log_path, config).unwrap();
    let mut guarded = GuardedAudit::new(log, RecordingSessions::default());
    let lock_path = rete_audit::audit_lock_path(&log_path);
    fs::write(
        &lock_path,
        format!(
            "pid={}\nstarted_at={}\ntoken=test\n",
            std::process::id(),
            rete_audit::lock::now_unix_secs()
        ),
    )
    .unwrap();

    let error = guarded
        .record_event(
            100,
            AuditEventValue::SessionStart,
            "",
            None,
            PEER,
            SESSION,
            Vec::new(),
        )
        .unwrap_err();
    assert!(matches!(error, AuditError::LockBusy));
    assert!(!guarded.hook().is_available());
    assert_eq!(guarded.sessions().terminal_kills, 1);
    assert_eq!(
        guarded.check_new_session("media.mic"),
        Err(ReasonCode::AuditUnavailable)
    );

    fs::remove_file(&lock_path).unwrap();
    let outcome = guarded
        .record_event(
            101,
            AuditEventValue::SessionStart,
            "",
            None,
            PEER,
            SESSION,
            Vec::new(),
        )
        .unwrap();
    assert!(outcome.written.is_some());
    assert!(guarded.hook().is_available());
    assert_eq!(guarded.check_new_session("media.mic"), Ok(()));
}

#[test]
fn recover_failure_and_flush_failure_feed_the_hook() {
    let temp = TempDir::new("guarded-recover");
    let log_path = temp.audit_log();
    let log = AuditLog::open(&log_path).unwrap();
    let mut guarded = GuardedAudit::new(log, RecordingSessions::default());
    fs::write(&log_path, [0x00, 0x00, 0x00, 0x03, 0x83, 0x01, 0x02]).unwrap();
    let error = guarded.recover().unwrap_err();
    assert!(matches!(error, AuditError::Corrupt(_)));
    assert_eq!(guarded.sessions().terminal_kills, 1);
    assert!(!guarded.hook().is_available());

    // Restore a valid empty file; flushing with no pending aggregates succeeds.
    fs::write(&log_path, []).unwrap();
    let flushed = guarded.flush_aggregates(100).unwrap();
    assert!(flushed.is_empty());
    assert!(guarded.hook().is_available());
}

#[test]
fn failure_guidance_covers_storage_full_permission_corrupt_and_lock() {
    let full = AuditError::Io(std::io::Error::from(std::io::ErrorKind::StorageFull));
    let guidance = full.failure_guidance();
    assert_eq!(guidance.kind, AuditFailureKind::StorageFull);
    assert_eq!(guidance.recovery, Some(RecoveryKind::AdjustRetention));
    assert!(full.is_recoverable());
    assert_eq!(
        RecoveryKind::AdjustRetention.guidance(),
        "check the retention period or capacity cap"
    );

    let permission = AuditError::Io(std::io::Error::from(std::io::ErrorKind::PermissionDenied));
    let guidance = permission.failure_guidance();
    assert_eq!(guidance.kind, AuditFailureKind::PermissionDenied);
    assert_eq!(guidance.recovery, Some(RecoveryKind::FixPermissions));
    assert!(permission.is_recoverable());

    let lock = AuditError::LockBusy;
    assert_eq!(lock.failure_guidance().kind, AuditFailureKind::LockBusy);
    assert_eq!(
        lock.failure_guidance().recovery,
        Some(RecoveryKind::RetryLock)
    );

    let corrupt = AuditError::Corrupt("bad".to_owned());
    assert_eq!(corrupt.failure_guidance().kind, AuditFailureKind::Corrupt);
    assert_eq!(corrupt.failure_guidance().recovery, None);
    assert!(!corrupt.is_recoverable());
}

#[test]
fn migration_conflict_fails_closed_for_risky_modules_only() {
    let mut hook = FailClosedHook::new();
    let mut sessions = RecordingSessions::default();
    let conflict =
        AuditError::MigrationConflict("legacy and destination audit storage both exist".to_owned());
    assert!(!hook.observe_result(Err(conflict), &mut sessions));
    assert_eq!(sessions.terminal_kills, 1);
    assert_eq!(sessions.mic_releases, 1);
    assert_eq!(sessions.files_session_ends, 1);
    for module in FailClosedHook::risky_modules() {
        assert_eq!(
            hook.check_new_session(module),
            Err(ReasonCode::AuditUnavailable),
            "{module} must fail closed after a migration conflict"
        );
    }
    assert_eq!(hook.check_new_session("ui.branding"), Ok(()));
    assert_eq!(hook.check_new_session("clipboard.text-image"), Ok(()));

    // Recovery guidance classifies migration conflicts as operator-resolved.
    let guidance =
        AuditError::Migration("destination verification failed".to_owned()).failure_guidance();
    assert_eq!(guidance.kind, rete_audit::AuditFailureKind::Other);
    assert_eq!(guidance.recovery, None);
}
