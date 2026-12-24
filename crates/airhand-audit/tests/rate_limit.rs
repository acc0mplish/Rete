//! File-backed rate-limit and aggregate record tests.

mod common;

use std::fs;

use airhand_audit::engine::{scan, verify_bytes};
use airhand_audit::record::parse_aggregate_summary;
use airhand_audit::{
    AuditEventValue, AuditLog, EVENT_RATE_LIMIT, EVENT_RATE_WINDOW_SECS, ReasonCode,
};
use common::TempDir;

const PEER: [u8; 16] = [0x11; 16];
const SESSION: [u8; 16] = [0x22; 16];

fn summary_event(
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

#[test]
fn sixty_events_are_individual_and_excess_is_one_aggregate() {
    let temp = TempDir::new("rate-basic");
    let log = AuditLog::open(temp.audit_log()).unwrap();
    for _ in 0..EVENT_RATE_LIMIT {
        let outcome = summary_event(&log, 600, SESSION);
        assert!(outcome.written.is_some());
        assert!(!outcome.suppressed);
    }
    let len_after_sixty = fs::metadata(temp.audit_log()).unwrap().len();
    assert_eq!(
        scan(&fs::read(temp.audit_log()).unwrap()).frames.len(),
        EVENT_RATE_LIMIT
    );

    for expected in 1..=3u32 {
        let outcome = summary_event(&log, 600, SESSION);
        assert!(outcome.written.is_none());
        assert!(outcome.suppressed);
        assert_eq!(outcome.suppressed_in_window, expected);
    }
    assert_eq!(
        fs::metadata(temp.audit_log()).unwrap().len(),
        len_after_sixty
    );

    let aggregate = log
        .flush_session(&SESSION, 604)
        .unwrap()
        .expect("aggregate");
    assert_eq!(aggregate.event, 8);
    assert_eq!(aggregate.timestamp, 600);
    assert_eq!(aggregate.module, "files.manager");
    assert_eq!(aggregate.reason, 4);
    assert_eq!(aggregate.session_id, SESSION);
    assert_eq!(
        parse_aggregate_summary(&aggregate.summary),
        Some((3, EVENT_RATE_WINDOW_SECS))
    );
    assert!(log.flush_session(&SESSION, 605).unwrap().is_none());

    let bytes = fs::read(temp.audit_log()).unwrap();
    let verification = verify_bytes(&bytes);
    assert!(verification.valid, "{:?}", verification.failures);
    assert_eq!(verification.complete_frames, EVENT_RATE_LIMIT + 1);
    assert_eq!(verification.last_reason, 4);
    assert_eq!(
        scan(&bytes).frames.last().unwrap().record.as_ref().unwrap(),
        &aggregate
    );
}

#[test]
fn window_roll_flushes_previous_window_then_writes_new_event() {
    let temp = TempDir::new("rate-roll");
    let log = AuditLog::open(temp.audit_log()).unwrap();
    for _ in 0..EVENT_RATE_LIMIT {
        summary_event(&log, 600, SESSION);
    }
    for _ in 0..2 {
        let outcome = summary_event(&log, 600, SESSION);
        assert!(outcome.suppressed);
    }
    // 660 leaves the 600..659 Unix-minute window.
    let outcome = summary_event(&log, 660, SESSION);
    assert!(!outcome.suppressed);
    let aggregate = outcome.aggregate_flushed.expect("previous window flushed");
    assert_eq!(parse_aggregate_summary(&aggregate.summary), Some((2, 60)));
    assert_eq!(aggregate.timestamp, 600);
    let written = outcome.written.expect("new window event written");
    assert_eq!(written.prev_hash, aggregate.hash);
    assert_eq!(written.timestamp, 660);
    assert_eq!(outcome.suppressed_in_window, 0);

    let bytes = fs::read(temp.audit_log()).unwrap();
    let verification = verify_bytes(&bytes);
    assert!(verification.valid, "{:?}", verification.failures);
    assert_eq!(verification.complete_frames, EVENT_RATE_LIMIT + 2);
}

#[test]
fn epoch_minute_boundary_rolls_window() {
    let temp = TempDir::new("rate-boundary");
    let log = AuditLog::open(temp.audit_log()).unwrap();
    for _ in 0..EVENT_RATE_LIMIT {
        summary_event(&log, 59, SESSION);
    }
    let suppressed = summary_event(&log, 59, SESSION);
    assert!(suppressed.suppressed);
    let rolled = summary_event(&log, 60, SESSION);
    assert!(!rolled.suppressed);
    let aggregate = rolled.aggregate_flushed.expect("aggregate");
    assert_eq!(aggregate.timestamp, 59);
    assert_eq!(parse_aggregate_summary(&aggregate.summary), Some((1, 60)));
    assert_eq!(rolled.written.unwrap().prev_hash, aggregate.hash);
    let bytes = fs::read(temp.audit_log()).unwrap();
    let verification = verify_bytes(&bytes);
    assert!(verification.valid, "{:?}", verification.failures);
}

#[test]
fn flush_aggregates_writes_one_record_per_session_in_order() {
    let temp = TempDir::new("rate-all");
    let log = AuditLog::open(temp.audit_log()).unwrap();
    let first = [0x01; 16];
    let second = [0x02; 16];
    for session in [second, first] {
        for _ in 0..(EVENT_RATE_LIMIT + 4) {
            summary_event(&log, 120, session);
        }
    }
    let aggregates = log.flush_aggregates(125).unwrap();
    assert_eq!(aggregates.len(), 2);
    assert_eq!(aggregates[0].session_id, first);
    assert_eq!(aggregates[1].session_id, second);
    for aggregate in &aggregates {
        assert_eq!(parse_aggregate_summary(&aggregate.summary), Some((4, 60)));
    }
    assert!(log.flush_aggregates(126).unwrap().is_empty());
    let bytes = fs::read(temp.audit_log()).unwrap();
    let verification = verify_bytes(&bytes);
    assert!(verification.valid, "{:?}", verification.failures);
    assert_eq!(verification.complete_frames, 2 * (EVENT_RATE_LIMIT + 1));
}

#[test]
fn local_event_overflow_aggregate_keeps_verify_rules() {
    let temp = TempDir::new("rate-local");
    let log = AuditLog::open(temp.audit_log()).unwrap();
    for _ in 0..EVENT_RATE_LIMIT {
        let outcome = log
            .append_local_event(
                240,
                AuditEventValue::PolicyApplied,
                "",
                Some(ReasonCode::PolicyDenied),
            )
            .unwrap();
        assert!(outcome.written.is_some());
    }
    let suppressed = log
        .append_local_event(
            240,
            AuditEventValue::PolicyApplied,
            "",
            Some(ReasonCode::PolicyDenied),
        )
        .unwrap();
    assert!(suppressed.suppressed);
    let aggregate = log
        .flush_session(&[0u8; 16], 245)
        .unwrap()
        .expect("aggregate");
    assert_eq!(aggregate.event, 3);
    assert_eq!(aggregate.reason, 4);
    assert_eq!(aggregate.peer_device, [0u8; 16]);
    assert_eq!(aggregate.session_id, [0u8; 16]);
    assert!(
        aggregate.summary.is_empty(),
        "local event summary must be empty"
    );
    let verification = log.verify().unwrap();
    assert!(verification.valid, "{:?}", verification.failures);
}
