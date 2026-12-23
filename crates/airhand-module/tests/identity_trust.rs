//! Pinning, TOFU-forbidden, revocation freshness/rollback, clone/replay
//! detection and server-side authentication decision tests.

mod common;

use airhand_module::identity::{
    ActiveKeyUse, CloneVerdict, DeviceAuthenticator, DeviceRole, IdentityError, OrgPin,
    REQUEST_CLOCK_SKEW_SECS, REQUEST_NONCE_WINDOW_SECS, REVOCATION_MAX_STALE_SECS,
    RegistrationProof, ReplayRejection, RevocationList, RevocationState, ServerAuthContext,
    ServerAuthError, SessionId, Signature, accept_revocation_list, authenticate_server_device,
    check_request_freshness, derive_key_id, detect_clone, evaluate_revocation,
    pin_org_key_from_admin_channel, rotate_org_pin, verify_revocation_list,
};
use common::{
    EXPIRES_AT, FixtureCrypto, NOW, TestApprovalChannel, TestRotationVerifier, dev_a, fixture_sign,
    group_a_eng, hex_encode, hex_to_array, hex_to_vec, org_a, pin_for, pk_a, pk_b, revocation_id_a,
    revocation_id_b, signed_fixture_proof, unsigned_fixture_proof,
};

const REVOCATION_GOLDEN_SIGN_INPUT_HEX: &str = concat!(
    "61697268616e642d7265766f636174696f6e2d7631000000002a",
    "831a6553f1000782500102030405060708090a0b0c0d0e0f1050aabbccddeeff00112233445566778899",
);

const REVOCATION_GOLDEN_FULL_HEX: &str = concat!(
    "841a6553f1000782500102030405060708090a0b0c0d0e0f1050aabbccddeeff00112233445566778899",
    "5840",
    "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
);

fn new_org_key() -> airhand_module::identity::PublicKey {
    airhand_module::identity::PublicKey::from_bytes(hex_to_array::<32>(&"c3".repeat(32)))
}

fn raw_revocation_list(
    issued_at: u64,
    signature_byte: u8,
    entries: Vec<[u8; 16]>,
) -> RevocationList {
    let entries = entries
        .into_iter()
        .map(|bytes| airhand_module::identity::RevocationId::from_bytes(bytes))
        .collect();
    RevocationList::new(
        issued_at,
        7,
        entries,
        Signature::from_bytes([signature_byte; 64]),
    )
}

fn signed_revocation_list(
    org_key: &airhand_module::identity::PublicKey,
    issued_at: u64,
    version: u64,
    entries: Vec<airhand_module::identity::RevocationId>,
) -> RevocationList {
    let unsigned = RevocationList::new(
        issued_at,
        version,
        entries.clone(),
        Signature::from_bytes([0u8; 64]),
    );
    let signature = fixture_sign(org_key, &unsigned.signing_input());
    RevocationList::new(issued_at, version, entries, signature)
}

fn signed_proof_with_role(role: DeviceRole) -> RegistrationProof {
    let unsigned = unsigned_fixture_proof();
    let unsigned = RegistrationProof::new(
        *unsigned.org_id(),
        *unsigned.device_id(),
        *unsigned.device_public_key(),
        role,
        unsigned.issued_at(),
        unsigned.expires_at(),
        *unsigned.revocation_id(),
        *unsigned.approval_code_hash(),
        unsigned.groups().to_vec(),
        Signature::from_bytes([0u8; 64]),
    );
    let signature = fixture_sign(&pk_b(), &unsigned.signing_input());
    RegistrationProof::new(
        *unsigned.org_id(),
        *unsigned.device_id(),
        *unsigned.device_public_key(),
        role,
        unsigned.issued_at(),
        unsigned.expires_at(),
        *unsigned.revocation_id(),
        *unsigned.approval_code_hash(),
        unsigned.groups().to_vec(),
        signature,
    )
}

fn session(byte: u8) -> SessionId {
    SessionId::from_bytes([byte; 16])
}

