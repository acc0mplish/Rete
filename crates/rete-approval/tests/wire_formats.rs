//! Wire format, domain separation, certificate, revocation, parameter and
//! canonical-encoding tests for the remote approval channel.

mod common;

use common::{
    FixtureKeys, FixtureTransport, SequentialNonces, SharedTime, build_certificate,
    build_certificate_with_key_id, build_revocation, pin_for, resign_with_domain, response_bytes,
    sample_context, signed_certificate, signed_decision, signed_revocation, terminal_params,
};
use rete_approval::{
    ADMIN_CERT_SIGNATURE_DOMAIN, APPROVAL_POLL_SIGNATURE_DOMAIN,
    APPROVAL_REGISTER_SIGNATURE_DOMAIN, APPROVAL_SIGNATURE_DOMAIN, AdminCertificate,
    AdminRevocationList, ApprovalContext, ApprovalDecisionSignature, ApprovalError, DecisionValue,
    Ed25519Crypto, LEGACY_ADMIN_CERT_SIGNATURE_DOMAIN, LEGACY_APPROVAL_POLL_SIGNATURE_DOMAIN,
    LEGACY_APPROVAL_REGISTER_SIGNATURE_DOMAIN, LEGACY_APPROVAL_SIGNATURE_DOMAIN,
    LEGACY_REVOCATION_SIGNATURE_DOMAIN, ParamsError, PollAuthPayload, PollingResponse,
    REVOCATION_MAX_STALE_SECS, REVOCATION_SIGNATURE_DOMAIN, RegistrationPayload,
    RemoteApprovalChannel, RemoteApprovalConfig, RevocationTracker, compute_params_hash,
    validate_params, validate_params_hash, validate_terminal_params,
};
use rete_audit::cbor::{Encoder, Value, encode_canonical};
use rete_module::identity::{
    DEVICE_REVOCATION_SIGNATURE_DOMAIN, IdentityCrypto, KeyId, OrgId,
    REMOTE_APPROVAL_REVOCATION_DOMAIN, Signature,
};

fn assert_domain_prefix(input: &[u8], domain: &str) {
    assert!(input.starts_with(domain.as_bytes()));
    assert_eq!(input[domain.len()], 0x00);
    let length = u32::from_be_bytes([
        input[domain.len() + 1],
        input[domain.len() + 2],
        input[domain.len() + 3],
        input[domain.len() + 4],
    ]) as usize;
    assert_eq!(input.len(), domain.len() + 1 + 4 + length);
}

#[test]
fn frozen_domains_are_distinct_and_match_prd_strings() {
    assert_eq!(APPROVAL_SIGNATURE_DOMAIN, "rete-approval-v1");
    assert_eq!(APPROVAL_POLL_SIGNATURE_DOMAIN, "rete-approval-poll-v1");
    assert_eq!(
        APPROVAL_REGISTER_SIGNATURE_DOMAIN,
        "rete-approval-register-v1"
    );
    assert_eq!(ADMIN_CERT_SIGNATURE_DOMAIN, "rete-admin-cert-v1");
    assert_eq!(REVOCATION_SIGNATURE_DOMAIN, "rete-revocation-v1");
    assert_eq!(LEGACY_APPROVAL_SIGNATURE_DOMAIN, "airhand-approval-v1");
    assert_eq!(
        LEGACY_APPROVAL_POLL_SIGNATURE_DOMAIN,
        "airhand-approval-poll-v1"
    );
    assert_eq!(
        LEGACY_APPROVAL_REGISTER_SIGNATURE_DOMAIN,
        "airhand-approval-register-v1"
    );
    assert_eq!(LEGACY_ADMIN_CERT_SIGNATURE_DOMAIN, "airhand-admin-cert-v1");
    assert_eq!(LEGACY_REVOCATION_SIGNATURE_DOMAIN, "airhand-revocation-v1");
    assert_eq!(
        REVOCATION_SIGNATURE_DOMAIN,
        REMOTE_APPROVAL_REVOCATION_DOMAIN
    );
    assert_ne!(
        REVOCATION_SIGNATURE_DOMAIN,
        DEVICE_REVOCATION_SIGNATURE_DOMAIN
    );
    let domains = [
        APPROVAL_SIGNATURE_DOMAIN,
        APPROVAL_POLL_SIGNATURE_DOMAIN,
        APPROVAL_REGISTER_SIGNATURE_DOMAIN,
        ADMIN_CERT_SIGNATURE_DOMAIN,
        REVOCATION_SIGNATURE_DOMAIN,
    ];
    for (index, left) in domains.iter().enumerate() {
        for right in &domains[index + 1..] {
            assert_ne!(left, right);
        }
    }
}

