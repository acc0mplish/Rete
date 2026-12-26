//! Pinning, TOFU-forbidden, administrator-confirmed rotation, device
//! revocation freshness/rollback, clone/replay detection and server-side
//! authentication decision tests.

mod common;

use common::{
    EXPIRES_AT, FixtureCrypto, NOW, TestApprovalChannel, TestRotationConfirmation,
    TestRotationVerifier, dev_a, fixture_sign, group_a_eng, hex_encode, hex_to_array, hex_to_vec,
    org_a, pin_for, pk_a, pk_b, pk_c, revocation_id_a, revocation_id_b, signed_fixture_proof,
    unsigned_fixture_proof,
};
use rete_module::identity::{
    ActiveKeyUse, CloneVerdict, DEVICE_REVOCATION_SIGNATURE_DOMAIN, DeviceAuthenticator,
    DeviceRevocationList, DeviceRole, IdentityError, LEGACY_DEVICE_REVOCATION_SIGNATURE_DOMAIN,
    LEGACY_REMOTE_APPROVAL_REVOCATION_DOMAIN, OrgPin, REMOTE_APPROVAL_REVOCATION_DOMAIN,
    REQUEST_CLOCK_SKEW_SECS, REQUEST_NONCE_WINDOW_SECS, REVOCATION_MAX_STALE_SECS,
    RegistrationProof, ReplayRejection, RevocationId, RevocationState, ServerAuthContext,
    ServerAuthError, SessionId, Signature, VerifiedDeviceRevocationList,
    accept_device_revocation_list, authenticate_server_device, check_request_freshness,
    derive_key_id, detect_clone, evaluate_revocation, pin_org_key_from_admin_channel,
    rotate_org_pin, verify_device_revocation_list,
};

const DEVICE_REVOCATION_GOLDEN_SIGN_INPUT_HEX: &str = concat!(
    "726574652d6465766963652d7265766f636174696f6e2d7631000000002a",
    "831a6553f1000782500102030405060708090a0b0c0d0e0f1050aabbccddeeff00112233445566778899",
);

const DEVICE_REVOCATION_GOLDEN_FULL_HEX: &str = concat!(
    "841a6553f1000782500102030405060708090a0b0c0d0e0f1050aabbccddeeff00112233445566778899",
    "5840",
    "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
);

fn raw_device_revocation_list(
    issued_at: u64,
    signature_byte: u8,
    entries: Vec<[u8; 16]>,
) -> DeviceRevocationList {
    let entries = entries.into_iter().map(RevocationId::from_bytes).collect();
    DeviceRevocationList::new(
        issued_at,
        7,
        entries,
        Signature::from_bytes([signature_byte; 64]),
    )
}

fn signed_device_revocation_list(
    org_key: &rete_module::identity::PublicKey,
    issued_at: u64,
    version: u64,
    entries: Vec<RevocationId>,
) -> DeviceRevocationList {
    let unsigned = DeviceRevocationList::new(
        issued_at,
        version,
        entries.clone(),
        Signature::from_bytes([0u8; 64]),
    );
    let signature = fixture_sign(org_key, &unsigned.signing_input());
    DeviceRevocationList::new(issued_at, version, entries, signature)
}

