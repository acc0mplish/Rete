//! Rate-limit failure tests: lock, recovery and write failures must not consume
//! quota or lose pending aggregates before the record is durable.

mod common;

use std::fs;
use std::time::Duration;

use airhand_audit::engine::verify_bytes;
use airhand_audit::lock::now_unix_secs;
use airhand_audit::record::parse_aggregate_summary;
use airhand_audit::{
    AuditConfig, AuditError, AuditEventValue, AuditLog, RateLimitConfig, ReasonCode,
};
use common::TempDir;

const PEER: [u8; 16] = [0x11; 16];
const SESSION_A: [u8; 16] = [0x22; 16];
const SESSION_B: [u8; 16] = [0x33; 16];

fn limit_one_config() -> AuditConfig {
    AuditConfig {
        lock_timeout: Duration::from_millis(20),
        rate_limit: RateLimitConfig {
            limit: 1,
            window_secs: 60,
        },
        ..AuditConfig::default()
    }
}

fn append_summary(
    log: &AuditLog,
    now: u64,
    session: [u8; 16],
) -> airhand_audit::storage::EventAuditOutcome {
    log.append_event(
        now,
        AuditEventValue::FilePortSummary,
        "files.manager",
        Some(ReasonCode::PolicyDenied),
        PEER,
        session,
        Vec::new(),
    )
    .unwrap()
}

fn hold_live_lock(log: &AuditLog) {
    fs::write(
        log.lock_path(),
        format!(
            "pid={}\nstarted_at={}\ntoken=manual-test-lock\n",
            std::process::id(),
            now_unix_secs()
        ),
    )
    .unwrap();
}

fn corrupt_with_invalid_frame(path: &std::path::Path) -> Vec<u8> {
    let good = fs::read(path).unwrap();
    let mut corrupt = good.clone();
    corrupt.extend_from_slice(&3u32.to_be_bytes());
    corrupt.extend_from_slice(&[0x83, 0x01, 0x02]);
    fs::write(path, &corrupt).unwrap();
    good
}

#[test]
fn lock_busy_append_does_not_consume_quota_or_lose_pending_aggregate() {
    let temp = TempDir::new("rate-lock-append");
    let log = AuditLog::open_with_config(temp.audit_log(), limit_one_config()).unwrap();
    let first = append_summary(&log, 600, SESSION_A);
    assert!(first.written.is_some());
    let second = append_summary(&log, 600, SESSION_A);
    assert!(second.suppressed);
    assert_eq!(second.suppressed_in_window, 1);
    let bytes_before = fs::read(temp.audit_log()).unwrap();

    hold_live_lock(&log);
    let error = log
        .append_event(
            660,
            AuditEventValue::FilePortSummary,
            "files.manager",
            Some(ReasonCode::PolicyDenied),
            PEER,
            SESSION_A,
            Vec::new(),
        )
        .unwrap_err();
    assert!(matches!(error, AuditError::LockBusy));
    assert_eq!(fs::read(temp.audit_log()).unwrap(), bytes_before);
    fs::remove_file(log.lock_path()).unwrap();

    // The previous-window aggregate and the new-window quota were untouched.
    let outcome = append_summary(&log, 660, SESSION_A);
    assert!(!outcome.suppressed);
    let aggregate = outcome
        .aggregate_flushed
        .expect("pending aggregate preserved across lock failure");
    assert_eq!(parse_aggregate_summary(&aggregate.summary), Some((1, 60)));
    assert_eq!(aggregate.timestamp, 600);
    let written = outcome.written.expect("new window event written");
    assert_eq!(written.prev_hash, aggregate.hash);
    assert_eq!(written.timestamp, 660);
    let verification = verify_bytes(&fs::read(temp.audit_log()).unwrap());
    assert!(verification.valid, "{:?}", verification.failures);
    assert_eq!(verification.complete_frames, 3);
}

#[test]
fn lock_busy_append_call_itself_fails_without_unwrapping() {
    // Compile-time/API check that the helper path above is not hiding a panic.
    let temp = TempDir::new("rate-lock-api");
    let log = AuditLog::open_with_config(temp.audit_log(), limit_one_config()).unwrap();
    hold_live_lock(&log);
    let result = log.append_event(
        600,
        AuditEventValue::FilePortSummary,
        "files.manager",
        Some(ReasonCode::PolicyDenied),
        PEER,
        SESSION_A,
        Vec::new(),
    );
    assert!(matches!(result, Err(AuditError::LockBusy)));
}

#[test]
fn corrupt_log_append_does_not_consume_quota_or_lose_pending_aggregate() {
    let temp = TempDir::new("rate-corrupt-append");
    let log = AuditLog::open_with_config(temp.audit_log(), limit_one_config()).unwrap();
    let first = append_summary(&log, 600, SESSION_A);
    assert!(first.written.is_some());
    let second = append_summary(&log, 600, SESSION_A);
    assert!(second.suppressed);
    assert_eq!(second.suppressed_in_window, 1);

    let good = corrupt_with_invalid_frame(&temp.audit_log());
    let error = log
        .append_event(
            660,
            AuditEventValue::FilePortSummary,
            "files.manager",
            Some(ReasonCode::PolicyDenied),
            PEER,
            SESSION_A,
            Vec::new(),
        )
        .unwrap_err();
    assert!(matches!(error, AuditError::Corrupt(_)));
    assert!(!log.verify().unwrap().valid);

    fs::write(temp.audit_log(), &good).unwrap();
    let outcome = append_summary(&log, 660, SESSION_A);
    let aggregate = outcome
        .aggregate_flushed
        .expect("pending aggregate preserved across corruption failure");
    assert_eq!(parse_aggregate_summary(&aggregate.summary), Some((1, 60)));
    assert_eq!(aggregate.timestamp, 600);
    assert_eq!(outcome.written.as_ref().unwrap().prev_hash, aggregate.hash);
    let verification = verify_bytes(&fs::read(temp.audit_log()).unwrap());
    assert!(verification.valid, "{:?}", verification.failures);
    assert_eq!(verification.complete_frames, 3);
}

