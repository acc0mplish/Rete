//! End-to-end remote approval channel tests with a fixture transport.

mod common;

use airhand_approval::{
    ApprovalContext, ApprovalError, DecisionValue, Ed25519Crypto, PollAuthExpectation,
    PollAuthPayload, PollReplayGuard, RemoteApprovalChannel, RemoteApprovalConfig,
    RemoteApprovalOutcome, RequestId, TimeoutCause, TransportError,
};
use airhand_module::identity::KeyId;
use airhand_module::reason::ReasonCode;
use common::{
    FakeSleeper, FixtureKeys, FixtureTransport, SequentialNonces, SharedTime, build_certificate,
    build_certificate_with_key_id, build_decision, build_revocation, host_key_hash, pin_for,
    registration_payload, response_bytes, sample_context, signed_certificate, signed_decision,
    signed_revocation,
};

fn endpoint() -> airhand_approval::Endpoint {
    airhand_approval::Endpoint::new("https://org.example/approval")
}

fn config() -> RemoteApprovalConfig {
    RemoteApprovalConfig::new(endpoint())
}

fn run(
    channel: &mut RemoteApprovalChannel,
    context: &ApprovalContext,
    keys: &FixtureKeys,
    transport: &mut FixtureTransport,
    shared: &SharedTime,
    sleeper: &mut FakeSleeper,
    nonces: &mut SequentialNonces,
    timeout_origin: u64,
) -> Result<RemoteApprovalOutcome, ApprovalError> {
    let clock = shared.clock();
    channel.await_decision(
        context,
        &keys.pin(),
        &Ed25519Crypto,
        &keys.host,
        transport,
        &clock,
        sleeper,
        nonces,
        timeout_origin,
    )
}

#[test]
fn registers_polls_and_accepts_signed_approval() {
    let keys = FixtureKeys::new();
    let context = sample_context(&keys, 1_000);
    let certificate = signed_certificate(&keys, 500);
    let revocation = signed_revocation(&keys, 95, 1);
    let decision = signed_decision(&keys, &context, DecisionValue::Approve, &certificate);
    let null_response = response_bytes(None, certificate.clone(), revocation.clone());
    let approved_response = response_bytes(Some(decision), certificate, revocation);
    let mut transport = FixtureTransport::queued(vec![Ok(null_response), Ok(approved_response)]);
    let shared = SharedTime::new(100);
    let mut sleeper = shared.sleeper();
    let mut nonces = SequentialNonces::new(1);
    let mut channel = RemoteApprovalChannel::new(config());

    let outcome = run(
        &mut channel,
        &context,
        &keys,
        &mut transport,
        &shared,
        &mut sleeper,
        &mut nonces,
        100,
    )
    .unwrap();

    assert!(outcome.is_approved());
    assert_eq!(outcome.request_id(), context.request_id);
    assert_eq!(outcome.reason_code(), None);
    assert_eq!(channel.last_revocation_version(), Some(1));
    match &outcome {
        RemoteApprovalOutcome::Approved {
            approval,
            certificate,
            revocation_version,
            grant,
        } => {
            assert_eq!(approval.decision(), DecisionValue::Approve);
            assert_eq!(approval.request_id(), context.request_id);
            assert_eq!(approval.params_hash(), &context.params_hash);
            assert_eq!(certificate.approver_key_id(), approval.approver_key_id());
            assert_eq!(*revocation_version, 1);
            assert_eq!(grant.request_id, context.request_id.into_bytes());
            assert_eq!(grant.module, "terminal");
            assert_eq!(grant.params_hash, context.params_hash);
            assert_eq!(grant.peer_key_hash, context.peer_key_hash);
            assert_eq!(grant.expires_at, context.expires_at);
        }
        other => panic!("expected approval, got {other:?}"),
    }

    assert_eq!(transport.endpoint_log.len(), 3);
    assert!(
        transport
            .endpoint_log
            .iter()
            .all(|item| *item == endpoint())
    );
    assert_eq!(transport.registrations.len(), 1);
    assert_eq!(transport.polls.len(), 2);
    assert_eq!(*sleeper.sleeps.borrow(), vec![2]);
    assert_eq!(shared.get(), 102);

    let registration = registration_payload(&transport);
    registration
        .verify_for_server(&Ed25519Crypto, &keys.host.public_key(), keys.org_id, 100)
        .unwrap();
    assert_eq!(registration.request_id(), context.request_id);
    assert_eq!(registration.org_id(), &context.org_id);
    assert_eq!(registration.host_key_hash(), &host_key_hash(&keys));
    assert_eq!(registration.params_hash(), &context.params_hash);

    let mut guard = PollReplayGuard::new();
    let expectation = PollAuthExpectation {
        org_id: context.org_id,
        request_id: context.request_id,
        host_key_hash: host_key_hash(&keys),
    };
    let mut seen_nonces: Vec<[u8; 16]> = Vec::new();
    for (index, poll) in transport.polls.iter().enumerate() {
        let payload = PollAuthPayload::from_cbor(poll).unwrap();
        assert!(!seen_nonces.contains(payload.nonce()));
        seen_nonces.push(*payload.nonce());
        guard
            .authenticate(
                &Ed25519Crypto,
                &keys.host.public_key(),
                &expectation,
                poll,
                100 + 2 * index as u64,
            )
            .unwrap();
    }
}