fn verified_device_list(
    org_key: &rete_module::identity::PublicKey,
    issued_at: u64,
    version: u64,
    entries: Vec<RevocationId>,
    accept_now: u64,
) -> VerifiedDeviceRevocationList {
    let pin = pin_for(org_a(), *org_key);
    let list = signed_device_revocation_list(org_key, issued_at, version, entries);
    accept_device_revocation_list(&FixtureCrypto, list, &pin, None, accept_now).unwrap()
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

fn fresh_list(entries: Vec<RevocationId>) -> VerifiedDeviceRevocationList {
    verified_device_list(&pk_b(), NOW - 100, 7, entries, NOW)
}

fn base_context<'a>(
    pin: &'a OrgPin,
    revocation: &'a VerifiedDeviceRevocationList,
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
fn pin_rotation_requires_valid_old_key_chain_and_admin_confirmation() {
    let old_pin = pin_for(org_a(), pk_b());
    let new_key = pk_c();
    let verifier = TestRotationVerifier {
        expected_pinned: pk_b(),
        expected_new: new_key,
        valid: true,
    };
    let confirmed = TestRotationConfirmation {
        confirmed: true,
        expected_org: org_a(),
        expected_new: new_key,
    };
    let rotated = rotate_org_pin(
        &FixtureCrypto,
        &old_pin,
        &new_key,
        b"old-key-signed-chain",
        &verifier,
        &confirmed,
    )
    .unwrap();
    assert_eq!(rotated.org_id(), &org_a());
    assert_eq!(rotated.public_key(), &new_key);
    assert_eq!(rotated.key_id(), &derive_key_id(&FixtureCrypto, &new_key));

    // A proof signed by the new key verifies only after pin rotation.
    let proof = signed_fixture_proof(&new_key);
    let verified = rete_module::identity::verify_registration_proof(
        &FixtureCrypto,
        proof.clone(),
        &rete_module::identity::RegistrationVerifyContext {
            now: NOW,
            pin: Some(&rotated),
            expected_approval_code: None,
        },
    );
    assert!(verified.is_ok());
    assert_eq!(
        rete_module::identity::verify_registration_proof(
            &FixtureCrypto,
            proof,
            &rete_module::identity::RegistrationVerifyContext {
                now: NOW,
                pin: Some(&old_pin),
                expected_approval_code: None,
            },
        ),
        Err(IdentityError::InvalidSignature)
    );

    // A valid old-key-signed chain alone is not enough: the administrator app
    // must separately confirm the replacement (PRD-3 9장).
    let not_confirmed = TestRotationConfirmation {
        confirmed: false,
        expected_org: org_a(),
        expected_new: new_key,
    };
    assert_eq!(
        rotate_org_pin(
            &FixtureCrypto,
            &old_pin,
            &new_key,
            b"old-key-signed-chain",
            &verifier,
            &not_confirmed,
        ),
        Err(IdentityError::RotationAdminConfirmationMissing)
    );
    let wrong_confirmation = TestRotationConfirmation {
        confirmed: true,
        expected_org: org_a(),
        expected_new: pk_a(),
    };
    assert_eq!(
        rotate_org_pin(
            &FixtureCrypto,
            &old_pin,
            &new_key,
            b"old-key-signed-chain",
            &verifier,
            &wrong_confirmation,
        ),
        Err(IdentityError::RotationAdminConfirmationMissing)
    );

    // A broken chain cannot rotate the pin even with administrator confirmation;
    // re-registration is required.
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
            &broken,
            &confirmed,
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
            &wrong_evidence,
            &confirmed,
        ),
        Err(IdentityError::RotationChainInvalid)
    );
}

#[test]
fn device_revocation_list_cbor_golden_vector_and_canonical_entries() {
    // Build from unsorted entries; the constructor canonicalizes to byte order.
    let list = raw_device_revocation_list(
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
        DEVICE_REVOCATION_GOLDEN_SIGN_INPUT_HEX
    );
    assert_eq!(
        hex_encode(&list.to_cbor()),
        DEVICE_REVOCATION_GOLDEN_FULL_HEX
    );
    let decoded =
        DeviceRevocationList::from_cbor(&hex_to_vec(DEVICE_REVOCATION_GOLDEN_FULL_HEX)).unwrap();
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
        DeviceRevocationList::from_cbor(&hex_to_vec(unsorted_hex)),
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
        DeviceRevocationList::from_cbor(&hex_to_vec(duplicate_hex)),
        Err(IdentityError::RevocationListNotCanonical)
    );

    // Non-canonical outer array length is rejected.
    let mut noncanonical = hex_to_vec(DEVICE_REVOCATION_GOLDEN_FULL_HEX);
    noncanonical.splice(0..1, [0x98, 0x04]);
    assert_eq!(
        DeviceRevocationList::from_cbor(&noncanonical),
        Err(IdentityError::InvalidEncoding)
    );
}