#[test]
fn signed_objects_roundtrip_and_use_their_domains() {
    let keys = FixtureKeys::new();
    let context = sample_context(&keys, 1_000);
    let certificate = signed_certificate(&keys, 500);
    let revocation = signed_revocation(&keys, 99, 7);
    let decision = signed_decision(&keys, &context, DecisionValue::Approve, &certificate);
    let response = PollingResponse::new(
        Some(decision.clone()),
        certificate.clone(),
        revocation.clone(),
    );

    assert_domain_prefix(
        &certificate.signing_input().unwrap(),
        ADMIN_CERT_SIGNATURE_DOMAIN,
    );
    assert_domain_prefix(
        &revocation.signing_input().unwrap(),
        REVOCATION_SIGNATURE_DOMAIN,
    );
    assert_domain_prefix(
        &decision.signing_input(&context).unwrap(),
        APPROVAL_SIGNATURE_DOMAIN,
    );
    let registration = RegistrationPayload::sign(&context, &keys.host, &Ed25519Crypto).unwrap();
    assert_domain_prefix(
        &registration.signing_input().unwrap(),
        APPROVAL_REGISTER_SIGNATURE_DOMAIN,
    );
    let poll = PollAuthPayload::sign(context.request_id, [0x44; 16], 100, &keys.host).unwrap();
    assert_domain_prefix(
        &poll.signing_input().unwrap(),
        APPROVAL_POLL_SIGNATURE_DOMAIN,
    );

    assert_eq!(
        AdminCertificate::from_cbor(&certificate.to_cbor().unwrap()).unwrap(),
        certificate
    );
    assert_eq!(
        AdminRevocationList::from_cbor(&revocation.to_cbor().unwrap()).unwrap(),
        revocation
    );
    assert_eq!(
        ApprovalDecisionSignature::from_cbor(&decision.to_cbor().unwrap()).unwrap(),
        decision
    );
    assert_eq!(
        RegistrationPayload::from_cbor(&registration.to_cbor().unwrap()).unwrap(),
        registration
    );
    assert_eq!(
        PollAuthPayload::from_cbor(&poll.to_cbor().unwrap()).unwrap(),
        poll
    );
    assert_eq!(
        PollingResponse::from_cbor(&response.to_cbor().unwrap()).unwrap(),
        response
    );

    let decoded = rete_audit::cbor::decode_canonical(&response.to_cbor().unwrap()).unwrap();
    let Value::Array(items) = decoded else {
        panic!("polling response must be an array");
    };
    assert_eq!(items.len(), 3);
    assert!(matches!(&items[0], Value::Array(fields) if fields.len() == 3));
    assert!(matches!(&items[1], Value::Array(fields) if fields.len() == 5));
    assert!(matches!(&items[2], Value::Array(fields) if fields.len() == 4));

    let null_decision = response_bytes(None, certificate, revocation);
    let decoded = PollingResponse::from_cbor(&null_decision).unwrap();
    assert!(decoded.decision().is_none());
}

#[test]
fn cross_domain_signatures_are_rejected() {
    let keys = FixtureKeys::new();
    let context = sample_context(&keys, 1_000);
    let pin = keys.pin();

    // Certificate signed under the approval decision domain instead of the
    // admin certificate domain.
    let admin_public_key = keys.admin.public_key();
    let key_id = rete_module::identity::derive_key_id(&Ed25519Crypto, &admin_public_key);
    let unsigned_cert = AdminCertificate::new(
        keys.org_id,
        key_id,
        admin_public_key,
        500,
        Signature::from_bytes([0u8; 64]),
    );
    let cert_sig = resign_with_domain(
        &unsigned_cert.signing_input().unwrap(),
        APPROVAL_SIGNATURE_DOMAIN,
        &keys.org,
    );
    let cross_cert = AdminCertificate::new(keys.org_id, key_id, admin_public_key, 500, cert_sig);
    assert_eq!(
        cross_cert.verify(&Ed25519Crypto, &pin, 100, keys.org_id),
        Err(ApprovalError::InvalidSignature {
            what: "admin certificate"
        })
    );

    // Revocation list signed under the M0-09 device revocation domain.
    let unsigned_revocation =
        AdminRevocationList::new(99, 1, Vec::new(), Signature::from_bytes([0u8; 64]));
    let revocation_sig = resign_with_domain(
        &unsigned_revocation.signing_input().unwrap(),
        DEVICE_REVOCATION_SIGNATURE_DOMAIN,
        &keys.org,
    );
    let cross_revocation = AdminRevocationList::new(99, 1, Vec::new(), revocation_sig);
    let mut tracker = RevocationTracker::new();
    assert_eq!(
        tracker.accept(cross_revocation, &Ed25519Crypto, &pin, 100),
        Err(ApprovalError::InvalidSignature {
            what: "revocation list"
        })
    );

    // Decision signed under the polling domain.
    let cert = signed_certificate(&keys, 500);
    let unsigned_decision = ApprovalDecisionSignature::new(
        DecisionValue::Approve,
        *cert.approver_key_id(),
        Signature::from_bytes([0u8; 64]),
    );
    let decision_sig = resign_with_domain(
        &unsigned_decision.signing_input(&context).unwrap(),
        APPROVAL_POLL_SIGNATURE_DOMAIN,
        &keys.admin,
    );
    let cross_decision = ApprovalDecisionSignature::new(
        DecisionValue::Approve,
        *cert.approver_key_id(),
        decision_sig,
    );
    let verified_cert = cert.verify(&Ed25519Crypto, &pin, 100, keys.org_id).unwrap();
    assert_eq!(
        cross_decision.verify(&context, &verified_cert, &Ed25519Crypto),
        Err(ApprovalError::InvalidSignature {
            what: "approval decision"
        })
    );

    // Poll authentication signed under the registration domain.
    let unsigned_poll =
        PollAuthPayload::sign(context.request_id, [0x44; 16], 100, &keys.host).unwrap();
    let poll_sig = resign_with_domain(
        &unsigned_poll.signing_input().unwrap(),
        APPROVAL_REGISTER_SIGNATURE_DOMAIN,
        &keys.host,
    );
    // Rebuild a payload carrying the wrong-domain signature via its CBOR.
    let poll_value = Value::Array(vec![
        Value::Bytes(context.request_id.as_bytes().to_vec()),
        Value::Bytes(vec![0x44; 16]),
        Value::Unsigned(100),
        Value::Bytes(poll_sig.as_bytes().to_vec()),
    ]);
    let poll_bytes = encode_canonical(&poll_value).unwrap();
    let poll_payload = PollAuthPayload::from_cbor(&poll_bytes).unwrap();
    assert_eq!(
        poll_payload.verify(&Ed25519Crypto, &keys.host.public_key()),
        Err(ApprovalError::InvalidSignature {
            what: "poll authentication"
        })
    );
}