fn fresh_list(entries: Vec<airhand_module::identity::RevocationId>) -> RevocationList {
    signed_revocation_list(&pk_b(), NOW - 100, 7, entries)
}

fn base_context<'a>(
    pin: &'a OrgPin,
    revocation: &'a RevocationList,
    session_id: &'a SessionId,
    active: &'a [ActiveKeyUse],
) -> ServerAuthContext<'a> {
    ServerAuthContext {
        now: NOW,
        pin: Some(pin),
        revocation: Some(revocation),
        active_key_uses: active,
        current_session: session_id,
        required_role: None,
    }
}

#[test]
fn admin_channel_pins_org_key_and_refuses_tofu() {
    let channel = TestApprovalChannel {
        approved: Some((org_a(), pk_b())),
    };
    let pin = pin_org_key_from_admin_channel(&FixtureCrypto, &channel).unwrap();
    assert_eq!(pin.org_id(), &org_a());
    assert_eq!(pin.public_key(), &pk_b());
    assert_eq!(pin.key_id(), &derive_key_id(&FixtureCrypto, &pk_b()));

    let empty_channel = TestApprovalChannel { approved: None };
    assert_eq!(
        pin_org_key_from_admin_channel(&FixtureCrypto, &empty_channel),
        Err(IdentityError::TofuForbidden)
    );
}

#[test]
fn pin_rotation_requires_valid_old_key_chain() {
    let old_pin = pin_for(org_a(), pk_b());
    let new_key = new_org_key();
    let verifier = TestRotationVerifier {
        expected_pinned: pk_b(),
        expected_new: new_key,
        valid: true,
    };
    let rotated = rotate_org_pin(
        &FixtureCrypto,
        &old_pin,
        &new_key,
        b"old-key-signed-chain",
        &verifier,
    )
    .unwrap();
    assert_eq!(rotated.org_id(), &org_a());
    assert_eq!(rotated.public_key(), &new_key);
    assert_eq!(rotated.key_id(), &derive_key_id(&FixtureCrypto, &new_key));

    // A proof signed by the new key verifies only after pin rotation.
    let proof = signed_fixture_proof(&new_key);
    let verified = airhand_module::identity::verify_registration_proof(
        &FixtureCrypto,
        proof.clone(),
        &airhand_module::identity::RegistrationVerifyContext {
            now: NOW,
            pin: Some(&rotated),
            expected_approval_code: None,
        },
    );
    assert!(verified.is_ok());
    assert_eq!(
        airhand_module::identity::verify_registration_proof(
            &FixtureCrypto,
            proof,
            &airhand_module::identity::RegistrationVerifyContext {
                now: NOW,
                pin: Some(&old_pin),
                expected_approval_code: None,
            },
        ),
        Err(IdentityError::InvalidSignature)
    );

    // A broken chain cannot rotate the pin; re-registration is required.
    let broken = TestRotationVerifier {
        expected_pinned: pk_b(),
        expected_new: new_key,
        valid: false,
    };
    assert_eq!(
        rotate_org_pin(
            &FixtureCrypto,
            &old_pin,
            &new_key,
            b"old-key-signed-chain",
            &broken
        ),
        Err(IdentityError::RotationChainInvalid)
    );
    let wrong_evidence = TestRotationVerifier {
        expected_pinned: pk_b(),
        expected_new: new_key,
        valid: true,
    };
    assert_eq!(
        rotate_org_pin(
            &FixtureCrypto,
            &old_pin,
            &new_key,
            b"other-evidence",
            &wrong_evidence
        ),
        Err(IdentityError::RotationChainInvalid)
    );
}