#[test]
fn device_revocation_domain_does_not_collide_with_remote_approval() {
    assert_eq!(
        DEVICE_REVOCATION_SIGNATURE_DOMAIN,
        "rete-device-revocation-v1"
    );
    assert_eq!(
        LEGACY_DEVICE_REVOCATION_SIGNATURE_DOMAIN,
        "airhand-device-revocation-v1"
    );
    assert_eq!(REMOTE_APPROVAL_REVOCATION_DOMAIN, "rete-revocation-v1");
    assert_eq!(
        LEGACY_REMOTE_APPROVAL_REVOCATION_DOMAIN,
        "airhand-revocation-v1"
    );
    assert_ne!(
        DEVICE_REVOCATION_SIGNATURE_DOMAIN,
        REMOTE_APPROVAL_REVOCATION_DOMAIN
    );

    // Build the same CBOR body signed under the PRD-1 remote-approval
    // admin-key revocation domain `rete-revocation-v1` (M1 owned). It must
    // never be accepted as an M0-09 device revocation list.
    let unsigned = DeviceRevocationList::new(
        1_700_000_000,
        7,
        vec![revocation_id_a()],
        Signature::from_bytes([0u8; 64]),
    );
    let device_signing_input = unsigned.signing_input();
    let body_start = DEVICE_REVOCATION_SIGNATURE_DOMAIN.len() + 1 + 4;
    let body = &device_signing_input[body_start..];
    let mut remote_signing_input = Vec::new();
    remote_signing_input.extend_from_slice(REMOTE_APPROVAL_REVOCATION_DOMAIN.as_bytes());
    remote_signing_input.push(0x00);
    remote_signing_input.extend_from_slice(&(body.len() as u32).to_be_bytes());
    remote_signing_input.extend_from_slice(body);
    let remote_signature = fixture_sign(&pk_b(), &remote_signing_input);

    let remote_context_list =
        DeviceRevocationList::new(1_700_000_000, 7, vec![revocation_id_a()], remote_signature);
    let pin = pin_for(org_a(), pk_b());
    assert_eq!(
        verify_device_revocation_list(&FixtureCrypto, &remote_context_list, &pk_b()),
        Err(IdentityError::InvalidSignature)
    );
    assert_eq!(
        accept_device_revocation_list(&FixtureCrypto, remote_context_list, &pin, None, NOW),
        Err(IdentityError::InvalidSignature)
    );

    // Conversely, the device list signature is a valid signature over the
    // device domain only; it differs from the remote-approval signature.
    let device_list =
        signed_device_revocation_list(&pk_b(), 1_700_000_000, 7, vec![revocation_id_a()]);
    let remote_signature_again = fixture_sign(&pk_b(), &remote_signing_input);
    assert_ne!(
        device_list.signature().as_bytes(),
        remote_signature_again.as_bytes()
    );
    verify_device_revocation_list(&FixtureCrypto, &device_list, &pk_b()).unwrap();
}

#[test]
fn legacy_device_revocation_domain_is_accepted_for_one_major() {
    let unsigned = DeviceRevocationList::new(
        1_700_000_000,
        7,
        vec![revocation_id_a()],
        Signature::from_bytes([0u8; 64]),
    );
    let legacy_input =
        unsigned.signing_input_with_domain(LEGACY_DEVICE_REVOCATION_SIGNATURE_DOMAIN);
    let legacy_domain = b"airhand-device-revocation-v1";
    assert!(legacy_input.starts_with(legacy_domain));
    assert_eq!(legacy_input[legacy_domain.len()], 0);
    let body_len = u32::from_be_bytes(
        legacy_input[legacy_domain.len() + 1..legacy_domain.len() + 5]
            .try_into()
            .unwrap(),
    ) as usize;
    assert_eq!(legacy_input.len(), legacy_domain.len() + 1 + 4 + body_len);
    let legacy_signature = fixture_sign(&pk_b(), &legacy_input);
    let legacy_list =
        DeviceRevocationList::new(1_700_000_000, 7, vec![revocation_id_a()], legacy_signature);
    verify_device_revocation_list(&FixtureCrypto, &legacy_list, &pk_b()).unwrap();
    let pin = pin_for(org_a(), pk_b());
    accept_device_revocation_list(&FixtureCrypto, legacy_list, &pin, None, NOW).unwrap();
}