#[test]
fn verifies_signed_denial_and_maps_to_approval_denied() {
    let keys = FixtureKeys::new();
    let context = sample_context(&keys, 1_000);
    let certificate = signed_certificate(&keys, 500);
    let revocation = signed_revocation(&keys, 99, 1);
    let decision = signed_decision(&keys, &context, DecisionValue::Deny, &certificate);
    let denied_response = response_bytes(Some(decision), certificate, revocation);
    let mut transport = FixtureTransport::queued(vec![Ok(denied_response)]);
    let shared = SharedTime::new(100);
    let mut sleeper = shared.sleeper();
    let mut nonces = SequentialNonces::new(1);
    let mut channel = RemoteApprovalChannel::new(config());

    let outcome = run(
        &mut channel,
        &context,
        &keys,
        &mut transport,
        &shared,
        &mut sleeper,
        &mut nonces,
        100,
    )
    .unwrap();

    assert!(!outcome.is_approved());
    assert_eq!(outcome.reason_code(), Some(ReasonCode::ApprovalDenied));
    match outcome {
        RemoteApprovalOutcome::Denied { approval, .. } => {
            assert_eq!(approval.decision(), DecisionValue::Deny);
        }
        other => panic!("expected denial, got {other:?}"),
    }
}

#[test]
fn polling_timeout_uses_two_second_cadence_and_sixty_second_cap() {
    let keys = FixtureKeys::new();
    let context = sample_context(&keys, 1_000);
    let certificate = signed_certificate(&keys, 500);
    let revocation = signed_revocation(&keys, 99, 1);
    let null_response = response_bytes(None, certificate, revocation);
    let mut transport = FixtureTransport::repeating(Ok(null_response));
    let shared = SharedTime::new(100);
    let mut sleeper = shared.sleeper();
    let mut nonces = SequentialNonces::new(1);
    let mut channel = RemoteApprovalChannel::new(config());

    let outcome = run(
        &mut channel,
        &context,
        &keys,
        &mut transport,
        &shared,
        &mut sleeper,
        &mut nonces,
        100,
    )
    .unwrap();

    assert_eq!(
        outcome,
        RemoteApprovalOutcome::TimedOut {
            request_id: context.request_id,
            deadline: 160,
            cause: TimeoutCause::PollingTimeout,
        }
    );
    assert_eq!(outcome.reason_code(), Some(ReasonCode::ApprovalDenied));
    assert_eq!(transport.polls.len(), 30);
    assert_eq!(*sleeper.sleeps.borrow(), vec![2; 30]);
    assert_eq!(shared.get(), 160);
    for (index, poll) in transport.polls.iter().enumerate() {
        let payload = PollAuthPayload::from_cbor(poll).unwrap();
        assert_eq!(payload.timestamp(), 100 + 2 * index as u64);
    }
}