#[test]
fn legacy_domains_are_accepted_for_one_major() {
    let keys = FixtureKeys::new();
    let context = sample_context(&keys, 1_000);
    let pin = keys.pin();

    // Admin certificate signed under the legacy domain.
    let admin_public_key = keys.admin.public_key();
    let key_id = rete_module::identity::derive_key_id(&Ed25519Crypto, &admin_public_key);
    let unsigned_cert = AdminCertificate::new(
        keys.org_id,
        key_id,
        admin_public_key,
        500,
        Signature::from_bytes([0u8; 64]),
    );
    let legacy_cert_input = unsigned_cert
        .signing_input_with_domain(LEGACY_ADMIN_CERT_SIGNATURE_DOMAIN)
        .unwrap();
    let legacy_cert_sig = keys.org.sign_message(&legacy_cert_input);
    let legacy_cert =
        AdminCertificate::new(keys.org_id, key_id, admin_public_key, 500, legacy_cert_sig);
    let verified_cert = legacy_cert
        .verify(&Ed25519Crypto, &pin, 100, keys.org_id)
        .unwrap();

    // Revocation list signed under the legacy domain.
    let unsigned_revocation =
        AdminRevocationList::new(99, 7, Vec::new(), Signature::from_bytes([0u8; 64]));
    let legacy_revocation_input = unsigned_revocation
        .signing_input_with_domain(LEGACY_REVOCATION_SIGNATURE_DOMAIN)
        .unwrap();
    let legacy_revocation_sig = keys.org.sign_message(&legacy_revocation_input);
    let legacy_revocation = AdminRevocationList::new(99, 7, Vec::new(), legacy_revocation_sig);
    let mut tracker = RevocationTracker::new();
    tracker
        .accept(legacy_revocation.clone(), &Ed25519Crypto, &pin, 100)
        .unwrap();
    let restored = RevocationTracker::restore_state(
        &Ed25519Crypto,
        &pin,
        &legacy_revocation.to_cbor().unwrap(),
    )
    .unwrap();
    assert_eq!(restored.last_version(), Some(7));

    // Approval decision signed under the legacy domain.
    let unsigned_decision = ApprovalDecisionSignature::new(
        DecisionValue::Approve,
        *verified_cert.approver_key_id(),
        Signature::from_bytes([0u8; 64]),
    );
    let legacy_decision_input = unsigned_decision
        .signing_input_with_domain(LEGACY_APPROVAL_SIGNATURE_DOMAIN, &context)
        .unwrap();
    let legacy_decision_sig = keys.admin.sign_message(&legacy_decision_input);
    let legacy_decision = ApprovalDecisionSignature::new(
        DecisionValue::Approve,
        *verified_cert.approver_key_id(),
        legacy_decision_sig,
    );
    legacy_decision
        .verify(&context, &verified_cert, &Ed25519Crypto)
        .unwrap();

    // Registration payload signed under the legacy domain.
    let registration = RegistrationPayload::sign(&context, &keys.host, &Ed25519Crypto).unwrap();
    let legacy_registration_input = registration
        .signing_input_with_domain(LEGACY_APPROVAL_REGISTER_SIGNATURE_DOMAIN)
        .unwrap();
    let legacy_registration_sig = keys.host.sign_message(&legacy_registration_input);
    let mut reg_value = rete_audit::cbor::decode_canonical(&registration.to_cbor().unwrap())
        .unwrap()
        .as_array()
        .unwrap()
        .to_vec();
    reg_value[8] = Value::Bytes(legacy_registration_sig.as_bytes().to_vec());
    let legacy_registration =
        RegistrationPayload::from_cbor(&encode_canonical(&Value::Array(reg_value)).unwrap())
            .unwrap();
    legacy_registration
        .verify_for_server(&Ed25519Crypto, &keys.host.public_key(), keys.org_id, 100)
        .unwrap();

    // Poll authentication payload signed under the legacy domain.
    let poll = PollAuthPayload::sign(context.request_id, [0x44; 16], 100, &keys.host).unwrap();
    let legacy_poll_input = poll
        .signing_input_with_domain(LEGACY_APPROVAL_POLL_SIGNATURE_DOMAIN)
        .unwrap();
    let legacy_poll_sig = keys.host.sign_message(&legacy_poll_input);
    let mut poll_value = rete_audit::cbor::decode_canonical(&poll.to_cbor().unwrap())
        .unwrap()
        .as_array()
        .unwrap()
        .to_vec();
    poll_value[3] = Value::Bytes(legacy_poll_sig.as_bytes().to_vec());
    let legacy_poll =
        PollAuthPayload::from_cbor(&encode_canonical(&Value::Array(poll_value)).unwrap()).unwrap();
    legacy_poll
        .verify(&Ed25519Crypto, &keys.host.public_key())
        .unwrap();
}