#[test]
fn device_revocation_signature_and_version_replay_rejected() {
    let entries = vec![revocation_id_b()];
    let list = signed_device_revocation_list(&pk_b(), 1_700_000_000, 7, entries.clone());
    verify_device_revocation_list(&FixtureCrypto, &list, &pk_b()).unwrap();
    let pin = pin_for(org_a(), pk_b());

    // Tampered signature or wrong organization key is rejected.
    let mut tampered_bytes = *list.signature().as_bytes();
    tampered_bytes[63] ^= 0x01;
    let tampered = DeviceRevocationList::new(
        1_700_000_000,
        7,
        entries.clone(),
        Signature::from_bytes(tampered_bytes),
    );
    assert_eq!(
        verify_device_revocation_list(&FixtureCrypto, &tampered, &pk_b()),
        Err(IdentityError::InvalidSignature)
    );
    assert_eq!(
        accept_device_revocation_list(&FixtureCrypto, tampered, &pin, None, NOW),
        Err(IdentityError::InvalidSignature)
    );
    let wrong_pin = pin_for(org_a(), pk_a());
    assert_eq!(
        accept_device_revocation_list(&FixtureCrypto, list.clone(), &wrong_pin, None, NOW),
        Err(IdentityError::InvalidSignature)
    );

    // Strictly increasing version: 7 is accepted after 6, rejected after 7/8.
    let accepted =
        accept_device_revocation_list(&FixtureCrypto, list.clone(), &pin, None, NOW).unwrap();
    assert_eq!(accepted.version(), 7);
    assert_eq!(accepted.org_public_key(), &pk_b());
    assert_eq!(accepted.org_key_id(), pin.key_id());
    assert_eq!(
        accept_device_revocation_list(&FixtureCrypto, list.clone(), &pin, Some(6), NOW)
            .unwrap()
            .version(),
        7
    );
    assert_eq!(
        accept_device_revocation_list(&FixtureCrypto, list.clone(), &pin, Some(7), NOW),
        Err(IdentityError::RevocationVersionReplay)
    );
    assert_eq!(
        accept_device_revocation_list(&FixtureCrypto, list.clone(), &pin, Some(8), NOW),
        Err(IdentityError::RevocationVersionReplay)
    );

    // Future issuance time is rejected even with a valid signature.
    let future = signed_device_revocation_list(&pk_b(), NOW + 1, 8, entries);
    assert_eq!(
        accept_device_revocation_list(&FixtureCrypto, future, &pin, Some(7), NOW),
        Err(IdentityError::RevocationFutureIssued)
    );
}

#[test]
fn forged_fresh_empty_revocation_list_cannot_authenticate_revoked_device() {
    // A forged "fresh empty" list (no revoked entries, future-ish version,
    // bogus signature) cannot become a VerifiedDeviceRevocationList.
    let forged =
        DeviceRevocationList::new(NOW - 100, 99, Vec::new(), Signature::from_bytes([0x42; 64]));
    let pin = pin_for(org_a(), pk_b());
    assert_eq!(
        accept_device_revocation_list(&FixtureCrypto, forged, &pin, None, NOW),
        Err(IdentityError::InvalidSignature)
    );

    // The same forged signature bytes over an otherwise valid body are
    // rejected too.
    let signature = Signature::from_bytes([0x42; 64]);
    let forged_with_fields = DeviceRevocationList::new(NOW - 100, 99, Vec::new(), signature);
    assert_eq!(
        verify_device_revocation_list(&FixtureCrypto, &forged_with_fields, &pk_b()),
        Err(IdentityError::InvalidSignature)
    );

    // A properly verified list that does not revoke the device authenticates;
    // the same device is rejected once its revocation identifier is listed.
    let session_id = session(0x10);
    let proof_cbor = signed_fixture_proof(&pk_b()).to_cbor();
    let clean = fresh_list(vec![revocation_id_b()]);
    let context = base_context(&pin, &clean, &session_id, &[]);
    assert!(authenticate_server_device(&FixtureCrypto, &proof_cbor, &context).is_ok());

    let revoked = fresh_list(vec![revocation_id_a()]);
    let context = base_context(&pin, &revoked, &session_id, &[]);
    assert_eq!(
        authenticate_server_device(&FixtureCrypto, &proof_cbor, &context),
        Err(ServerAuthError::Revoked)
    );
}