#[test]
fn grant_expiry_is_earlier_than_polling_timeout() {
    let keys = FixtureKeys::new();
    let context = sample_context(&keys, 110);
    let certificate = signed_certificate(&keys, 500);
    let revocation = signed_revocation(&keys, 99, 1);
    let null_response = response_bytes(None, certificate, revocation);
    let mut transport = FixtureTransport::repeating(Ok(null_response));
    let shared = SharedTime::new(100);
    let mut sleeper = shared.sleeper();
    let mut nonces = SequentialNonces::new(1);
    let mut channel = RemoteApprovalChannel::new(config());

    let outcome = run(
        &mut channel,
        &context,
        &keys,
        &mut transport,
        &shared,
        &mut sleeper,
        &mut nonces,
        100,
    )
    .unwrap();

    assert_eq!(
        outcome,
        RemoteApprovalOutcome::TimedOut {
            request_id: context.request_id,
            deadline: 110,
            cause: TimeoutCause::RequestExpired,
        }
    );
    assert_eq!(transport.polls.len(), 5);
    assert_eq!(*sleeper.sleeps.borrow(), vec![2; 5]);
}

#[test]
fn approval_arriving_at_or_after_deadline_is_discarded() {
    let keys = FixtureKeys::new();
    let context = sample_context(&keys, 1_000);
    let certificate = signed_certificate(&keys, 500);
    let revocation = signed_revocation(&keys, 99, 1);
    let decision = signed_decision(&keys, &context, DecisionValue::Approve, &certificate);
    let approved_response = response_bytes(Some(decision), certificate, revocation);

    let shared = SharedTime::new(100);
    let mut sleeper = shared.sleeper();
    let mut nonces = SequentialNonces::new(1);
    let mut transport =
        FixtureTransport::repeating(Ok(approved_response)).with_poll_clock(shared.clone(), 61);
    let mut channel = RemoteApprovalChannel::new(config());

    let outcome = run(
        &mut channel,
        &context,
        &keys,
        &mut transport,
        &shared,
        &mut sleeper,
        &mut nonces,
        100,
    )
    .unwrap();

    assert_eq!(
        outcome,
        RemoteApprovalOutcome::TimedOut {
            request_id: context.request_id,
            deadline: 160,
            cause: TimeoutCause::PollingTimeout,
        }
    );
    assert_eq!(transport.polls.len(), 1);
    assert!(sleeper.sleeps.borrow().is_empty());
}

#[test]
fn transient_transport_unavailable_is_retried_until_decision() {
    let keys = FixtureKeys::new();
    let context = sample_context(&keys, 1_000);
    let certificate = signed_certificate(&keys, 500);
    let revocation = signed_revocation(&keys, 99, 1);
    let decision = signed_decision(&keys, &context, DecisionValue::Approve, &certificate);
    let approved_response = response_bytes(Some(decision), certificate, revocation);
    let mut transport = FixtureTransport::queued(vec![
        Err(TransportError::unavailable("connection reset")),
        Ok(approved_response),
    ]);
    let shared = SharedTime::new(100);
    let mut sleeper = shared.sleeper();
    let mut nonces = SequentialNonces::new(1);
    let mut channel = RemoteApprovalChannel::new(config());

    let outcome = run(
        &mut channel,
        &context,
        &keys,
        &mut transport,
        &shared,
        &mut sleeper,
        &mut nonces,
        100,
    )
    .unwrap();

    assert!(outcome.is_approved());
    assert_eq!(transport.polls.len(), 2);
    assert_eq!(*sleeper.sleeps.borrow(), vec![2]);
}