#[test]
fn non_canonical_and_malformed_wire_bytes_are_rejected() {
    let keys = FixtureKeys::new();
    let certificate = signed_certificate(&keys, 500);
    let mut cert_bytes = certificate.to_cbor().unwrap();
    assert_eq!(cert_bytes[0], 0x85);
    // Re-encode the outer five-element array header as a non-minimal length.
    cert_bytes.splice(0..1, [0x98, 0x05]);
    assert!(matches!(
        AdminCertificate::from_cbor(&cert_bytes),
        Err(ApprovalError::Cbor(_))
    ));

    let mut trailing = certificate.to_cbor().unwrap();
    trailing.push(0x00);
    assert!(matches!(
        AdminCertificate::from_cbor(&trailing),
        Err(ApprovalError::Cbor(_))
    ));

    let wrong_arity = AdminCertificate::from_cbor(&[0x84, 0x00, 0x00, 0x00, 0x00]);
    assert!(matches!(wrong_arity, Err(ApprovalError::Shape(_))));

    // Unsorted and duplicate revocation entries are rejected.
    let unsorted = Value::Array(vec![
        Value::Unsigned(100),
        Value::Unsigned(1),
        Value::Array(vec![Value::Bytes(vec![2; 16]), Value::Bytes(vec![1; 16])]),
        Value::Bytes(vec![0; 64]),
    ]);
    assert_eq!(
        AdminRevocationList::from_cbor(&encode_canonical(&unsorted).unwrap()),
        Err(ApprovalError::RevocationListNotCanonical)
    );
    let duplicate = Value::Array(vec![
        Value::Unsigned(100),
        Value::Unsigned(1),
        Value::Array(vec![Value::Bytes(vec![1; 16]), Value::Bytes(vec![1; 16])]),
        Value::Bytes(vec![0; 64]),
    ]);
    assert_eq!(
        AdminRevocationList::from_cbor(&encode_canonical(&duplicate).unwrap()),
        Err(ApprovalError::RevocationListNotCanonical)
    );

    for invalid_decision in [0u64, 3, 255, 256] {
        let decision_value = Value::Array(vec![
            Value::Unsigned(invalid_decision),
            Value::Bytes(vec![0; 16]),
            Value::Bytes(vec![0; 64]),
        ]);
        assert!(matches!(
            ApprovalDecisionSignature::from_cbor(&encode_canonical(&decision_value).unwrap()),
            Err(ApprovalError::InvalidDecisionValue(_))
        ));
    }

    // A polling response with wrong element types or arity is rejected.
    let null_cert = encode_canonical(&Value::Array(vec![
        Value::Null,
        Value::Null,
        Value::Array(vec![]),
    ]))
    .unwrap();
    assert!(matches!(
        PollingResponse::from_cbor(&null_cert),
        Err(ApprovalError::Shape(_))
    ));
    let short = encode_canonical(&Value::Array(vec![Value::Null, Value::Null])).unwrap();
    assert!(matches!(
        PollingResponse::from_cbor(&short),
        Err(ApprovalError::Shape(_))
    ));
}

#[test]
fn admin_certificate_rules_and_signature_tampering() {
    let keys = FixtureKeys::new();
    let pin = keys.pin();
    let certificate = signed_certificate(&keys, 500);
    let verified = certificate
        .verify(&Ed25519Crypto, &pin, 100, keys.org_id)
        .unwrap();
    assert_eq!(verified.org_id(), &keys.org_id);
    assert_eq!(verified.expires_at(), 500);
    assert_eq!(verified.approver_key_id(), certificate.approver_key_id());
    assert_eq!(verified.admin_public_key(), &keys.admin.public_key());
    assert_eq!(
        verified.approver_key_id(),
        &rete_module::identity::derive_key_id(&Ed25519Crypto, &keys.admin.public_key())
    );

    // Exactly at expiry the certificate is rejected; one second before is fine.
    assert_eq!(
        certificate.verify(&Ed25519Crypto, &pin, 500, keys.org_id),
        Err(ApprovalError::CertificateExpired {
            expires_at: 500,
            now: 500
        })
    );
    certificate
        .verify(&Ed25519Crypto, &pin, 499, keys.org_id)
        .unwrap();

    // Tampered signature byte.
    let mut signature = *certificate.signature().as_bytes();
    signature[0] ^= 0x01;
    let tampered = AdminCertificate::new(
        keys.org_id,
        *certificate.approver_key_id(),
        keys.admin.public_key(),
        500,
        Signature::from_bytes(signature),
    );
    assert_eq!(
        tampered.verify(&Ed25519Crypto, &pin, 100, keys.org_id),
        Err(ApprovalError::InvalidSignature {
            what: "admin certificate"
        })
    );

    // Wrong organization key pin.
    let wrong_pin = pin_for(keys.org_id, keys.other.public_key());
    assert_eq!(
        certificate.verify(&Ed25519Crypto, &wrong_pin, 100, keys.org_id),
        Err(ApprovalError::InvalidSignature {
            what: "admin certificate"
        })
    );

    // Wrong expected organization in the verification context.
    assert_eq!(
        certificate.verify(&Ed25519Crypto, &pin, 100, OrgId::from_bytes([0xCC; 16])),
        Err(ApprovalError::CertificateOrgMismatch)
    );

    // Certificate built for another organization.
    let other_org = build_certificate(
        OrgId::from_bytes([0xCC; 16]),
        keys.admin.public_key(),
        500,
        &keys.org,
    );
    assert_eq!(
        other_org.verify(&Ed25519Crypto, &pin, 100, keys.org_id),
        Err(ApprovalError::CertificateOrgMismatch)
    );

    // Key ID not matching the administrator public key.
    let mismatch = build_certificate_with_key_id(
        keys.org_id,
        KeyId::from_bytes([9; 16]),
        keys.admin.public_key(),
        500,
        &keys.org,
    );
    assert_eq!(
        mismatch.verify(&Ed25519Crypto, &pin, 100, keys.org_id),
        Err(ApprovalError::CertificateKeyIdMismatch)
    );
}

