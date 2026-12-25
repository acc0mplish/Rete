//! Grant single-consumption tests backed by the M1 audit ledger.

mod common;

use airhand_approval::{
    ApprovalGrantBinding, ApprovalGrantOutcome, CancelVerdict, DecisionValue, Ed25519Crypto,
    GrantLedger, GrantStatus, RemoteApprovalChannel, RemoteApprovalConfig, RemoteApprovalOutcome,
    cancel_approval_grant, consume_approval_grant,
};
use airhand_module::reason::ReasonCode;
use common::{
    FixtureKeys, FixtureTransport, SequentialNonces, SharedTime, TempDir, response_bytes,
    sample_context, signed_certificate, signed_decision, signed_revocation,
};

fn binding_for(request_id: [u8; 16], expires_at: u64) -> ApprovalGrantBinding {
    ApprovalGrantBinding {
        request_id,
        org_id: [0x0A; 16],
        session_nonce: [0x0B; 16],
        module: "terminal".to_owned(),
        params_hash: [0xA1; 32],
        peer_key_hash: [0xB2; 32],
        expires_at,
    }
}

#[test]
fn approved_outcome_grant_is_consumed_once_and_survives_restart() {
    let keys = FixtureKeys::new();
    let context = sample_context(&keys, 1_000);
    let certificate = signed_certificate(&keys, 500);
    let revocation = signed_revocation(&keys, 99, 1);
    let decision = signed_decision(&keys, &context, DecisionValue::Approve, &certificate);
    let response = response_bytes(Some(decision), certificate, revocation);
    let mut transport = FixtureTransport::queued(vec![Ok(response)]);
    let shared = SharedTime::new(100);
    let clock = shared.clock();
    let mut sleeper = shared.sleeper();
    let mut nonces = SequentialNonces::new(1);
    let mut channel = RemoteApprovalChannel::new(RemoteApprovalConfig::new(
        "https://org.example/approval".into(),
    ));
    let outcome = channel
        .await_decision(
            &context,
            &keys.pin(),
            &Ed25519Crypto,
            &keys.host,
            &mut transport,
            &clock,
            &mut sleeper,
            &mut nonces,
            100,
        )
        .unwrap();
    let RemoteApprovalOutcome::Approved { grant, .. } = outcome else {
        panic!("expected an approved outcome");
    };
    assert_eq!(grant.request_id, context.request_id.into_bytes());
    assert_eq!(grant.org_id, context.org_id.into_bytes());
    assert_eq!(grant.session_nonce, context.session_nonce);
    assert_eq!(grant.module, "terminal");
    assert_eq!(grant.params_hash, context.params_hash);
    assert_eq!(grant.peer_key_hash, context.peer_key_hash);
    assert_eq!(grant.expires_at, context.expires_at);

    let temp = TempDir::new("grant-once");
    let audit_path = temp.audit_log();
    let ledger = GrantLedger::open(&audit_path).unwrap();
    let first = consume_approval_grant(&ledger, &grant, 101).unwrap();
    assert_eq!(first, ApprovalGrantOutcome::Allowed { consumed_at: 101 });
    assert!(first.permitted());
    assert_eq!(first.reason_code(), None);

    let second = consume_approval_grant(&ledger, &grant, 102).unwrap();
    assert_eq!(
        second,
        ApprovalGrantOutcome::AlreadyConsumed { consumed_at: 101 }
    );
    assert!(!second.permitted());
    assert_eq!(second.reason_code(), Some(ReasonCode::ApprovalDenied));
    assert_eq!(
        ledger.status(&grant.request_id).unwrap(),
        Some(GrantStatus::Consumed {
            org_id: context.org_id.into_bytes(),
            session_nonce: context.session_nonce,
            module: "terminal".to_owned(),
            params_hash: context.params_hash,
            peer_key_hash: context.peer_key_hash,
            expires_at: context.expires_at,
            consumed_at: 101,
        })
    );
    drop(ledger);

    // Restart: the audit ledger still prevents a second consumption.
    let ledger = GrantLedger::open(&audit_path).unwrap();
    let after_restart = consume_approval_grant(&ledger, &grant, 103).unwrap();
    assert_eq!(
        after_restart,
        ApprovalGrantOutcome::AlreadyConsumed { consumed_at: 101 }
    );
    assert!(!after_restart.permitted());
}