#[test]
fn registration_and_poll_rejections_fail_closed_immediately() {
    let keys = FixtureKeys::new();
    let context = sample_context(&keys, 1_000);
    let shared = SharedTime::new(100);
    let mut nonces = SequentialNonces::new(1);
    let mut channel = RemoteApprovalChannel::new(config());

    let mut rejected = FixtureTransport::repeating(Err(TransportError::unavailable("unused")))
        .with_register_error(TransportError::rejected("request_id reused"));
    let mut sleeper = shared.sleeper();
    let error = run(
        &mut channel,
        &context,
        &keys,
        &mut rejected,
        &shared,
        &mut sleeper,
        &mut nonces,
        100,
    )
    .unwrap_err();
    assert_eq!(
        error,
        ApprovalError::Transport(TransportError::Rejected("request_id reused".to_owned()))
    );
    assert!(rejected.polls.is_empty());
    assert!(sleeper.sleeps.borrow().is_empty());

    let mut poll_rejected =
        FixtureTransport::repeating(Err(TransportError::rejected("poll authentication failed")));
    let error = run(
        &mut channel,
        &context,
        &keys,
        &mut poll_rejected,
        &shared,
        &mut sleeper,
        &mut nonces,
        100,
    )
    .unwrap_err();
    assert_eq!(
        error,
        ApprovalError::Transport(TransportError::Rejected(
            "poll authentication failed".to_owned()
        ))
    );
    assert_eq!(poll_rejected.polls.len(), 1);
    assert!(sleeper.sleeps.borrow().is_empty());
}

#[test]
fn rejects_wrong_org_pin_before_registration() {
    let keys = FixtureKeys::new();
    let context = sample_context(&keys, 1_000);
    let shared = SharedTime::new(100);
    let clock = shared.clock();
    let mut sleeper = shared.sleeper();
    let mut nonces = SequentialNonces::new(1);
    let mut transport = FixtureTransport::repeating(Err(TransportError::unavailable("unused")));
    let wrong_pin = pin_for(
        airhand_module::identity::OrgId::from_bytes([0xBB; 16]),
        keys.org.public_key(),
    );
    let mut channel = RemoteApprovalChannel::new(config());

    let error = channel
        .await_decision(
            &context,
            &wrong_pin,
            &Ed25519Crypto,
            &keys.host,
            &mut transport,
            &clock,
            &mut sleeper,
            &mut nonces,
            100,
        )
        .unwrap_err();
    assert_eq!(error, ApprovalError::OrgPinMismatch);
    assert!(transport.registrations.is_empty());
}

