//! Persistent grant consumption ledger tests.

mod common;

use std::fs;
use std::time::Duration;

use airhand_audit::{
    AuditError, CancelVerdict, GrantConsumption, GrantLedger, GrantLedgerConfig, GrantStatus,
    GrantVerdict, audit_lock_path,
};
use common::TempDir;

fn request(id: u8) -> GrantConsumption {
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

#[test]
fn consume_once_and_persist_across_restart() {
    let temp = TempDir::new("grant-once");
    let audit_path = temp.audit_log();
    let ledger = GrantLedger::open(&audit_path).unwrap();
    assert_eq!(ledger.path(), temp.join("grants.log"));
    assert!(ledger.path().exists());
    assert!(airhand_audit::paths::path_is_private(ledger.path()).unwrap());

    let grant = request(1);
    assert_eq!(
        ledger.consume(&grant, 100).unwrap(),
        GrantVerdict::Consumed { consumed_at: 100 }
    );
    assert_eq!(
        ledger.consume(&grant, 101).unwrap(),
        GrantVerdict::AlreadyConsumed { consumed_at: 100 }
    );
    assert!(!audit_lock_path(&audit_path).exists());
    drop(ledger);

    // Restart: the consumption record survives and prevents reuse.
    let ledger = GrantLedger::open(&audit_path).unwrap();
    assert_eq!(
        ledger.consume(&grant, 102).unwrap(),
        GrantVerdict::AlreadyConsumed { consumed_at: 100 }
    );
    assert_eq!(
        ledger.status(&grant.request_id).unwrap(),
        Some(GrantStatus::Consumed {
            org_id: [0x0A; 16],
            session_nonce: [0x0B; 16],
            module: "terminal".to_owned(),
            params_hash: [0xA1; 32],
            peer_key_hash: [0xB2; 32],
            expires_at: 1_000,
            consumed_at: 100,
        })
    );
}

#[test]
fn binding_mismatch_is_rejected_without_consuming_again() {
    let temp = TempDir::new("grant-binding");
    let ledger = GrantLedger::open(temp.audit_log()).unwrap();
    let grant = request(2);
    assert_eq!(
        ledger.consume(&grant, 100).unwrap(),
        GrantVerdict::Consumed { consumed_at: 100 }
    );

    let mut different_params = grant.clone();
    different_params.params_hash = [0xFF; 32];
    assert_eq!(
        ledger.consume(&different_params, 101).unwrap(),
        GrantVerdict::BindingMismatch
    );

    let mut different_module = grant.clone();
    different_module.module = "media.mic".to_owned();
    assert_eq!(
        ledger.consume(&different_module, 101).unwrap(),
        GrantVerdict::BindingMismatch
    );

    let mut different_peer = grant.clone();
    different_peer.peer_key_hash = [0xCC; 32];
    assert_eq!(
        ledger.consume(&different_peer, 101).unwrap(),
        GrantVerdict::BindingMismatch
    );

    let mut different_expiry = grant.clone();
    different_expiry.expires_at = 2_000;
    assert_eq!(
        ledger.consume(&different_expiry, 101).unwrap(),
        GrantVerdict::BindingMismatch
    );

    let mut different_org = grant.clone();
    different_org.org_id = [0xDD; 16];
    assert_eq!(
        ledger.consume(&different_org, 101).unwrap(),
        GrantVerdict::BindingMismatch
    );

    let mut different_session = grant.clone();
    different_session.session_nonce = [0xEE; 16];
    assert_eq!(
        ledger.consume(&different_session, 101).unwrap(),
        GrantVerdict::BindingMismatch
    );

    // The original binding still reports the single consumption.
    assert_eq!(
        ledger.consume(&grant, 102).unwrap(),
        GrantVerdict::AlreadyConsumed { consumed_at: 100 }
    );
}

#[test]
fn cancellation_before_consumption_wins_and_persists() {
    let temp = TempDir::new("grant-cancel-first");
    let audit_path = temp.audit_log();
    let ledger = GrantLedger::open(&audit_path).unwrap();
    let grant = request(3);
    assert_eq!(
        ledger.cancel(grant.request_id, 200).unwrap(),
        CancelVerdict::Cancelled { cancelled_at: 200 }
    );
    assert_eq!(
        ledger.consume(&grant, 201).unwrap(),
        GrantVerdict::Cancelled { cancelled_at: 200 }
    );
    assert_eq!(
        ledger.cancel(grant.request_id, 202).unwrap(),
        CancelVerdict::AlreadyCancelled { cancelled_at: 200 }
    );
    drop(ledger);

    let ledger = GrantLedger::open(&audit_path).unwrap();
    assert_eq!(
        ledger.consume(&grant, 300).unwrap(),
        GrantVerdict::Cancelled { cancelled_at: 200 }
    );
    assert_eq!(
        ledger.status(&grant.request_id).unwrap(),
        Some(GrantStatus::Cancelled { cancelled_at: 200 })
    );
}

#[test]
fn cancellation_after_consumption_does_not_override() {
    let temp = TempDir::new("grant-consume-first");
    let ledger = GrantLedger::open(temp.audit_log()).unwrap();
    let grant = request(4);
    assert_eq!(
        ledger.consume(&grant, 100).unwrap(),
        GrantVerdict::Consumed { consumed_at: 100 }
    );
    assert_eq!(
        ledger.cancel(grant.request_id, 110).unwrap(),
        CancelVerdict::AlreadyConsumed { consumed_at: 100 }
    );
    assert_eq!(
        ledger.consume(&grant, 111).unwrap(),
        GrantVerdict::AlreadyConsumed { consumed_at: 100 }
    );
}

#[test]
fn expired_grant_is_not_consumed_or_recorded() {
    let temp = TempDir::new("grant-expired");
    let ledger = GrantLedger::open(temp.audit_log()).unwrap();
    let grant = request(5);
    assert_eq!(
        ledger.consume(&grant, 1_000).unwrap(),
        GrantVerdict::Expired { expires_at: 1_000 }
    );
    assert_eq!(ledger.status(&grant.request_id).unwrap(), None);
    assert_eq!(fs::metadata(ledger.path()).unwrap().len(), 0);

    // Before expiry it consumes normally.
    assert_eq!(
        ledger.consume(&grant, 999).unwrap(),
        GrantVerdict::Consumed { consumed_at: 999 }
    );
}

#[test]
fn grants_are_independent_and_cancel_does_not_block_other_ids() {
    let temp = TempDir::new("grant-independent");
    let ledger = GrantLedger::open(temp.audit_log()).unwrap();
    let first = request(6);
    let second = request(7);
    assert_eq!(
        ledger.consume(&first, 10).unwrap(),
        GrantVerdict::Consumed { consumed_at: 10 }
    );
    assert_eq!(
        ledger.cancel(second.request_id, 11).unwrap(),
        CancelVerdict::Cancelled { cancelled_at: 11 }
    );
    assert_eq!(
        ledger.consume(&second, 12).unwrap(),
        GrantVerdict::Cancelled { cancelled_at: 11 }
    );
    assert_eq!(
        ledger.consume(&first, 13).unwrap(),
        GrantVerdict::AlreadyConsumed { consumed_at: 10 }
    );
    assert_eq!(ledger.status(&[9; 16]).unwrap(), None);
}

#[test]
fn partial_tail_is_recovered_before_next_operation() {
    let temp = TempDir::new("grant-recover");
    let audit_path = temp.audit_log();
    let ledger = GrantLedger::open(&audit_path).unwrap();
    assert_eq!(
        ledger.consume(&request(8), 10).unwrap(),
        GrantVerdict::Consumed { consumed_at: 10 }
    );
    let grants_path = ledger.path().to_path_buf();
    drop(ledger);
    let mut bytes = fs::read(&grants_path).unwrap();
    let complete_len = bytes.len();
    bytes.extend_from_slice(&20u32.to_be_bytes());
    bytes.extend_from_slice(&[0x83, 0x01]);
    fs::write(&grants_path, &bytes).unwrap();

    let ledger = GrantLedger::open(&audit_path).unwrap();
    assert_eq!(
        ledger.consume(&request(8), 11).unwrap(),
        GrantVerdict::AlreadyConsumed { consumed_at: 10 }
    );
    assert_eq!(
        fs::metadata(&grants_path).unwrap().len() as usize,
        complete_len
    );
    assert_eq!(
        ledger.consume(&request(9), 12).unwrap(),
        GrantVerdict::Consumed { consumed_at: 12 }
    );
    assert!(fs::metadata(&grants_path).unwrap().len() as usize > complete_len);
}

#[test]
fn corrupt_grant_record_fails_closed() {
    let temp = TempDir::new("grant-corrupt");
    let audit_path = temp.audit_log();
    let ledger = GrantLedger::open(&audit_path).unwrap();
    assert_eq!(
        ledger.consume(&request(10), 10).unwrap(),
        GrantVerdict::Consumed { consumed_at: 10 }
    );
    let grants_path = ledger.path().to_path_buf();
    drop(ledger);
    let mut bytes = fs::read(&grants_path).unwrap();
    bytes.extend_from_slice(&3u32.to_be_bytes());
    bytes.extend_from_slice(&[0x83, 0x01, 0x02]);
    fs::write(&grants_path, &bytes).unwrap();

    let ledger = GrantLedger::open(&audit_path).unwrap();
    assert!(matches!(
        ledger.consume(&request(10), 11),
        Err(AuditError::GrantCorrupt(_))
    ));
    assert!(matches!(
        ledger.cancel([1; 16], 12),
        Err(AuditError::GrantCorrupt(_))
    ));
    assert!(matches!(
        ledger.status(&[10; 16]),
        Err(AuditError::GrantCorrupt(_))
    ));
}

#[test]
fn live_audit_lock_blocks_grant_ledger_until_timeout() {
    let temp = TempDir::new("grant-lock");
    let audit_path = temp.audit_log();
    let config = GrantLedgerConfig {
        lock_timeout: Duration::from_millis(20),
    };
    let ledger = GrantLedger::open_with_config(&audit_path, config).unwrap();
    let lock_path = audit_lock_path(&audit_path);
    fs::write(
        &lock_path,
        format!(
            "pid={}\nstarted_at={}\ntoken=manual\n",
            std::process::id(),
            airhand_audit::lock::now_unix_secs()
        ),
    )
    .unwrap();
    assert!(matches!(
        ledger.consume(&request(11), 10),
        Err(AuditError::LockBusy)
    ));
    assert!(lock_path.exists());
}

#[test]
fn legacy_consumed_record_remains_readable_and_does_not_allow_reuse() {
    use airhand_audit::cbor::Encoder;

    let temp = TempDir::new("grant-legacy");
    let audit_path = temp.audit_log();
    let ledger = GrantLedger::open(&audit_path).unwrap();
    let grants_path = ledger.path().to_path_buf();
    drop(ledger);

    // Earlier 7-element consumed layout without organization/session fields.
    let mut encoder = Encoder::new();
    encoder.array(7);
    encoder.uint(0);
    encoder.bytes(&[9; 16]);
    encoder.text("terminal");
    encoder.bytes(&[0xA1; 32]);
    encoder.bytes(&[0xB2; 32]);
    encoder.uint(1_000);
    encoder.uint(100);
    let body = encoder.into_bytes();
    let mut framed = (body.len() as u32).to_be_bytes().to_vec();
    framed.extend_from_slice(&body);
    fs::write(&grants_path, framed).unwrap();

    let ledger = GrantLedger::open(&audit_path).unwrap();
    let grant = request(9);
    assert_eq!(
        ledger.consume(&grant, 101).unwrap(),
        GrantVerdict::BindingMismatch
    );
    let mut zero_binding = grant.clone();
    zero_binding.org_id = [0; 16];
    zero_binding.session_nonce = [0; 16];
    assert_eq!(
        ledger.consume(&zero_binding, 102).unwrap(),
        GrantVerdict::AlreadyConsumed { consumed_at: 100 }
    );
    // New 9-element records can still be appended after a legacy record.
    let fresh = request(10);
    assert_eq!(
        ledger.consume(&fresh, 104).unwrap(),
        GrantVerdict::Consumed { consumed_at: 104 }
    );
}