#[test]
fn lock_busy_flush_preserves_pending_aggregates_for_session_and_all() {
    let temp = TempDir::new("rate-lock-flush");
    let log = AuditLog::open_with_config(temp.audit_log(), limit_one_config()).unwrap();

    assert!(append_summary(&log, 600, SESSION_A).written.is_some());
    assert!(append_summary(&log, 600, SESSION_A).suppressed);
    assert!(append_summary(&log, 600, SESSION_A).suppressed);
    assert!(append_summary(&log, 600, SESSION_B).written.is_some());
    assert!(append_summary(&log, 600, SESSION_B).suppressed);
    let bytes_before = fs::read(temp.audit_log()).unwrap();

    hold_live_lock(&log);
    assert!(matches!(
        log.flush_session(&SESSION_A, 601),
        Err(AuditError::LockBusy)
    ));
    assert!(matches!(
        log.flush_aggregates(601),
        Err(AuditError::LockBusy)
    ));
    assert_eq!(fs::read(temp.audit_log()).unwrap(), bytes_before);
    fs::remove_file(log.lock_path()).unwrap();

    let session_aggregate = log
        .flush_session(&SESSION_A, 602)
        .unwrap()
        .expect("session aggregate preserved across lock failure");
    assert_eq!(session_aggregate.session_id, SESSION_A);
    assert_eq!(
        parse_aggregate_summary(&session_aggregate.summary),
        Some((2, 60))
    );
    let all_aggregates = log.flush_aggregates(602).unwrap();
    assert_eq!(all_aggregates.len(), 1);
    assert_eq!(all_aggregates[0].session_id, SESSION_B);
    assert_eq!(
        parse_aggregate_summary(&all_aggregates[0].summary),
        Some((1, 60))
    );
    assert!(log.flush_session(&SESSION_A, 603).unwrap().is_none());
    assert!(log.flush_aggregates(603).unwrap().is_empty());

    let verification = verify_bytes(&fs::read(temp.audit_log()).unwrap());
    assert!(verification.valid, "{:?}", verification.failures);
    assert_eq!(verification.complete_frames, 4);
}

#[test]
fn corrupt_log_flush_session_restores_pending_aggregate() {
    let temp = TempDir::new("rate-corrupt-flush-session");
    let log = AuditLog::open_with_config(temp.audit_log(), limit_one_config()).unwrap();
    assert!(append_summary(&log, 600, SESSION_A).written.is_some());
    assert!(append_summary(&log, 600, SESSION_A).suppressed);
    assert!(append_summary(&log, 600, SESSION_A).suppressed);

    let good = corrupt_with_invalid_frame(&temp.audit_log());
    let error = log.flush_session(&SESSION_A, 601).unwrap_err();
    assert!(matches!(error, AuditError::Corrupt(_)));
    assert!(!log.verify().unwrap().valid);

    fs::write(temp.audit_log(), &good).unwrap();
    let aggregate = log
        .flush_session(&SESSION_A, 602)
        .unwrap()
        .expect("pending aggregate restored after corrupt flush failure");
    assert_eq!(parse_aggregate_summary(&aggregate.summary), Some((2, 60)));
    let verification = verify_bytes(&fs::read(temp.audit_log()).unwrap());
    assert!(verification.valid, "{:?}", verification.failures);
    assert_eq!(verification.complete_frames, 2);
}

#[test]
fn corrupt_log_flush_aggregates_restores_every_pending_aggregate() {
    let temp = TempDir::new("rate-corrupt-flush-all");
    let log = AuditLog::open_with_config(temp.audit_log(), limit_one_config()).unwrap();
    assert!(append_summary(&log, 600, SESSION_A).written.is_some());
    assert!(append_summary(&log, 600, SESSION_A).suppressed);
    assert!(append_summary(&log, 600, SESSION_B).written.is_some());
    assert!(append_summary(&log, 600, SESSION_B).suppressed);
    assert!(append_summary(&log, 600, SESSION_B).suppressed);

    let good = corrupt_with_invalid_frame(&temp.audit_log());
    let error = log.flush_aggregates(601).unwrap_err();
    assert!(matches!(error, AuditError::Corrupt(_)));

    fs::write(temp.audit_log(), &good).unwrap();
    let aggregates = log.flush_aggregates(602).unwrap();
    assert_eq!(aggregates.len(), 2);
    assert_eq!(aggregates[0].session_id, SESSION_A);
    assert_eq!(
        parse_aggregate_summary(&aggregates[0].summary),
        Some((1, 60))
    );
    assert_eq!(aggregates[1].session_id, SESSION_B);
    assert_eq!(
        parse_aggregate_summary(&aggregates[1].summary),
        Some((2, 60))
    );
    let verification = verify_bytes(&fs::read(temp.audit_log()).unwrap());
    assert!(verification.valid, "{:?}", verification.failures);
    assert_eq!(verification.complete_frames, 4);
}