#[test]
fn certificate_and_revocation_failures_fail_closed() {
    let keys = FixtureKeys::new();
    let context = sample_context(&keys, 1_000);
    let shared = SharedTime::new(100);
    let mut nonces = SequentialNonces::new(1);
    let mut channel = RemoteApprovalChannel::new(config());

    // Certificate signed by a non-organization key.
    let bad_cert = build_certificate(keys.org_id, keys.admin.public_key(), 500, &keys.other);
    let revocation = signed_revocation(&keys, 99, 1);
    let mut transport =
        FixtureTransport::queued(vec![Ok(response_bytes(None, bad_cert, revocation.clone()))]);
    let mut sleeper = shared.sleeper();
    let error = run(
        &mut channel,
        &context,
        &keys,
        &mut transport,
        &shared,
        &mut sleeper,
        &mut nonces,
        100,
    )
    .unwrap_err();
    assert_eq!(
        error,
        ApprovalError::InvalidSignature {
            what: "admin certificate"
        }
    );

    // Expired certificate.
    let expired_cert = signed_certificate(&keys, 100);
    let mut transport = FixtureTransport::queued(vec![Ok(response_bytes(
        None,
        expired_cert.clone(),
        revocation.clone(),
    ))]);
    let error = run(
        &mut channel,
        &context,
        &keys,
        &mut transport,
        &shared,
        &mut sleeper,
        &mut nonces,
        100,
    )
    .unwrap_err();
    assert_eq!(
        error,
        ApprovalError::CertificateExpired {
            expires_at: 100,
            now: 100
        }
    );

    // Certificate for another organization.
    let other_org_cert = build_certificate(
        airhand_module::identity::OrgId::from_bytes([0xCC; 16]),
        keys.admin.public_key(),
        500,
        &keys.org,
    );
    let mut transport = FixtureTransport::queued(vec![Ok(response_bytes(
        None,
        other_org_cert,
        revocation.clone(),
    ))]);
    let error = run(
        &mut channel,
        &context,
        &keys,
        &mut transport,
        &shared,
        &mut sleeper,
        &mut nonces,
        100,
    )
    .unwrap_err();
    assert_eq!(error, ApprovalError::CertificateOrgMismatch);

    // Certificate key ID not derived from the admin public key.
    let wrong_key_id_cert = build_certificate_with_key_id(
        keys.org_id,
        KeyId::from_bytes([0x77; 16]),
        keys.admin.public_key(),
        500,
        &keys.org,
    );
    let mut transport = FixtureTransport::queued(vec![Ok(response_bytes(
        None,
        wrong_key_id_cert,
        revocation.clone(),
    ))]);
    let error = run(
        &mut channel,
        &context,
        &keys,
        &mut transport,
        &shared,
        &mut sleeper,
        &mut nonces,
        100,
    )
    .unwrap_err();
    assert_eq!(error, ApprovalError::CertificateKeyIdMismatch);

    // Stale revocation list.
    let good_cert = signed_certificate(&keys, 500);
    let stale_time = SharedTime::new(300_000);
    let stale_context = sample_context(&keys, 1_000_000);
    let stale_cert = signed_certificate(&keys, 500_000);
    let stale = signed_revocation(&keys, 300_000 - 72 * 60 * 60 - 1, 1);
    let mut stale_channel = RemoteApprovalChannel::new(config());
    let mut stale_transport =
        FixtureTransport::queued(vec![Ok(response_bytes(None, stale_cert, stale))]);
    let mut stale_sleeper = stale_time.sleeper();
    let error = run(
        &mut stale_channel,
        &stale_context,
        &keys,
        &mut stale_transport,
        &stale_time,
        &mut stale_sleeper,
        &mut nonces,
        300_000,
    )
    .unwrap_err();
    assert!(matches!(error, ApprovalError::RevocationStale { .. }));

    // Revoked approver key rejects an otherwise valid approval.
    let decision = signed_decision(&keys, &context, DecisionValue::Approve, &good_cert);
    let revoked = build_revocation(99, 1, vec![*good_cert.approver_key_id()], &keys.org);
    let mut transport =
        FixtureTransport::queued(vec![Ok(response_bytes(Some(decision), good_cert, revoked))]);
    let error = run(
        &mut channel,
        &context,
        &keys,
        &mut transport,
        &shared,
        &mut sleeper,
        &mut nonces,
        100,
    )
    .unwrap_err();
    assert_eq!(
        error,
        ApprovalError::ApproverRevoked {
            approver_key_id: *signed_certificate(&keys, 500).approver_key_id(),
        }
    );
}

#[test]
fn revocation_version_replay_and_same_version_conflict_are_rejected() {
    let keys = FixtureKeys::new();
    let context = sample_context(&keys, 1_000);
    let certificate = signed_certificate(&keys, 500);
    let shared = SharedTime::new(100);
    let mut nonces = SequentialNonces::new(1);

    let version_two = signed_revocation(&keys, 95, 2);
    let version_one = signed_revocation(&keys, 96, 1);
    let mut channel = RemoteApprovalChannel::new(config());
    let mut transport = FixtureTransport::queued(vec![
        Ok(response_bytes(None, certificate.clone(), version_two)),
        Ok(response_bytes(None, certificate.clone(), version_one)),
    ]);
    let mut sleeper = shared.sleeper();
    let error = run(
        &mut channel,
        &context,
        &keys,
        &mut transport,
        &shared,
        &mut sleeper,
        &mut nonces,
        100,
    )
    .unwrap_err();
    assert_eq!(
        error,
        ApprovalError::RevocationVersionReplay {
            version: 1,
            last_version: 2
        }
    );
    assert_eq!(channel.last_revocation_version(), Some(2));

    // Same version but different issuance time is a conflict.
    let first_same = signed_revocation(&keys, 95, 3);
    let second_same = signed_revocation(&keys, 96, 3);
    let mut channel = RemoteApprovalChannel::new(config());
    let mut transport = FixtureTransport::queued(vec![
        Ok(response_bytes(None, certificate.clone(), first_same)),
        Ok(response_bytes(None, certificate, second_same)),
    ]);
    let mut sleeper = shared.sleeper();
    let error = run(
        &mut channel,
        &context,
        &keys,
        &mut transport,
        &shared,
        &mut sleeper,
        &mut nonces,
        100,
    )
    .unwrap_err();
    assert_eq!(
        error,
        ApprovalError::RevocationVersionConflict { version: 3 }
    );
}