#[test]
fn revocation_list_freshness_version_and_signature_rules() {
    let keys = FixtureKeys::new();
    let pin = keys.pin();
    let now = 300_000;
    let approver_id = *signed_certificate(&keys, 900_000).approver_key_id();

    let list = build_revocation(
        now - 10,
        2,
        vec![approver_id, KeyId::from_bytes([1; 16]), approver_id],
        &keys.org,
    );
    assert_eq!(list.entries().len(), 2);
    assert!(list.entries()[0] < list.entries()[1]);
    let mut tracker = RevocationTracker::new();
    let verified = tracker
        .accept(list.clone(), &Ed25519Crypto, &pin, now)
        .unwrap();
    assert_eq!(verified.version(), 2);
    assert_eq!(verified.age_secs(), 10);
    assert!(verified.is_revoked(&approver_id));
    assert!(!verified.is_revoked(&KeyId::from_bytes([9; 16])));
    assert_eq!(tracker.last_version(), Some(2));

    // Identical same-version list is idempotent across polls.
    tracker
        .accept(list.clone(), &Ed25519Crypto, &pin, now + 1)
        .unwrap();

    // Lower version is a replay.
    let lower = signed_revocation(&keys, now - 5, 1);
    assert_eq!(
        tracker.accept(lower, &Ed25519Crypto, &pin, now),
        Err(ApprovalError::RevocationVersionReplay {
            version: 1,
            last_version: 2
        })
    );

    // Same version with different contents conflicts.
    let conflicting = signed_revocation(&keys, now - 9, 2);
    assert_eq!(
        tracker.accept(conflicting, &Ed25519Crypto, &pin, now),
        Err(ApprovalError::RevocationVersionConflict { version: 2 })
    );

    // Higher version supersedes.
    let higher = signed_revocation(&keys, now - 1, 3);
    tracker.accept(higher, &Ed25519Crypto, &pin, now).unwrap();
    assert_eq!(tracker.last_version(), Some(3));

    // Future issuance is rejected.
    let future = signed_revocation(&keys, now + 1, 4);
    assert_eq!(
        tracker.accept(future, &Ed25519Crypto, &pin, now),
        Err(ApprovalError::RevocationFutureIssued {
            issued_at: now + 1,
            now
        })
    );

    // Staleness boundary: exactly 72 hours is fresh, one second more is stale.
    let edge = signed_revocation(&keys, now - REVOCATION_MAX_STALE_SECS, 5);
    tracker.accept(edge, &Ed25519Crypto, &pin, now).unwrap();
    let stale = signed_revocation(&keys, now - REVOCATION_MAX_STALE_SECS - 1, 6);
    assert_eq!(
        tracker.accept(stale.clone(), &Ed25519Crypto, &pin, now),
        Err(ApprovalError::RevocationStale {
            issued_at: now - REVOCATION_MAX_STALE_SECS - 1,
            now,
            age_secs: REVOCATION_MAX_STALE_SECS + 1,
            max_age_secs: REVOCATION_MAX_STALE_SECS,
        })
    );
    // A stale list does not consume its version.
    assert_eq!(tracker.last_version(), Some(5));

    // Tampered signature.
    let mut signature = *stale.signature().as_bytes();
    signature[63] ^= 0x01;
    let tampered = AdminRevocationList::new(
        stale.issued_at(),
        stale.version() + 10,
        stale.entries().to_vec(),
        Signature::from_bytes(signature),
    );
    assert_eq!(
        tracker.accept(tampered, &Ed25519Crypto, &pin, now),
        Err(ApprovalError::InvalidSignature {
            what: "revocation list"
        })
    );
}

#[test]
fn registration_payload_server_verification_cases() {
    let keys = FixtureKeys::new();
    let context = sample_context(&keys, 1_000);
    let payload = RegistrationPayload::sign(&context, &keys.host, &Ed25519Crypto).unwrap();
    payload
        .verify_for_server(&Ed25519Crypto, &keys.host.public_key(), keys.org_id, 100)
        .unwrap();

    // Expected organization mismatch is rejected before signature checks.
    assert_eq!(
        payload.verify_for_server(
            &Ed25519Crypto,
            &keys.host.public_key(),
            OrgId::from_bytes([0xCC; 16]),
            100,
        ),
        Err(ApprovalError::RegistrationOrgMismatch)
    );

    // Wrong host registration public key.
    assert!(matches!(
        payload.verify_for_server(&Ed25519Crypto, &keys.other.public_key(), keys.org_id, 100,),
        Err(ApprovalError::Field {
            field: "registration host key hash",
            ..
        })
    ));

    // Expired registration payload.
    assert_eq!(
        payload.verify_for_server(&Ed25519Crypto, &keys.host.public_key(), keys.org_id, 1_000,),
        Err(ApprovalError::RequestExpired {
            expires_at: 1_000,
            now: 1_000
        })
    );

    // Tampered signature byte.
    let mut bytes = payload.to_cbor().unwrap();
    let last = bytes.len() - 1;
    bytes[last] ^= 0x01;
    let tampered = RegistrationPayload::from_cbor(&bytes).unwrap();
    assert_eq!(
        tampered.verify_for_server(&Ed25519Crypto, &keys.host.public_key(), keys.org_id, 100,),
        Err(ApprovalError::InvalidSignature {
            what: "registration payload"
        })
    );

    // Params bytes changed without updating params_hash.
    let value = rete_audit::cbor::decode_canonical(&payload.to_cbor().unwrap()).unwrap();
    let Value::Array(mut items) = value else {
        panic!("registration payload must be an array");
    };
    items[5] = Value::Bytes(terminal_params(81, 24, 1));
    let mutated = encode_canonical(&Value::Array(items)).unwrap();
    let mutated = RegistrationPayload::from_cbor(&mutated).unwrap();
    assert_eq!(
        mutated.verify_for_server(&Ed25519Crypto, &keys.host.public_key(), keys.org_id, 100,),
        Err(ApprovalError::Params(ParamsError::HashMismatch))
    );

    // Canonical params and hash are validated before signing.
    let mut bad = context.clone();
    bad.params = vec![0x18, 0x05];
    assert!(matches!(
        RegistrationPayload::sign(&bad, &keys.host, &Ed25519Crypto),
        Err(ApprovalError::Params(_))
    ));
    let mut mismatch = context.clone();
    mismatch.params_hash[0] ^= 0xFF;
    assert_eq!(
        RegistrationPayload::sign(&mismatch, &keys.host, &Ed25519Crypto),
        Err(ApprovalError::Params(ParamsError::HashMismatch))
    );
}

