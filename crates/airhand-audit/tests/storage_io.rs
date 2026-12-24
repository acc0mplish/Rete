//! Storage IO tests: lock/fsync/framing, recovery, fail-closed corruption and
//! deletion trigger timing.

mod common;

use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::sync::Arc;
use std::sync::Barrier;
use std::thread;
use std::time::Duration;

use airhand_audit::corpus::{AuditCase, AuditOp};
use airhand_audit::engine::{frame_record, scan, verify_bytes};
use airhand_audit::lock::now_unix_secs;
use airhand_audit::storage::{AuditConfig, AuditLog};
use airhand_audit::{
    AuditError, AuditEventValue, ReasonCode, ZERO_HASH, audit_lock_path, load_corpus,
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

#[test]
fn append_creates_private_storage_and_chains_across_restart() {
    let temp = TempDir::new("append-chain");
    let log_path = temp.audit_log();
    let log = AuditLog::open(&log_path).unwrap();

    assert!(log_path.exists());
    assert!(temp.path().metadata().unwrap().permissions().mode() & 0o077 == 0);
    assert!(log_path.metadata().unwrap().permissions().mode() & 0o077 == 0);
    assert_eq!(log.lock_path(), audit_lock_path(&log_path));
    assert!(!log.lock_path().exists());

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
    assert_eq!(first.prev_hash, ZERO_HASH);
    assert_eq!(first.reason, 255);
    let on_disk = fs::read(&log_path).unwrap();
    assert_eq!(on_disk, frame_record(&first).unwrap());
    assert!(!log.lock_path().exists(), "lock released after append");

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
    assert_eq!(second.reason, 4);
    assert!(log.verify().unwrap().valid);
    drop(log);

    // Reopen and continue the chain from the persisted tip.
    let log = AuditLog::open(&log_path).unwrap();
    let third = log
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
    assert_eq!(third.prev_hash, second.hash);
    let verification = log.verify().unwrap();
    assert!(verification.valid);
    assert_eq!(verification.complete_frames, 3);
}

#[test]
fn concurrent_appends_serialize_through_audit_lock() {
    let temp = TempDir::new("concurrent");
    let log = Arc::new(AuditLog::open(temp.audit_log()).unwrap());
    let workers = 4usize;
    let per_worker = 5usize;
    let barrier = Arc::new(Barrier::new(workers));
    let mut handles = Vec::new();
    for worker in 0..workers {
        let log = Arc::clone(&log);
        let barrier = Arc::clone(&barrier);
        handles.push(thread::spawn(move || {
            let session = [worker as u8 + 1; 16];
            barrier.wait();
            for index in 0..per_worker {
                log.append_event(
                    100 + index as u64,
                    AuditEventValue::FilePortSummary,
                    "files.manager",
                    None,
                    [0x33; 16],
                    session,
                    Vec::new(),
                )
                .expect("append succeeds while lock is shared");
            }
        }));
    }
    for handle in handles {
        handle.join().unwrap();
    }
    let verification = log.verify().unwrap();
    assert!(verification.valid, "{:?}", verification.failures);
    assert_eq!(verification.complete_frames, workers * per_worker);
    let bytes = fs::read(temp.audit_log()).unwrap();
    let scanned = scan(&bytes);
    let mut previous = ZERO_HASH;
    for frame in &scanned.frames {
        let record = frame.record.as_ref().unwrap();
        assert_eq!(record.prev_hash, previous);
        previous = record.hash;
    }
}

#[test]
fn stale_dead_holder_lock_is_reclaimed_but_fresh_lock_is_not() {
    let temp = TempDir::new("stale");
    let log_path = temp.audit_log();
    let config = AuditConfig {
        lock_timeout: Duration::from_millis(30),
        ..AuditConfig::default()
    };
    let log = AuditLog::open_with_config(&log_path, config.clone()).unwrap();
    let lock_path = log.lock_path();

    // Fresh lock held by a dead PID is not stolen.
    fs::write(
        &lock_path,
        format!(
            "pid={}\nstarted_at={}\ntoken=dead-fresh\n",
            dead_pid(),
            now_unix_secs()
        ),
    )
    .unwrap();
    let error = log
        .append_event(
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
    assert!(lock_path.exists());

    // Once older than 60 seconds with a dead PID, the lock is reclaimed.
    fs::write(
        &lock_path,
        format!(
            "pid={}\nstarted_at={}\ntoken=dead-old\n",
            dead_pid(),
            now_unix_secs() - 61
        ),
    )
    .unwrap();
    let outcome = log
        .append_event(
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
    assert!(!lock_path.exists());
    assert!(log.verify().unwrap().valid);
}

#[test]
fn startup_recovery_truncates_partial_tail_before_append() {
    let temp = TempDir::new("recover");
    let log_path = temp.audit_log();
    let log = AuditLog::open(&log_path).unwrap();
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
    let prefix_len = fs::metadata(&log_path).unwrap().len();
    drop(log);

    // Simulate a crash in the middle of the next frame.
    let mut bytes = fs::read(&log_path).unwrap();
    bytes.extend_from_slice(&20u32.to_be_bytes());
    bytes.extend_from_slice(&[0x83, 0x01, 0x02]);
    fs::write(&log_path, &bytes).unwrap();

    let log = AuditLog::open(&log_path).unwrap();
    assert!(
        !log.verify().unwrap().valid,
        "verify reports the partial tail"
    );
    let second = log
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
    assert_eq!(second.prev_hash, first.hash);
    assert_eq!(
        fs::metadata(&log_path).unwrap().len(),
        prefix_len + frame_record(&second).unwrap().len() as u64
    );
    let verification = log.verify().unwrap();
    assert!(verification.valid);
    assert_eq!(verification.complete_frames, 2);
}

#[test]
fn explicit_recover_reports_truncation_and_rearms_checks() {
    let temp = TempDir::new("explicit-recover");
    let log_path = temp.audit_log();
    let log = AuditLog::open(&log_path).unwrap();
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
    let mut bytes = fs::read(&log_path).unwrap();
    bytes.extend_from_slice(&[0x00, 0x34]);
    fs::write(&log_path, &bytes).unwrap();

    let log = AuditLog::open(&log_path).unwrap();
    let report = log.recover().unwrap();
    assert_eq!(report.truncated_bytes, 2);
    assert!(report.rewritten);
    assert!(report.verify.valid);
    assert_eq!(report.verify.last_reason, 255);
    assert_eq!(report.verify.complete_frames, 1);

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
fn complete_invalid_frame_fails_closed_without_append() {
    let temp = TempDir::new("corrupt");
    let log_path = temp.audit_log();
    let log = AuditLog::open(&log_path).unwrap();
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
    let good_len = fs::metadata(&log_path).unwrap().len();
    drop(log);

    let mut bytes = fs::read(&log_path).unwrap();
    bytes.extend_from_slice(&3u32.to_be_bytes());
    bytes.extend_from_slice(&[0x83, 0x01, 0x02]);
    fs::write(&log_path, &bytes).unwrap();

    let log = AuditLog::open(&log_path).unwrap();
    let verify = log.verify().unwrap();
    assert!(!verify.valid);
    assert_eq!(verify.complete_frames, 2);
    assert!(matches!(log.recover(), Err(AuditError::Corrupt(_))));
    let error = log
        .append_event(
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
    assert_eq!(fs::read(&log_path).unwrap().len() as u64, good_len + 7);
    assert!(!log.lock_path().exists(), "failed append releases the lock");
}

#[test]
fn pre_append_retention_check_runs_before_first_append_after_restart() {
    let temp = TempDir::new("pre-append");
    let log_path = temp.audit_log();
    let config = AuditConfig {
        retention_secs: 100,
        ..AuditConfig::default()
    };
    let log = AuditLog::open_with_config(&log_path, config.clone()).unwrap();
    let old = log
        .append_event(
            1000,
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
    drop(log);

    // Restart much later: the first append must delete the expired record and
    // write a new anchor before appending, then chain the new record to the
    // anchor-only log's anchor hash.
    let log = AuditLog::open_with_config(&log_path, config).unwrap();
    let fresh = log
        .append_event(
            2000,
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
    let bytes = fs::read(&log_path).unwrap();
    let scanned = scan(&bytes);
    assert_eq!(scanned.frames.len(), 2);
    let anchor = scanned.frames[0].record.as_ref().unwrap();
    assert!(anchor.is_anchor());
    assert_eq!(anchor.timestamp, 1000);
    assert_eq!(anchor.prev_hash, old.hash);
    assert_eq!(fresh.prev_hash, anchor.hash);
    assert_eq!(scanned.frames[1].record.as_ref().unwrap(), &fresh);
    assert!(log.verify().unwrap().valid);
}

#[test]
fn post_append_capacity_check_rewrites_with_anchor_under_lock() {
    let temp = TempDir::new("capacity");
    let log_path = temp.audit_log();
    let config = AuditConfig {
        cap_bytes: 500,
        retention_secs: 1_000_000,
        ..AuditConfig::default()
    };
    let log = AuditLog::open_with_config(&log_path, config).unwrap();
    let mut records = Vec::new();
    let mut triggered_outcome = None;
    for index in 0..5u64 {
        let outcome = log
            .append_event(
                1000 + index,
                AuditEventValue::ModuleDenied,
                "terminal",
                Some(ReasonCode::PolicyDenied),
                PEER,
                SESSION,
                Vec::new(),
            )
            .unwrap();
        if outcome.deleted_count > 0 {
            triggered_outcome = Some(outcome.clone());
        }
        records.push(outcome.written.unwrap());
    }
    let outcome = triggered_outcome.expect("capacity trigger fired");
    assert!(outcome.deleted_count >= 1);
    let bytes = fs::read(&log_path).unwrap();
    let scanned = scan(&bytes);
    let anchor = scanned.frames[0].record.as_ref().unwrap();
    assert!(anchor.is_anchor());
    assert_eq!(anchor.timestamp, records[2].timestamp);
    assert_eq!(anchor.prev_hash, records[2].hash);
    let verification = verify_bytes(&bytes);
    assert!(verification.valid, "{:?}", verification.failures);
    assert_eq!(verification.last_reason, 4);
    let _ = log.verify().unwrap();
}

#[test]
fn post_append_retention_check_deletes_old_prefix() {
    let temp = TempDir::new("retention");
    let log_path = temp.audit_log();
    let config = AuditConfig {
        retention_secs: 100,
        ..AuditConfig::default()
    };
    let log = AuditLog::open_with_config(&log_path, config).unwrap();
    let first = log
        .append_event(
            1000,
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
    let outcome = log
        .append_event(
            1200,
            AuditEventValue::SessionEnd,
            "",
            None,
            PEER,
            SESSION,
            Vec::new(),
        )
        .unwrap();
    assert_eq!(outcome.deleted_count, 1);
    let bytes = fs::read(&log_path).unwrap();
    let scanned = scan(&bytes);
    assert_eq!(scanned.frames.len(), 2);
    let anchor = scanned.frames[0].record.as_ref().unwrap();
    assert!(anchor.is_anchor());
    assert_eq!(anchor.prev_hash, first.hash);
    assert_eq!(anchor.timestamp, 1000);
    assert_eq!(
        scanned.frames[1].record.as_ref().unwrap(),
        outcome.written.as_ref().unwrap()
    );
    assert!(verify_bytes(&bytes).valid);
}

#[test]
fn delete_if_needed_is_explicit_and_idempotent() {
    let temp = TempDir::new("delete-now");
    let log = AuditLog::open(temp.audit_log()).unwrap();
    log.append_event(
        1000,
        AuditEventValue::ModuleDenied,
        "terminal",
        Some(ReasonCode::PolicyDenied),
        PEER,
        SESSION,
        Vec::new(),
    )
    .unwrap();
    log.append_event(
        1650,
        AuditEventValue::SessionEnd,
        "",
        None,
        PEER,
        SESSION,
        Vec::new(),
    )
    .unwrap();
    // Use an explicit delete call on a log configured with a retention period.
    drop(log);
    let config = AuditConfig {
        retention_secs: 100,
        ..AuditConfig::default()
    };
    let log = AuditLog::open_with_config(temp.audit_log(), config).unwrap();
    let first = log.delete_if_needed(1700).unwrap();
    assert_eq!(first.deleted_count, 1);
    assert!(first.verify.valid);
    let second = log.delete_if_needed(1700).unwrap();
    assert_eq!(second.deleted_count, 0);
    assert!(second.verify.valid);
}

#[test]
fn open_tightens_existing_broad_permissions() {
    let temp = TempDir::new("perms");
    fs::set_permissions(temp.path(), fs::Permissions::from_mode(0o755)).unwrap();
    let log_path = temp.audit_log();
    fs::write(&log_path, []).unwrap();
    fs::set_permissions(&log_path, fs::Permissions::from_mode(0o644)).unwrap();
    let _log = AuditLog::open(&log_path).unwrap();
    assert_eq!(
        temp.path().metadata().unwrap().permissions().mode() & 0o777,
        0o700
    );
    assert_eq!(
        log_path.metadata().unwrap().permissions().mode() & 0o777,
        0o600
    );
}

#[test]
fn invalid_typed_events_are_rejected_without_writing() {
    let temp = TempDir::new("invalid-events");
    let log = AuditLog::open(temp.audit_log()).unwrap();
    assert!(matches!(
        log.append_event(
            100,
            AuditEventValue::ChainAnchor,
            "",
            None,
            PEER,
            SESSION,
            Vec::new()
        ),
        Err(AuditError::InvalidRecord(_))
    ));
    assert!(matches!(
        log.append_event(
            100,
            AuditEventValue::PolicyApplied,
            "",
            Some(ReasonCode::PolicyDenied),
            PEER,
            SESSION,
            Vec::new()
        ),
        Err(AuditError::InvalidRecord(_))
    ));
    assert_eq!(fs::read(temp.audit_log()).unwrap(), Vec::<u8>::new());
    assert!(log.verify().unwrap().valid);
}

#[test]
fn delete_after_anchor_only_can_append_again() {
    let temp = TempDir::new("anchor-append");
    let log = AuditLog::open(temp.audit_log()).unwrap();
    let first = log
        .append_event(
            100,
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
    drop(log);
    let config = AuditConfig {
        retention_secs: 100,
        ..AuditConfig::default()
    };
    let log = AuditLog::open_with_config(temp.audit_log(), config).unwrap();
    let outcome = log.delete_if_needed(1000).unwrap();
    assert_eq!(outcome.deleted_count, 1);
    assert!(outcome.anchor.is_some());
    let anchor = outcome.anchor.unwrap();
    assert_eq!(anchor.prev_hash, first.hash);
    assert!(log.verify().unwrap().valid);
    assert_eq!(log.verify().unwrap().last_reason, 255);
    let next = log
        .append_event(
            1000,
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
    assert_eq!(next.prev_hash, anchor.hash);
    let verification = log.verify().unwrap();
    assert!(verification.valid);
    assert_eq!(verification.complete_frames, 2);
}

#[test]
fn corpus_delete_case_replays_deterministically_through_file_storage() {
    // Cross-check one corpus expect_file case against the file-backed delete path.
    let cases = load_corpus(include_bytes!("../fixtures/audit_corpus.cbor")).unwrap();
    let delete_case: &AuditCase = cases
        .iter()
        .find(|case| {
            case.input.op == AuditOp::Delete
                && case.input.expect_file.is_some()
                && case.input.cap_bytes == 500
        })
        .expect("capacity delete corpus case");
    let temp = TempDir::new("corpus-delete");
    fs::write(temp.audit_log(), &delete_case.input.payload).unwrap();
    let config = AuditConfig {
        cap_bytes: delete_case.input.cap_bytes,
        retention_secs: delete_case.input.retention_secs,
        ..AuditConfig::default()
    };
    let log = AuditLog::open_with_config(temp.audit_log(), config).unwrap();
    let outcome = log.delete_if_needed(delete_case.input.now).unwrap();
    let input_frames = scan(&delete_case.input.payload).frames.len();
    let expected_frames = scan(&delete_case.input.expect_file.clone().unwrap())
        .frames
        .len();
    // Output is one new anchor plus the surviving suffix frames.
    assert_eq!(outcome.deleted_count, input_frames + 1 - expected_frames);
    assert_eq!(
        fs::read(temp.audit_log()).unwrap(),
        delete_case.input.expect_file.clone().unwrap()
    );
}