#[test]
fn approval_signature_binding_mismatch_is_rejected() {
    let keys = FixtureKeys::new();
    let context = sample_context(&keys, 1_000);
    let certificate = signed_certificate(&keys, 500);
    let revocation = signed_revocation(&keys, 99, 1);
    let shared = SharedTime::new(100);
    let mut nonces = SequentialNonces::new(1);
    let mut channel = RemoteApprovalChannel::new(config());
    let mut sleeper = shared.sleeper();

    // Signed over a different session nonce than the host request carries.
    let mut other_context = context.clone();
    other_context.session_nonce[0] ^= 0x01;
    let wrong_decision =
        signed_decision(&keys, &other_context, DecisionValue::Approve, &certificate);
    let mut transport = FixtureTransport::queued(vec![Ok(response_bytes(
        Some(wrong_decision),
        certificate.clone(),
        revocation.clone(),
    ))]);
    let error = run(
        &mut channel,
        &context,
        &keys,
        &mut transport,
        &shared,
        &mut sleeper,
        &mut nonces,
        100,
    )
    .unwrap_err();
    assert_eq!(
        error,
        ApprovalError::InvalidSignature {
            what: "approval decision"
        }
    );

    // Approver key ID does not match the administrator certificate.
    let wrong_key_decision = build_decision(
        &context,
        DecisionValue::Approve,
        KeyId::from_bytes([0x55; 16]),
        &keys.admin,
    );
    let mut transport = FixtureTransport::queued(vec![Ok(response_bytes(
        Some(wrong_key_decision),
        certificate,
        revocation,
    ))]);
    let error = run(
        &mut channel,
        &context,
        &keys,
        &mut transport,
        &shared,
        &mut sleeper,
        &mut nonces,
        100,
    )
    .unwrap_err();
    assert_eq!(
        error,
        ApprovalError::ApproverKeyMismatch {
            expected: *signed_certificate(&keys, 500).approver_key_id(),
            actual: KeyId::from_bytes([0x55; 16]),
        }
    );
}

#[test]
fn poll_auth_replay_guard_accepts_client_polls_and_rejects_replay() {
    let keys = FixtureKeys::new();
    let context = sample_context(&keys, 1_000);
    let expectation = PollAuthExpectation {
        org_id: context.org_id,
        request_id: context.request_id,
        host_key_hash: host_key_hash(&keys),
    };
    let payload = PollAuthPayload::sign(context.request_id, [0x44; 16], 1_000, &keys.host).unwrap();
    let bytes = payload.to_cbor().unwrap();
    let mut guard = PollReplayGuard::new();
    guard
        .authenticate(
            &Ed25519Crypto,
            &keys.host.public_key(),
            &expectation,
            &bytes,
            1_010,
        )
        .unwrap();
    let error = guard
        .authenticate(
            &Ed25519Crypto,
            &keys.host.public_key(),
            &expectation,
            &bytes,
            1_011,
        )
        .unwrap_err();
    assert_eq!(error, ApprovalError::PollNonceReused);
    // At the 60-second boundary the nonce leaves the store.
    let mut next =
        PollAuthPayload::sign(context.request_id, [0x45; 16], 1_060, &keys.host).unwrap();
    next = PollAuthPayload::from_cbor(&next.to_cbor().unwrap()).unwrap();
    guard
        .authenticate(
            &Ed25519Crypto,
            &keys.host.public_key(),
            &expectation,
            &next.to_cbor().unwrap(),
            1_060,
        )
        .unwrap();
    // The original nonce is accepted again after its window passed.
    let mut after =
        PollAuthPayload::sign(context.request_id, [0x44; 16], 1_071, &keys.host).unwrap();
    after = PollAuthPayload::from_cbor(&after.to_cbor().unwrap()).unwrap();
    guard
        .authenticate(
            &Ed25519Crypto,
            &keys.host.public_key(),
            &expectation,
            &after.to_cbor().unwrap(),
            1_071,
        )
        .unwrap();
}