#[test]
fn approval_decision_binds_every_signed_field() {
    let keys = FixtureKeys::new();
    let context = sample_context(&keys, 1_000);
    let certificate = signed_certificate(&keys, 500);
    let pin = keys.pin();
    let verified_cert = certificate
        .verify(&Ed25519Crypto, &pin, 100, keys.org_id)
        .unwrap();

    let decision = signed_decision(&keys, &context, DecisionValue::Approve, &certificate);
    let approved = decision
        .verify(&context, &verified_cert, &Ed25519Crypto)
        .unwrap();
    assert_eq!(approved.decision(), DecisionValue::Approve);
    assert_eq!(approved.org_id(), &context.org_id);
    assert_eq!(approved.request_id(), context.request_id);
    assert_eq!(approved.host_key_hash(), &context.host_key_hash);
    assert_eq!(approved.session_nonce(), &context.session_nonce);
    assert_eq!(approved.extension_id(), context.extension_id);
    assert_eq!(approved.params_hash(), &context.params_hash);
    assert_eq!(approved.expires_at(), context.expires_at);

    // Changing any locally held request field invalidates the signature.
    let mut variants: Vec<ApprovalContext> = Vec::new();
    let mut change_request = context.clone();
    change_request.request_id = rete_approval::RequestId::from_bytes([0x99; 16]);
    variants.push(change_request);
    let mut change_org = context.clone();
    change_org.org_id = OrgId::from_bytes([0x55; 16]);
    variants.push(change_org);
    let mut change_host = context.clone();
    change_host.host_key_hash[0] ^= 0x01;
    variants.push(change_host);
    let mut change_nonce = context.clone();
    change_nonce.session_nonce[0] ^= 0x01;
    variants.push(change_nonce);
    let mut change_extension = context.clone();
    change_extension.extension_id = change_extension.extension_id.wrapping_add(1);
    variants.push(change_extension);
    let mut change_params_hash = context.clone();
    change_params_hash.params = terminal_params(81, 24, 1);
    change_params_hash.params_hash =
        compute_params_hash(&Ed25519Crypto, &change_params_hash.params).unwrap();
    variants.push(change_params_hash);
    let mut change_expiry = context.clone();
    change_expiry.expires_at += 1;
    variants.push(change_expiry);
    for variant in variants {
        assert_eq!(
            decision.verify(&variant, &verified_cert, &Ed25519Crypto),
            Err(ApprovalError::InvalidSignature {
                what: "approval decision"
            })
        );
    }
}

#[test]
fn parameter_validation_rejects_non_canonical_and_out_of_limit_maps() {
    let params = terminal_params(80, 24, 1);
    validate_params(&params).unwrap();
    validate_terminal_params(&params).unwrap();
    let hash = compute_params_hash(&Ed25519Crypto, &params).unwrap();
    let raw_hash = IdentityCrypto::sha256(&Ed25519Crypto, &params);
    assert_eq!(hash, raw_hash);
    validate_params_hash(&Ed25519Crypto, &params, &hash).unwrap();
    assert_eq!(
        validate_params_hash(&Ed25519Crypto, &params, &[0u8; 32]),
        Err(ParamsError::HashMismatch)
    );

    // Out-of-range terminal fields.
    for bad in [
        terminal_params(0, 24, 1),
        terminal_params(1001, 24, 1),
        terminal_params(80, 0, 1),
        terminal_params(80, 501, 1),
        terminal_params(80, 24, 0),
    ] {
        validate_params(&bad).unwrap();
        assert!(matches!(
            validate_terminal_params(&bad),
            Err(ParamsError::Terminal(_))
        ));
    }
    let mut extra = Encoder::new();
    extra.map(4);
    extra.text("cols");
    extra.uint(80);
    extra.text("rows");
    extra.uint(24);
    extra.text("extra");
    extra.uint(1);
    extra.text("terminal_id");
    extra.uint(1);
    assert_eq!(
        validate_terminal_params(&extra.into_bytes()),
        Err(ParamsError::Terminal("expected exactly three keys"))
    );

    // Top-level must be a map.
    assert_eq!(validate_params(&[0x80]), Err(ParamsError::NotAMap));
    // Non-string map key.
    assert_eq!(
        validate_params(&[0xA1, 0x01, 0x01]),
        Err(ParamsError::KeyNotText)
    );
    // Duplicate keys.
    let mut duplicate = Encoder::new();
    duplicate.map(2);
    duplicate.text("a");
    duplicate.uint(1);
    duplicate.text("a");
    duplicate.uint(2);
    assert!(matches!(
        validate_params(&duplicate.into_bytes()),
        Err(ParamsError::DuplicateKey | ParamsError::KeyOrder)
    ));
    // Out-of-order keys: longer key before shorter key.
    let mut out_of_order = Encoder::new();
    out_of_order.map(2);
    out_of_order.text("terminal_id");
    out_of_order.uint(1);
    out_of_order.text("a");
    out_of_order.uint(1);
    assert_eq!(
        validate_params(&out_of_order.into_bytes()),
        Err(ParamsError::KeyOrder)
    );
    // Non-minimal integer encoding (5 encoded with 1-byte argument).
    assert!(matches!(
        validate_params(&[0xA1, 0x61, b'a', 0x18, 0x05]),
        Err(ParamsError::NonCanonical(_))
    ));
    // Byte string value is not an allowed parameter value.
    assert_eq!(
        validate_params(&[0xA1, 0x61, b'a', 0x41, 0x00]),
        Err(ParamsError::UnsupportedValue("byte string"))
    );
    // Float value (CBOR simple additional 26) is forbidden.
    assert_eq!(
        validate_params(&[0xA1, 0x61, b'a', 0xFA, 0x00, 0x00, 0x00, 0x00]),
        Err(ParamsError::UnsupportedValue("floating point"))
    );
    // Indefinite-length map is forbidden.
    assert!(matches!(
        validate_params(&[0xBF, 0xFF]),
        Err(ParamsError::NonCanonical("indefinite length"))
    ));
    // Nested map must follow the same canonical ordering rule.
    let mut nested_bad = Encoder::new();
    nested_bad.map(1);
    nested_bad.text("a");
    nested_bad.map(2);
    nested_bad.text("bb");
    nested_bad.uint(1);
    nested_bad.text("a");
    nested_bad.uint(2);
    assert_eq!(
        validate_params(&nested_bad.into_bytes()),
        Err(ParamsError::KeyOrder)
    );

    // Depth four is accepted; depth five is rejected.
    let mut depth_four = Vec::new();
    for _ in 0..4 {
        depth_four.extend_from_slice(&[0xA1, 0x61, b'a']);
    }
    depth_four.push(0x01);
    validate_params(&depth_four).unwrap();
    let mut depth_five = Vec::new();
    for _ in 0..5 {
        depth_five.extend_from_slice(&[0xA1, 0x61, b'a']);
    }
    depth_five.push(0x01);
    assert_eq!(
        validate_params(&depth_five),
        Err(ParamsError::DepthExceeded { depth: 5, max: 4 })
    );

    // Integer (including negative), text, bool, null and array values pass.
    for raw in [
        vec![0xA1, 0x61, b'a', 0x20],
        vec![0xA1, 0x61, b'a', 0x63, b'x', b'y', b'z'],
        vec![0xA1, 0x61, b'a', 0xF5],
        vec![0xA1, 0x61, b'a', 0xF6],
        vec![0xA1, 0x61, b'a', 0x82, 0x01, 0x02],
    ] {
        validate_params(&raw).unwrap();
    }

    // Size cap: 16 KiB map bytes pass, more than 16 KiB fail before parsing.
    let text_len: usize = 16 * 1024 - 6;
    let mut large = vec![
        0xA1,
        0x61,
        b'a',
        0x79,
        (text_len >> 8) as u8,
        text_len as u8,
    ];
    large.extend(std::iter::repeat_n(b'x', text_len));
    assert_eq!(large.len(), 16 * 1024);
    validate_params(&large).unwrap();
    large.push(0x00);
    assert_eq!(
        validate_params(&large),
        Err(ParamsError::TooLarge {
            size: 16 * 1024 + 1,
            max: 16 * 1024
        })
    );
}