#[test]
fn grant_expiry_rejects_consumption_at_the_boundary() {
    let temp = TempDir::new("grant-expiry");
    let ledger = GrantLedger::open(temp.audit_log()).unwrap();
    let before = binding_for([1; 16], 200);
    assert_eq!(
        consume_approval_grant(&ledger, &before, 199).unwrap(),
        ApprovalGrantOutcome::Allowed { consumed_at: 199 }
    );

    let at_expiry = binding_for([2; 16], 200);
    let outcome = consume_approval_grant(&ledger, &at_expiry, 200).unwrap();
    assert_eq!(outcome, ApprovalGrantOutcome::Expired { expires_at: 200 });
    assert!(!outcome.permitted());
    assert_eq!(outcome.reason_code(), Some(ReasonCode::ApprovalDenied));
    assert_eq!(ledger.status(&at_expiry.request_id).unwrap(), None);

    let past_expiry = binding_for([3; 16], 200);
    assert_eq!(
        consume_approval_grant(&ledger, &past_expiry, 201).unwrap(),
        ApprovalGrantOutcome::Expired { expires_at: 200 }
    );
    assert_eq!(ledger.status(&past_expiry.request_id).unwrap(), None);
}

#[test]
fn cancellation_before_consumption_wins_and_persists() {
    let temp = TempDir::new("grant-cancel");
    let ledger = GrantLedger::open(temp.audit_log()).unwrap();
    let binding = binding_for([4; 16], 1_000);
    assert_eq!(
        cancel_approval_grant(&ledger, binding.request_id, 150).unwrap(),
        CancelVerdict::Cancelled { cancelled_at: 150 }
    );
    let outcome = consume_approval_grant(&ledger, &binding, 151).unwrap();
    assert_eq!(
        outcome,
        ApprovalGrantOutcome::Cancelled { cancelled_at: 150 }
    );
    assert!(!outcome.permitted());
    assert_eq!(outcome.reason_code(), Some(ReasonCode::ApprovalDenied));
    assert_eq!(
        cancel_approval_grant(&ledger, binding.request_id, 152).unwrap(),
        CancelVerdict::AlreadyCancelled { cancelled_at: 150 }
    );
    drop(ledger);

    let ledger = GrantLedger::open(temp.audit_log()).unwrap();
    assert_eq!(
        consume_approval_grant(&ledger, &binding, 153).unwrap(),
        ApprovalGrantOutcome::Cancelled { cancelled_at: 150 }
    );

    // Cancellation after consumption does not override the consumed grant.
    let consumed = binding_for([5; 16], 1_000);
    consume_approval_grant(&ledger, &consumed, 200).unwrap();
    assert_eq!(
        cancel_approval_grant(&ledger, consumed.request_id, 201).unwrap(),
        CancelVerdict::AlreadyConsumed { consumed_at: 200 }
    );
    assert_eq!(
        consume_approval_grant(&ledger, &consumed, 202).unwrap(),
        ApprovalGrantOutcome::AlreadyConsumed { consumed_at: 200 }
    );
}