#[test]
fn nonzero_request_id_and_parameter_validation_are_enforced_before_signing() {
    let keys = FixtureKeys::new();
    let clock = SharedTime::new(100);
    let mut channel = RemoteApprovalChannel::new(config());
    let mut transport = FixtureTransport::repeating(Err(TransportError::unavailable("unused")));
    let mut sleeper = clock.sleeper();
    let mut nonces = SequentialNonces::new(1);
    let bad = airhand_approval::ApprovalContext::new(
        &Ed25519Crypto,
        RequestId::from_bytes([0u8; 16]),
        keys.org_id,
        &keys.host.public_key(),
        [0x22; 16],
        1,
        vec![0xA0],
        1_000,
        "terminal",
        [0x33; 32],
    )
    .unwrap_err();
    assert_eq!(bad, ApprovalError::ZeroRequestId);

    let mut context = sample_context(&keys, 1_000);
    // Non-canonical integer encoding triggers validation before registration.
    context.params = vec![0x18, 0x05];
    let clock_handle = clock.clock();
    let error = channel
        .await_decision(
            &context,
            &keys.pin(),
            &Ed25519Crypto,
            &keys.host,
            &mut transport,
            &clock_handle,
            &mut sleeper,
            &mut nonces,
            100,
        )
        .unwrap_err();
    assert!(matches!(error, ApprovalError::Params(_)));
    assert!(transport.registrations.is_empty());
}

#[test]
fn invalid_config_and_expired_deadline_short_circuit_transport() {
    let keys = FixtureKeys::new();
    let context = sample_context(&keys, 1_000);
    let shared = SharedTime::new(100);
    let mut sleeper = shared.sleeper();
    let mut nonces = SequentialNonces::new(1);
    let mut transport = FixtureTransport::repeating(Err(TransportError::unavailable("unused")));

    for bad_config in [
        config().with_poll_interval_secs(0),
        config().with_timeout_secs(0),
    ] {
        let mut channel = RemoteApprovalChannel::new(bad_config);
        let error = run(
            &mut channel,
            &context,
            &keys,
            &mut transport,
            &shared,
            &mut sleeper,
            &mut nonces,
            100,
        )
        .unwrap_err();
        assert!(matches!(error, ApprovalError::InvalidConfig(_)));
    }
    assert!(transport.registrations.is_empty());
    assert!(transport.polls.is_empty());

    // A clock at or past the effective deadline returns TimedOut without
    // registering or polling.
    shared.set(1_000);
    let mut channel = RemoteApprovalChannel::new(config());
    let outcome = run(
        &mut channel,
        &context,
        &keys,
        &mut transport,
        &shared,
        &mut sleeper,
        &mut nonces,
        1_000,
    )
    .unwrap();
    assert_eq!(
        outcome,
        RemoteApprovalOutcome::TimedOut {
            request_id: context.request_id,
            deadline: 1_000,
            cause: TimeoutCause::RequestExpired,
        }
    );
    assert!(transport.registrations.is_empty());
    assert!(transport.polls.is_empty());
    assert!(sleeper.sleeps.borrow().is_empty());
}

#[test]
fn equal_grant_expiry_and_timeout_deadlines_report_expiry_cause() {
    let keys = FixtureKeys::new();
    // Grant expiry 160 equals timeout_origin 100 + default 60-second timeout.
    let context = sample_context(&keys, 160);
    let certificate = signed_certificate(&keys, 500);
    let revocation = signed_revocation(&keys, 99, 1);
    let null_response = response_bytes(None, certificate, revocation);
    let mut transport = FixtureTransport::repeating(Ok(null_response));
    let shared = SharedTime::new(100);
    let mut sleeper = shared.sleeper();
    let mut nonces = SequentialNonces::new(1);
    let mut channel = RemoteApprovalChannel::new(config());

    let outcome = run(
        &mut channel,
        &context,
        &keys,
        &mut transport,
        &shared,
        &mut sleeper,
        &mut nonces,
        100,
    )
    .unwrap();

    assert_eq!(
        outcome,
        RemoteApprovalOutcome::TimedOut {
            request_id: context.request_id,
            deadline: 160,
            cause: TimeoutCause::RequestExpired,
        }
    );
    assert_eq!(transport.polls.len(), 30);
    assert_eq!(*sleeper.sleeps.borrow(), vec![2; 30]);
    assert_eq!(shared.get(), 160);
}