#[test]
fn client_rejects_invalid_polling_response_bytes_and_counts_no_decision() {
    let keys = FixtureKeys::new();
    let context = sample_context(&keys, 1_000);
    let certificate = signed_certificate(&keys, 500);
    let revocation = signed_revocation(&keys, 99, 1);
    let decision = signed_decision(&keys, &context, DecisionValue::Approve, &certificate);
    let response = PollingResponse::new(Some(decision), certificate, revocation)
        .to_cbor()
        .unwrap();
    let mut non_canonical = response.clone();
    non_canonical[0] = 0x98;
    non_canonical.insert(1, 0x03);
    let mut transport = FixtureTransport::queued(vec![Ok(non_canonical)]);
    let shared = SharedTime::new(100);
    let clock = shared.clock();
    let mut sleeper = shared.sleeper();
    let mut nonces = SequentialNonces::new(1);
    let mut channel = RemoteApprovalChannel::new(RemoteApprovalConfig::new(
        "https://org.example/approval".into(),
    ));
    let error = channel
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
        .unwrap_err();
    assert!(matches!(error, ApprovalError::Cbor(_)));
    assert_eq!(transport.registrations.len(), 1);
    assert_eq!(transport.polls.len(), 1);
}

#[test]
fn terminal_schema_is_enforced_automatically_in_context_signing_and_server_verification() {
    let keys = FixtureKeys::new();
    let terminal_ext =
        rete_module::manifest::catalog::extension_id("terminal").expect("terminal extension id");
    let other_ext = terminal_ext.wrapping_add(1);

    let missing = {
        let mut encoder = Encoder::new();
        encoder.map(2);
        encoder.text("cols");
        encoder.uint(80);
        encoder.text("rows");
        encoder.uint(24);
        encoder.into_bytes()
    };
    let extra = {
        let mut encoder = Encoder::new();
        encoder.map(4);
        encoder.text("cols");
        encoder.uint(80);
        encoder.text("rows");
        encoder.uint(24);
        encoder.text("extra");
        encoder.uint(1);
        encoder.text("terminal_id");
        encoder.uint(1);
        encoder.into_bytes()
    };
    let invalid = [
        terminal_params(80, 24, 0),
        terminal_params(0, 24, 1),
        terminal_params(1001, 24, 1),
        terminal_params(80, 501, 1),
        missing,
        extra,
    ];

    for raw in &invalid {
        // Terminal module name wins even with a non-terminal extension ID.
        let by_module = ApprovalContext::new(
            &Ed25519Crypto,
            rete_approval::RequestId::from_bytes([0x11; 16]),
            keys.org_id,
            &keys.host.public_key(),
            [0x22; 16],
            other_ext,
            raw.clone(),
            1_000,
            "terminal",
            [0x33; 32],
        )
        .unwrap_err();
        assert!(matches!(
            by_module,
            ApprovalError::Params(ParamsError::Terminal(_))
        ));

        // Terminal extension ID wins even with another module name.
        let by_extension = ApprovalContext::new(
            &Ed25519Crypto,
            rete_approval::RequestId::from_bytes([0x12; 16]),
            keys.org_id,
            &keys.host.public_key(),
            [0x23; 16],
            terminal_ext,
            raw.clone(),
            1_000,
            "media.mic",
            [0x34; 32],
        )
        .unwrap_err();
        assert!(matches!(
            by_extension,
            ApprovalError::Params(ParamsError::Terminal(_))
        ));

        let mut context = sample_context(&keys, 1_000);
        context.params = raw.clone();
        context.params_hash = Ed25519Crypto.sha256(raw);
        assert!(matches!(
            context.validate(&Ed25519Crypto),
            Err(ApprovalError::Params(ParamsError::Terminal(_)))
        ));
        assert!(matches!(
            RegistrationPayload::sign(&context, &keys.host, &Ed25519Crypto),
            Err(ApprovalError::Params(ParamsError::Terminal(_)))
        ));

        let certificate = signed_certificate(&keys, 500);
        let verified_cert = certificate
            .verify(&Ed25519Crypto, &keys.pin(), 100, keys.org_id)
            .unwrap();
        let decision = signed_decision(
            &keys,
            &sample_context(&keys, 1_000),
            DecisionValue::Approve,
            &certificate,
        );
        assert!(matches!(
            decision.verify(&context, &verified_cert, &Ed25519Crypto),
            Err(ApprovalError::Params(ParamsError::Terminal(_)))
        ));
    }

    // Non-terminal requests keep the generic canonical map check only.
    let mut generic = Encoder::new();
    generic.map(1);
    generic.text("enable");
    generic.bool(true);
    let other = ApprovalContext::new(
        &Ed25519Crypto,
        rete_approval::RequestId::from_bytes([0x13; 16]),
        keys.org_id,
        &keys.host.public_key(),
        [0x24; 16],
        other_ext,
        generic.into_bytes(),
        1_000,
        "media.mic",
        [0x35; 32],
    )
    .unwrap();
    other.validate(&Ed25519Crypto).unwrap();

    // Server-side registration verification checks the terminal schema before
    // accepting a signed payload.
    let context = sample_context(&keys, 1_000);
    let raw = terminal_params(80, 24, 0);
    let params_hash = Ed25519Crypto.sha256(&raw);
    let body = vec![
        Value::Bytes(context.request_id.as_bytes().to_vec()),
        Value::Bytes(context.org_id.as_bytes().to_vec()),
        Value::Bytes(
            Ed25519Crypto
                .sha256(keys.host.public_key().as_bytes())
                .to_vec(),
        ),
        Value::Bytes(context.session_nonce.to_vec()),
        Value::Unsigned(u64::from(terminal_ext)),
        Value::Bytes(raw),
        Value::Bytes(params_hash.to_vec()),
        Value::Unsigned(context.expires_at),
    ];
    let body_bytes = encode_canonical(&Value::Array(body.clone())).unwrap();
    let mut signing_input = Vec::new();
    signing_input.extend_from_slice(APPROVAL_REGISTER_SIGNATURE_DOMAIN.as_bytes());
    signing_input.push(0);
    signing_input.extend_from_slice(&(body_bytes.len() as u32).to_be_bytes());
    signing_input.extend_from_slice(&body_bytes);
    let signature = keys.host.sign_message(&signing_input);
    let mut full = body;
    full.push(Value::Bytes(signature.as_bytes().to_vec()));
    let payload =
        RegistrationPayload::from_cbor(&encode_canonical(&Value::Array(full)).unwrap()).unwrap();
    assert!(matches!(
        payload.verify_for_server(&Ed25519Crypto, &keys.host.public_key(), keys.org_id, 100),
        Err(ApprovalError::Params(ParamsError::Terminal(_)))
    ));

    // await_decision rejects an invalid terminal context before registration.
    let mut bad = sample_context(&keys, 1_000);
    bad.params = terminal_params(80, 24, 0);
    bad.params_hash = Ed25519Crypto.sha256(&bad.params);
    let shared = SharedTime::new(100);
    let clock = shared.clock();
    let mut sleeper = shared.sleeper();
    let mut nonces = SequentialNonces::new(1);
    let mut transport =
        FixtureTransport::repeating(Err(rete_approval::TransportError::unavailable("unused")));
    let mut channel = RemoteApprovalChannel::new(RemoteApprovalConfig::new(
        "https://org.example/approval".into(),
    ));
    let error = channel
        .await_decision(
            &bad,
            &keys.pin(),
            &Ed25519Crypto,
            &keys.host,
            &mut transport,
            &clock,
            &mut sleeper,
            &mut nonces,
            100,
        )
        .unwrap_err();
    assert!(matches!(
        error,
        ApprovalError::Params(ParamsError::Terminal(_))
    ));
    assert!(transport.registrations.is_empty());
}