#[test]
fn binding_mismatch_is_rejected_without_consuming_again() {
    let temp = TempDir::new("grant-binding");
    let ledger = GrantLedger::open(temp.audit_log()).unwrap();
    let original = binding_for([6; 16], 1_000);
    assert_eq!(
        consume_approval_grant(&ledger, &original, 100).unwrap(),
        ApprovalGrantOutcome::Allowed { consumed_at: 100 }
    );

    let mut different_params = original.clone();
    different_params.params_hash = [0xFF; 32];
    assert_eq!(
        consume_approval_grant(&ledger, &different_params, 101).unwrap(),
        ApprovalGrantOutcome::BindingMismatch
    );

    let mut different_peer = original.clone();
    different_peer.peer_key_hash = [0xCC; 32];
    assert_eq!(
        consume_approval_grant(&ledger, &different_peer, 101).unwrap(),
        ApprovalGrantOutcome::BindingMismatch
    );

    let mut different_module = original.clone();
    different_module.module = "media.mic".to_owned();
    assert_eq!(
        consume_approval_grant(&ledger, &different_module, 101).unwrap(),
        ApprovalGrantOutcome::BindingMismatch
    );

    let mut different_expiry = original.clone();
    different_expiry.expires_at = 2_000;
    assert_eq!(
        consume_approval_grant(&ledger, &different_expiry, 101).unwrap(),
        ApprovalGrantOutcome::BindingMismatch
    );

    let mut different_org = original.clone();
    different_org.org_id = [0xDD; 16];
    assert_eq!(
        consume_approval_grant(&ledger, &different_org, 101).unwrap(),
        ApprovalGrantOutcome::BindingMismatch
    );

    let mut different_session = original.clone();
    different_session.session_nonce = [0xEE; 16];
    assert_eq!(
        consume_approval_grant(&ledger, &different_session, 101).unwrap(),
        ApprovalGrantOutcome::BindingMismatch
    );

    // The original binding still reports its single consumption.
    assert_eq!(
        consume_approval_grant(&ledger, &original, 102).unwrap(),
        ApprovalGrantOutcome::AlreadyConsumed { consumed_at: 100 }
    );
}

#[test]
fn timed_out_or_denied_outcomes_carry_no_grant_binding() {
    let keys = FixtureKeys::new();
    let context = sample_context(&keys, 1_000);
    let certificate = signed_certificate(&keys, 500);
    let revocation = signed_revocation(&keys, 99, 1);
    let decision = signed_decision(&keys, &context, DecisionValue::Deny, &certificate);
    let response = response_bytes(Some(decision), certificate, revocation);
    let mut transport = FixtureTransport::queued(vec![Ok(response)]);
    let shared = SharedTime::new(100);
    let clock = shared.clock();
    let mut sleeper = shared.sleeper();
    let mut nonces = SequentialNonces::new(1);
    let mut channel = RemoteApprovalChannel::new(RemoteApprovalConfig::new(
        "https://org.example/approval".into(),
    ));
    let denied = channel
        .await_decision(
            &context,
            &keys.pin(),
            &Ed25519Crypto,
            &keys.host,
            &mut transport,
            &clock,
            &mut sleeper,
            &mut nonces,
            100,
        )
        .unwrap();
    assert!(denied.grant_binding().is_none());
    assert_eq!(denied.reason_code(), Some(ReasonCode::ApprovalDenied));

    let mut none_transport =
        FixtureTransport::repeating(Err(airhand_approval::TransportError::unavailable("down")));
    let timeout_shared = SharedTime::new(100);
    let timeout_clock = timeout_shared.clock();
    let mut timeout_sleeper = timeout_shared.sleeper();
    let mut timeout_nonces = SequentialNonces::new(1);
    let mut timeout_channel = RemoteApprovalChannel::new(RemoteApprovalConfig::new(
        "https://org.example/approval".into(),
    ));
    let timed_out = timeout_channel
        .await_decision(
            &context,
            &keys.pin(),
            &Ed25519Crypto,
            &keys.host,
            &mut none_transport,
            &timeout_clock,
            &mut timeout_sleeper,
            &mut timeout_nonces,
            100,
        )
        .unwrap();
    assert!(timed_out.grant_binding().is_none());
    assert_eq!(timed_out.reason_code(), Some(ReasonCode::ApprovalDenied));
    assert_eq!(transport.polls.len(), 1);
}