#[test]
fn protocol_errors_and_unavailable_registration_fail_closed() {
    let keys = FixtureKeys::new();
    let context = sample_context(&keys, 1_000);
    let shared = SharedTime::new(100);
    let mut sleeper = shared.sleeper();
    let mut nonces = SequentialNonces::new(1);

    // A poll transport protocol error fails closed immediately without sleeping.
    let mut channel = RemoteApprovalChannel::new(config());
    let mut protocol =
        FixtureTransport::queued(vec![Err(TransportError::protocol("bad server response"))]);
    let error = run(
        &mut channel,
        &context,
        &keys,
        &mut protocol,
        &shared,
        &mut sleeper,
        &mut nonces,
        100,
    )
    .unwrap_err();
    assert_eq!(
        error,
        ApprovalError::Transport(TransportError::Protocol("bad server response".to_owned()))
    );
    assert_eq!(protocol.polls.len(), 1);
    assert!(sleeper.sleeps.borrow().is_empty());

    // Registration transport failures, including Unavailable, fail closed
    // immediately; only poll Unavailable is retried on the polling cadence.
    let mut register_down = FixtureTransport::repeating(Err(TransportError::unavailable("unused")))
        .with_register_error(TransportError::unavailable("connection refused"));
    let error = run(
        &mut channel,
        &context,
        &keys,
        &mut register_down,
        &shared,
        &mut sleeper,
        &mut nonces,
        100,
    )
    .unwrap_err();
    assert_eq!(
        error,
        ApprovalError::Transport(TransportError::Unavailable("connection refused".to_owned()))
    );
    assert_eq!(register_down.registrations.len(), 1);
    assert!(register_down.polls.is_empty());
    assert!(sleeper.sleeps.borrow().is_empty());
}

#[test]
fn revocation_version_survives_channel_restart() {
    let keys = FixtureKeys::new();
    let context = sample_context(&keys, 1_000);
    let certificate = signed_certificate(&keys, 500);
    let version_two = signed_revocation(&keys, 99, 2);
    let decision = signed_decision(&keys, &context, DecisionValue::Approve, &certificate);
    let approved = response_bytes(Some(decision), certificate.clone(), version_two);
    let mut transport = FixtureTransport::queued(vec![Ok(approved)]);
    let shared = SharedTime::new(100);
    let mut sleeper = shared.sleeper();
    let mut nonces = SequentialNonces::new(1);
    let mut channel = RemoteApprovalChannel::new(config());
    run(
        &mut channel,
        &context,
        &keys,
        &mut transport,
        &shared,
        &mut sleeper,
        &mut nonces,
        100,
    )
    .unwrap();
    let state = channel.export_state().unwrap();
    drop(channel);

    // Restart: the restored channel remembers version 2 and rejects replay
    // of an older signed list received within the stale window.
    let mut restored =
        RemoteApprovalChannel::restore_state(config(), &keys.pin(), &Ed25519Crypto, &state)
            .unwrap();
    assert_eq!(restored.last_revocation_version(), Some(2));
    let version_one = signed_revocation(&keys, 98, 1);
    let waiting = response_bytes(None, certificate, version_one);
    let mut transport = FixtureTransport::queued(vec![Ok(waiting)]);
    let shared = SharedTime::new(100);
    let mut sleeper = shared.sleeper();
    let mut nonces = SequentialNonces::new(1);
    let error = run(
        &mut restored,
        &context,
        &keys,
        &mut transport,
        &shared,
        &mut sleeper,
        &mut nonces,
        100,
    )
    .unwrap_err();
    assert_eq!(
        error,
        ApprovalError::RevocationVersionReplay {
            version: 1,
            last_version: 2
        }
    );
}