#[test]
fn revocation_list_signed_by_wrong_org_key_is_rejected_in_authentication() {
    // Server state pins pk_b for org A. A list signed for another key must not
    // authenticate devices.
    let session_id = session(0x10);
    let proof_cbor = signed_fixture_proof(&pk_b()).to_cbor();
    let real_pin = pin_for(org_a(), pk_b());

    let wrong_key_list = signed_device_revocation_list(&pk_c(), NOW - 100, 7, Vec::new());
    assert_eq!(
        accept_device_revocation_list(&FixtureCrypto, wrong_key_list.clone(), &real_pin, None, NOW),
        Err(IdentityError::InvalidSignature)
    );

    // Even if a caller accepted the list under the wrong org pin, using it with
    // the real pinned organization key is rejected as an organization mismatch.
    let wrong_pin = pin_for(org_a(), pk_c());
    let verified_wrong =
        accept_device_revocation_list(&FixtureCrypto, wrong_key_list, &wrong_pin, None, NOW)
            .unwrap();
    let context = base_context(&real_pin, &verified_wrong, &session_id, &[]);
    assert_eq!(
        authenticate_server_device(&FixtureCrypto, &proof_cbor, &context),
        Err(ServerAuthError::RevocationOrgMismatch)
    );
}

#[test]
fn revocation_freshness_stale_boundary_and_membership() {
    assert_eq!(REVOCATION_MAX_STALE_SECS, 72 * 60 * 60);
    let issued = NOW - 100;
    let list = verified_device_list(&pk_b(), issued, 1, vec![revocation_id_a()], NOW);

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
    let other_device = rete_module::identity::DeviceId::from_bytes([0xee; 16]);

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
        ) -> Result<rete_module::identity::AuthenticatedServerDevice, ServerAuthError> {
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
        verified_device_list(&pk_b(), NOW - REVOCATION_MAX_STALE_SECS - 1, 8, vec![], NOW);
    let context = base_context(&pin, &stale_list, &session_id, &[]);
    assert_eq!(
        authenticate_server_device(&FixtureCrypto, &proof_cbor, &context),
        Err(ServerAuthError::RevocationStale)
    );
    let boundary_list =
        verified_device_list(&pk_b(), NOW - REVOCATION_MAX_STALE_SECS, 8, vec![], NOW);
    let context = base_context(&pin, &boundary_list, &session_id, &[]);
    assert!(authenticate_server_device(&FixtureCrypto, &proof_cbor, &context).is_ok());

    // Stale list that lists the identifier still reports Revoked.
    let stale_revoked = verified_device_list(
        &pk_b(),
        NOW - REVOCATION_MAX_STALE_SECS - 1,
        8,
        vec![revocation_id_a()],
        NOW,
    );
    let context = base_context(&pin, &stale_revoked, &session_id, &[]);
    assert_eq!(
        authenticate_server_device(&FixtureCrypto, &proof_cbor, &context),
        Err(ServerAuthError::Revoked)
    );

    // A list verified at a later time whose issuance is in the future relative
    // to an earlier authentication time is rejected.
    let future_list = verified_device_list(&pk_b(), NOW + 1000, 9, vec![], NOW + 2000);
    let future_session = session(0x10);
    let future_context = ServerAuthContext {
        now: NOW + 500,
        pin: Some(&pin),
        revocation: Some(&future_list),
        active_key_uses: &[],
        current_session: &future_session,
        required_role: None,
    };
    assert_eq!(
        authenticate_server_device(&FixtureCrypto, &proof_cbor, &future_context),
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
    let fresh_at_expiry = verified_device_list(&pk_b(), expired_now - 100, 7, vec![], expired_now);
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