#[test]
fn revocation_list_cbor_golden_vector_and_canonical_entries() {
    // Build from unsorted entries; the constructor canonicalizes to byte order.
    let list = raw_revocation_list(
        1_700_000_000,
        0xbb,
        vec![
            hex_to_array::<16>(common::REVOCATION_ID_A_HEX),
            hex_to_array::<16>(common::REVOCATION_ID_B_HEX),
        ],
    );
    assert_eq!(list.entries(), &[revocation_id_b(), revocation_id_a()]);
    assert_eq!(
        hex_encode(&list.signing_input()),
        REVOCATION_GOLDEN_SIGN_INPUT_HEX
    );
    assert_eq!(hex_encode(&list.to_cbor()), REVOCATION_GOLDEN_FULL_HEX);
    let decoded = RevocationList::from_cbor(&hex_to_vec(REVOCATION_GOLDEN_FULL_HEX)).unwrap();
    assert_eq!(decoded, list);
    assert_eq!(decoded.version(), 7);
    assert_eq!(decoded.issued_at(), 1_700_000_000);

    // Unsorted entries in wire bytes are rejected.
    let unsorted_hex = concat!(
        "841a6553f100078250aabbccddeeff0011223344556677889950",
        "0102030405060708090a0b0c0d0e0f105840",
        "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    );
    assert_eq!(
        RevocationList::from_cbor(&hex_to_vec(unsorted_hex)),
        Err(IdentityError::RevocationListNotCanonical)
    );

    // Duplicate entries in wire bytes are rejected.
    let duplicate_hex = concat!(
        "841a6553f1000782500102030405060708090a0b0c0d0e0f1050",
        "0102030405060708090a0b0c0d0e0f105840",
        "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    );
    assert_eq!(
        RevocationList::from_cbor(&hex_to_vec(duplicate_hex)),
        Err(IdentityError::RevocationListNotCanonical)
    );

    // Non-canonical outer array length is rejected.
    let mut noncanonical = hex_to_vec(REVOCATION_GOLDEN_FULL_HEX);
    noncanonical.splice(0..1, [0x98, 0x04]);
    assert_eq!(
        RevocationList::from_cbor(&noncanonical),
        Err(IdentityError::InvalidEncoding)
    );
}

#[test]
fn revocation_list_signature_and_version_replay_rejected() {
    let entries = vec![revocation_id_b()];
    let list = signed_revocation_list(&pk_b(), 1_700_000_000, 7, entries.clone());
    verify_revocation_list(&FixtureCrypto, &list, &pk_b()).unwrap();

    // Tampered signature or wrong organization key is rejected.
    let mut tampered_bytes = *list.signature().as_bytes();
    tampered_bytes[63] ^= 0x01;
    let tampered = RevocationList::new(
        1_700_000_000,
        7,
        entries.clone(),
        Signature::from_bytes(tampered_bytes),
    );
    assert_eq!(
        verify_revocation_list(&FixtureCrypto, &tampered, &pk_b()),
        Err(IdentityError::InvalidSignature)
    );
    assert_eq!(
        verify_revocation_list(&FixtureCrypto, &list, &pk_a()),
        Err(IdentityError::InvalidSignature)
    );

    // Strictly increasing version: 7 is accepted after 6, rejected after 7/8.
    assert_eq!(
        accept_revocation_list(&FixtureCrypto, &list, &pk_b(), None, NOW),
        Ok(7)
    );
    assert_eq!(
        accept_revocation_list(&FixtureCrypto, &list, &pk_b(), Some(6), NOW),
        Ok(7)
    );
    assert_eq!(
        accept_revocation_list(&FixtureCrypto, &list, &pk_b(), Some(7), NOW),
        Err(IdentityError::RevocationVersionReplay)
    );
    assert_eq!(
        accept_revocation_list(&FixtureCrypto, &list, &pk_b(), Some(8), NOW),
        Err(IdentityError::RevocationVersionReplay)
    );

    // Future issuance time is rejected even with a valid signature.
    let future = signed_revocation_list(&pk_b(), NOW + 1, 8, entries);
    assert_eq!(
        accept_revocation_list(&FixtureCrypto, &future, &pk_b(), Some(7), NOW),
        Err(IdentityError::RevocationFutureIssued)
    );
}

#[test]
fn revocation_freshness_stale_boundary_and_membership() {
    assert_eq!(REVOCATION_MAX_STALE_SECS, 72 * 60 * 60);
    let issued = NOW - 100;
    let list = signed_revocation_list(&pk_b(), issued, 1, vec![revocation_id_a()]);

    assert_eq!(
        evaluate_revocation(None, NOW, &revocation_id_a()),
        Ok(RevocationState::Unavailable)
    );
    assert_eq!(
        evaluate_revocation(Some(&list), NOW, &revocation_id_a()),
        Ok(RevocationState::Fresh {
            revoked: true,
            age_secs: 100
        })
    );
    assert_eq!(
        evaluate_revocation(Some(&list), NOW, &revocation_id_b()),
        Ok(RevocationState::Fresh {
            revoked: false,
            age_secs: 100
        })
    );

    // Exactly 72 hours is still fresh; one second more is stale.
    let at_limit = issued + REVOCATION_MAX_STALE_SECS;
    assert_eq!(
        evaluate_revocation(Some(&list), at_limit, &revocation_id_b()),
        Ok(RevocationState::Fresh {
            revoked: false,
            age_secs: REVOCATION_MAX_STALE_SECS
        })
    );
    let over_limit = at_limit + 1;
    assert_eq!(
        evaluate_revocation(Some(&list), over_limit, &revocation_id_b()),
        Ok(RevocationState::Stale {
            revoked: false,
            age_secs: REVOCATION_MAX_STALE_SECS + 1
        })
    );
    // A stale list still reports revoked identifiers.
    assert_eq!(
        evaluate_revocation(Some(&list), over_limit, &revocation_id_a()),
        Ok(RevocationState::Stale {
            revoked: true,
            age_secs: REVOCATION_MAX_STALE_SECS + 1
        })
    );

    // Future issued timestamp is an error.
    assert_eq!(
        evaluate_revocation(Some(&list), issued - 1, &revocation_id_b()),
        Err(IdentityError::RevocationFutureIssued)
    );
}

#[test]
fn request_replay_freshness_window() {
    assert_eq!(REQUEST_CLOCK_SKEW_SECS, 30);
    assert_eq!(REQUEST_NONCE_WINDOW_SECS, 60);
    assert_eq!(check_request_freshness(1000, 1000, false), Ok(()));
    assert_eq!(check_request_freshness(1000, 970, false), Ok(()));
    assert_eq!(check_request_freshness(1000, 1030, false), Ok(()));
    assert_eq!(
        check_request_freshness(1000, 969, false),
        Err(ReplayRejection::TimestampTooOld)
    );
    assert_eq!(
        check_request_freshness(1000, 1031, false),
        Err(ReplayRejection::TimestampInFuture)
    );
    assert_eq!(
        check_request_freshness(1000, 1000, true),
        Err(ReplayRejection::NonceReused)
    );
}

#[test]
fn clone_detection_verdicts() {
    let device = dev_a();
    let session_a = session(0x01);
    let session_b = session(0x02);
    let other_device = airhand_module::identity::DeviceId::from_bytes([0xee; 16]);

    assert_eq!(detect_clone(&device, &session_a, &[]), CloneVerdict::Unique);
    assert_eq!(
        detect_clone(&device, &session_a, &[ActiveKeyUse::new(device, session_a)]),
        CloneVerdict::SameSession
    );
    // Another device using a different session does not collide.
    assert_eq!(
        detect_clone(
            &device,
            &session_a,
            &[ActiveKeyUse::new(other_device, session_b)]
        ),
        CloneVerdict::Unique
    );
    // Same registration key active in two sessions: both sides stop.
    assert_eq!(
        detect_clone(&device, &session_a, &[ActiveKeyUse::new(device, session_b)]),
        CloneVerdict::CloneDetected {
            device_id: device,
            sessions: [session_a, session_b],
        }
    );
    assert_eq!(
        detect_clone(
            &device,
            &session_a,
            &[
                ActiveKeyUse::new(device, session_a),
                ActiveKeyUse::new(device, session_b),
            ]
        ),
        CloneVerdict::CloneDetected {
            device_id: device,
            sessions: [session_a, session_b],
        }
    );
}

#[test]
fn server_authentication_success_and_interface() {
    let pin = pin_for(org_a(), pk_b());
    let revocation = fresh_list(vec![revocation_id_b()]);
    let session_id = session(0x10);
    let proof = signed_fixture_proof(&pk_b());
    let proof_cbor = proof.to_cbor();
    let mut context = base_context(&pin, &revocation, &session_id, &[]);
    context.required_role = Some(DeviceRole::Both);

    let authenticated = authenticate_server_device(&FixtureCrypto, &proof_cbor, &context).unwrap();
    assert_eq!(authenticated.device_id(), &dev_a());
    assert_eq!(authenticated.role(), DeviceRole::Both);
    assert_eq!(authenticated.revocation_age_secs(), 100);
    let membership = authenticated.group_membership();
    assert!(membership.contains(&group_a_eng()));
    assert_eq!(authenticated.registration().groups().len(), 2);

    // The same decision is reachable through the server-side trait port.
    struct FixtureAuthenticator;
    impl DeviceAuthenticator for FixtureAuthenticator {
        fn authenticate(
            &self,
            proof_cbor: &[u8],
            context: &ServerAuthContext<'_>,
        ) -> Result<airhand_module::identity::AuthenticatedServerDevice, ServerAuthError> {
            authenticate_server_device(&FixtureCrypto, proof_cbor, context)
        }
    }
    let via_trait = FixtureAuthenticator
        .authenticate(&proof_cbor, &context)
        .unwrap();
    assert_eq!(via_trait, authenticated);

    // Both and Host roles satisfy a Host requirement; Controller requirement
    // is satisfied by Both.
    for required in [DeviceRole::Host, DeviceRole::Controller, DeviceRole::Both] {
        let mut ctx = base_context(&pin, &revocation, &session_id, &[]);
        ctx.required_role = Some(required);
        assert!(authenticate_server_device(&FixtureCrypto, &proof_cbor, &ctx).is_ok());
    }
}

#[test]
fn server_authentication_rejects_role_mismatch() {
    let pin = pin_for(org_a(), pk_b());
    let revocation = fresh_list(vec![]);
    let session_id = session(0x10);
    let proof = signed_proof_with_role(DeviceRole::Host);
    let mut context = base_context(&pin, &revocation, &session_id, &[]);
    context.required_role = Some(DeviceRole::Controller);
    assert_eq!(
        authenticate_server_device(&FixtureCrypto, &proof.to_cbor(), &context),
        Err(ServerAuthError::RoleNotPermitted {
            required: DeviceRole::Controller,
            granted: DeviceRole::Host,
        })
    );
}

#[test]
fn server_authentication_fails_closed_on_revocation_states() {
    let pin = pin_for(org_a(), pk_b());
    let session_id = session(0x10);
    let proof = signed_fixture_proof(&pk_b());
    let proof_cbor = proof.to_cbor();

    // Missing list.
    let context = ServerAuthContext {
        now: NOW,
        pin: Some(&pin),
        revocation: None,
        active_key_uses: &[],
        current_session: &session_id,
        required_role: None,
    };
    assert_eq!(
        authenticate_server_device(&FixtureCrypto, &proof_cbor, &context),
        Err(ServerAuthError::RevocationUnavailable)
    );

    // Revoked identifier.
    let revoked_list = fresh_list(vec![revocation_id_a()]);
    let context = base_context(&pin, &revoked_list, &session_id, &[]);
    assert_eq!(
        authenticate_server_device(&FixtureCrypto, &proof_cbor, &context),
        Err(ServerAuthError::Revoked)
    );

    // Stale list (72h + 1s) rejects; exactly 72h still passes.
    let stale_list =
        signed_revocation_list(&pk_b(), NOW - REVOCATION_MAX_STALE_SECS - 1, 8, vec![]);
    let context = base_context(&pin, &stale_list, &session_id, &[]);
    assert_eq!(
        authenticate_server_device(&FixtureCrypto, &proof_cbor, &context),
        Err(ServerAuthError::RevocationStale)
    );
    let boundary_list = signed_revocation_list(&pk_b(), NOW - REVOCATION_MAX_STALE_SECS, 8, vec![]);
    let context = base_context(&pin, &boundary_list, &session_id, &[]);
    assert!(authenticate_server_device(&FixtureCrypto, &proof_cbor, &context).is_ok());

    // Stale list that lists the identifier still reports Revoked.
    let stale_revoked = signed_revocation_list(
        &pk_b(),
        NOW - REVOCATION_MAX_STALE_SECS - 1,
        8,
        vec![revocation_id_a()],
    );
    let context = base_context(&pin, &stale_revoked, &session_id, &[]);
    assert_eq!(
        authenticate_server_device(&FixtureCrypto, &proof_cbor, &context),
        Err(ServerAuthError::Revoked)
    );

    // Future issuance time is rejected.
    let future_list = signed_revocation_list(&pk_b(), NOW + 1, 8, vec![]);
    let context = base_context(&pin, &future_list, &session_id, &[]);
    assert_eq!(
        authenticate_server_device(&FixtureCrypto, &proof_cbor, &context),
        Err(ServerAuthError::RevocationInvalid(
            IdentityError::RevocationFutureIssued
        ))
    );
}

#[test]
fn server_authentication_rejects_unpinned_tampered_expired_and_cloned_devices() {
    let pin = pin_for(org_a(), pk_b());
    let revocation = fresh_list(vec![revocation_id_b()]);
    let session_a = session(0x10);
    let session_b = session(0x11);
    let proof = signed_fixture_proof(&pk_b());
    let proof_cbor = proof.to_cbor();

    // TOFU: no pinned organization key.
    let no_pin_context = ServerAuthContext {
        now: NOW,
        pin: None,
        revocation: Some(&revocation),
        active_key_uses: &[],
        current_session: &session_a,
        required_role: None,
    };
    assert_eq!(
        authenticate_server_device(&FixtureCrypto, &proof_cbor, &no_pin_context),
        Err(ServerAuthError::InvalidProof(IdentityError::TofuForbidden))
    );

    // Tampered signature bytes.
    let mut tampered = proof_cbor.clone();
    let last = tampered.len() - 1;
    tampered[last] ^= 0x01;
    let context = base_context(&pin, &revocation, &session_a, &[]);
    assert_eq!(
        authenticate_server_device(&FixtureCrypto, &tampered, &context),
        Err(ServerAuthError::InvalidProof(
            IdentityError::InvalidSignature
        ))
    );

    // Garbage CBOR.
    assert_eq!(
        authenticate_server_device(&FixtureCrypto, &[0x80], &context),
        Err(ServerAuthError::InvalidProof(
            IdentityError::InvalidEncoding
        ))
    );

    // Expired registration proof.
    let expired_now = EXPIRES_AT + 1;
    let fresh_at_expiry = signed_revocation_list(&pk_b(), expired_now - 100, 7, vec![]);
    let expired_context = ServerAuthContext {
        now: expired_now,
        pin: Some(&pin),
        revocation: Some(&fresh_at_expiry),
        active_key_uses: &[],
        current_session: &session_a,
        required_role: None,
    };
    assert_eq!(
        authenticate_server_device(&FixtureCrypto, &proof_cbor, &expired_context),
        Err(ServerAuthError::InvalidProof(IdentityError::ProofExpired))
    );

    // Clone: another session already uses the same registration key.
    let active = [ActiveKeyUse::new(dev_a(), session_b)];
    let context = base_context(&pin, &revocation, &session_a, &active);
    assert_eq!(
        authenticate_server_device(&FixtureCrypto, &proof_cbor, &context),
        Err(ServerAuthError::CloneDetected {
            device_id: dev_a(),
            sessions: [session_a, session_b],
        })
    );

    // Same session refresh is not a clone.
    let active = [ActiveKeyUse::new(dev_a(), session_a)];
    let context = base_context(&pin, &revocation, &session_a, &active);
    assert!(authenticate_server_device(&FixtureCrypto, &proof_cbor, &context).is_ok());
}