#[test]
fn revocation_state_export_restore_blocks_replay_after_restart() {
    let keys = FixtureKeys::new();
    let pin = keys.pin();
    let now = 300_000;
    let version_two = signed_revocation(&keys, now - 10, 2);
    let mut tracker = RevocationTracker::new();
    tracker
        .accept(version_two.clone(), &Ed25519Crypto, &pin, now)
        .unwrap();
    let state = tracker.export_state().unwrap();
    drop(tracker);

    let mut restored = RevocationTracker::restore_state(&Ed25519Crypto, &pin, &state).unwrap();
    assert_eq!(restored.last_version(), Some(2));

    let version_one = signed_revocation(&keys, now - 5, 1);
    assert_eq!(
        restored.accept(version_one, &Ed25519Crypto, &pin, now),
        Err(ApprovalError::RevocationVersionReplay {
            version: 1,
            last_version: 2
        })
    );
    restored
        .accept(version_two, &Ed25519Crypto, &pin, now)
        .unwrap();
    let version_three = signed_revocation(&keys, now - 1, 3);
    restored
        .accept(version_three, &Ed25519Crypto, &pin, now)
        .unwrap();
    assert_eq!(restored.last_version(), Some(3));

    let empty_state = RevocationTracker::new().export_state().unwrap();
    let restored_empty =
        RevocationTracker::restore_state(&Ed25519Crypto, &pin, &empty_state).unwrap();
    assert_eq!(restored_empty.last_version(), None);

    let mut tampered = state.clone();
    let last = tampered.len() - 1;
    tampered[last] ^= 0x01;
    let tampered_error = RevocationTracker::restore_state(&Ed25519Crypto, &pin, &tampered)
        .err()
        .unwrap();
    assert_eq!(
        tampered_error,
        ApprovalError::InvalidSignature {
            what: "revocation list"
        }
    );
    let wrong_pin = pin_for(keys.org_id, keys.other.public_key());
    let wrong_pin_error = RevocationTracker::restore_state(&Ed25519Crypto, &wrong_pin, &state)
        .err()
        .unwrap();
    assert_eq!(
        wrong_pin_error,
        ApprovalError::InvalidSignature {
            what: "revocation list"
        }
    );
}
