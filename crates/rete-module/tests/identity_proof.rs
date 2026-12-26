//! Registration-proof CBOR, signing-input and verification tests.

mod common;

use common::{
    APPROVAL_HASH_A_HEX, EXPIRES_AT, FixtureCrypto, ISSUED_AT, NOW, TestApprovalChannel,
    approval_code_a, dev_a, fixture_sign, group_a_eng, group_a_ops, hex_encode, hex_to_vec, org_a,
    org_b, pin_for, pk_a, pk_b, revocation_id_a, signed_fixture_proof, unsigned_fixture_proof,
};
use rete_module::identity::{
    DeviceId, DeviceRole, IdentityError, LEGACY_REGISTER_SIGNATURE_DOMAIN, OrgPin,
    REGISTER_SIGNATURE_DOMAIN, RegistrationProof, RegistrationVerifyContext, Signature,
    group_membership, pin_org_key_from_admin_channel, verify_registration_proof,
    verify_registration_proof_cbor,
};

const GOLDEN_FULL_HEX: &str = concat!(
    "8a5000112233445566778899aabbccddeeff",
    "50630dcd2966c4336691125448bbb25b4f",
    "5820000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f",
    "02",
    "1a6553f100",
    "1a65554280",
    "50aabbccddeeff00112233445566778899",
    "582061f4ceeec645b103a3b1a42fdb0d2ff772c76b36d38afca7319348e0490da137",
    "82509cf3d7992ded40237b5b2dc9f9071cb450ef48b8d5079d77a6cf9f8526bd8d0eb3",
    "5840",
    "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
);

const GOLDEN_SIGN_INPUT_HEX: &str = concat!(
    "726574652d72656769737465722d763100000000a6",
    "895000112233445566778899aabbccddeeff",
    "50630dcd2966c4336691125448bbb25b4f",
    "5820000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f",
    "02",
    "1a6553f100",
    "1a65554280",
    "50aabbccddeeff00112233445566778899",
    "582061f4ceeec645b103a3b1a42fdb0d2ff772c76b36d38afca7319348e0490da137",
    "82509cf3d7992ded40237b5b2dc9f9071cb450ef48b8d5079d77a6cf9f8526bd8d0eb3",
);

fn proof_with_placeholder_signature() -> RegistrationProof {
    let unsigned = unsigned_fixture_proof();
    RegistrationProof::new(
        *unsigned.org_id(),
        *unsigned.device_id(),
        *unsigned.device_public_key(),
        unsigned.role(),
        unsigned.issued_at(),
        unsigned.expires_at(),
        *unsigned.revocation_id(),
        *unsigned.approval_code_hash(),
        unsigned.groups().to_vec(),
        Signature::from_bytes([0xaa; 64]),
    )
}

fn fixture_pin() -> OrgPin {
    pin_for(org_a(), pk_b())
}

fn verify(
    proof: RegistrationProof,
    now: u64,
    approval_code: Option<&[u8]>,
) -> Result<rete_module::identity::VerifiedRegistration, IdentityError> {
    let pin = fixture_pin();
    let context = RegistrationVerifyContext {
        now,
        pin: Some(&pin),
        expected_approval_code: approval_code,
    };
    verify_registration_proof(&FixtureCrypto, proof, &context)
}

#[test]
fn proof_cbor_golden_vector() {
    let proof = proof_with_placeholder_signature();
    assert_eq!(hex_encode(&proof.to_cbor()), GOLDEN_FULL_HEX);
    assert_eq!(proof.to_cbor(), hex_to_vec(GOLDEN_FULL_HEX));

    let decoded = RegistrationProof::from_cbor(&hex_to_vec(GOLDEN_FULL_HEX)).unwrap();
    assert_eq!(decoded, proof);
    assert_eq!(decoded.org_id(), &org_a());
    assert_eq!(decoded.device_id(), &dev_a());
    assert_eq!(decoded.device_public_key(), &pk_a());
    assert_eq!(decoded.role(), DeviceRole::Both);
    assert_eq!(decoded.issued_at(), ISSUED_AT);
    assert_eq!(decoded.expires_at(), EXPIRES_AT);
    assert_eq!(decoded.revocation_id(), &revocation_id_a());
    assert_eq!(
        decoded.approval_code_hash().as_bytes(),
        &common::hex_to_array::<32>(APPROVAL_HASH_A_HEX)
    );
    assert_eq!(decoded.groups(), &[group_a_eng(), group_a_ops()]);
    assert_eq!(decoded.signature().as_bytes(), &[0xaa; 64]);
}

#[test]
fn proof_signing_input_golden_vector() {
    let proof = unsigned_fixture_proof();
    assert_eq!(hex_encode(&proof.signing_input()), GOLDEN_SIGN_INPUT_HEX);
    let input = proof.signing_input();
    let domain_len = REGISTER_SIGNATURE_DOMAIN.len();
    assert!(input.starts_with(b"rete-register-v1\0"));
    // u32 BE length prefix of the 9-element canonical CBOR body (166 bytes).
    assert_eq!(
        &input[domain_len + 1..domain_len + 5],
        &166u32.to_be_bytes()
    );
    assert_eq!(
        &input[domain_len + 5..],
        &hex_to_vec(&GOLDEN_SIGN_INPUT_HEX)[domain_len + 5..]
    );
    // Signature is not part of the signing input.
    let signed = proof_with_placeholder_signature();
    assert_eq!(signed.signing_input(), input);
}

#[test]
fn legacy_register_domain_is_accepted_for_one_major() {
    let unsigned = unsigned_fixture_proof();
    let legacy_input = unsigned.signing_input_with_domain(LEGACY_REGISTER_SIGNATURE_DOMAIN);
    assert!(legacy_input.starts_with(b"airhand-register-v1\0"));
    let legacy_signature = fixture_sign(&pk_b(), &legacy_input);
    let legacy_proof = RegistrationProof::new(
        *unsigned.org_id(),
        *unsigned.device_id(),
        *unsigned.device_public_key(),
        unsigned.role(),
        unsigned.issued_at(),
        unsigned.expires_at(),
        *unsigned.revocation_id(),
        *unsigned.approval_code_hash(),
        unsigned.groups().to_vec(),
        legacy_signature,
    );
    let verified = verify(legacy_proof, NOW, Some(&approval_code_a())).unwrap();
    assert_eq!(verified.device_id(), &dev_a());
    assert_eq!(verified.signature(), &legacy_signature);
}

#[test]
fn proof_cbor_decode_rejects_noncanonical_and_malformed() {
    let golden = hex_to_vec(GOLDEN_FULL_HEX);

    // Non-canonical outer array length: 10 must be encoded as 0x8a, not 0x98 0x0a.
    let mut noncanonical_array = vec![0x98, 0x0a];
    noncanonical_array.extend_from_slice(&golden[1..]);
    assert_eq!(
        RegistrationProof::from_cbor(&noncanonical_array),
        Err(IdentityError::InvalidEncoding)
    );

    // Indefinite-length array is forbidden.
    let mut indefinite = vec![0x9f];
    indefinite.extend_from_slice(&golden[1..]);
    assert_eq!(
        RegistrationProof::from_cbor(&indefinite),
        Err(IdentityError::InvalidEncoding)
    );

    // Trailing bytes are rejected.
    let mut trailing = golden.clone();
    trailing.push(0x00);
    assert_eq!(
        RegistrationProof::from_cbor(&trailing),
        Err(IdentityError::InvalidEncoding)
    );

    // Truncated input is rejected.
    assert_eq!(
        RegistrationProof::from_cbor(&golden[..golden.len() - 1]),
        Err(IdentityError::InvalidEncoding)
    );

    // Wrong arity (array of 9 instead of 10).
    let mut wrong_arity = golden.clone();
    wrong_arity[0] = 0x89;
    assert_eq!(
        RegistrationProof::from_cbor(&wrong_arity),
        Err(IdentityError::InvalidEncoding)
    );

    // Wrong field length (organization ID bstr header claims 15 bytes).
    let wrong_field_len = hex_to_vec("8a4f00112233445566778899aabbccddeeff");
    assert_eq!(
        RegistrationProof::from_cbor(&wrong_field_len),
        Err(IdentityError::InvalidEncoding)
    );

    // Role 2 encoded non-canonically as 0x18 0x02.
    let mut noncanonical_role = golden.clone();
    noncanonical_role.splice(69..70, [0x18, 0x02]);
    assert_eq!(
        RegistrationProof::from_cbor(&noncanonical_role),
        Err(IdentityError::InvalidEncoding)
    );

    // Role value 3 is outside 0..=2.
    let mut invalid_role = golden.clone();
    invalid_role[69] = 3;
    assert_eq!(
        RegistrationProof::from_cbor(&invalid_role),
        Err(IdentityError::InvalidRole(3))
    );

    // Non-canonical issuance timestamp (u64 0x1a 0x6553f100 shortened).
    let mut noncanonical_int = golden.clone();
    // issued starts at byte 70 (0x1a plus 4 bytes); encode 1700000000 as u64.
    noncanonical_int.splice(70..75, [0x1b, 0, 0, 0, 0, 0x65, 0x53, 0xf1, 0x00]);
    assert_eq!(
        RegistrationProof::from_cbor(&noncanonical_int),
        Err(IdentityError::InvalidEncoding)
    );
}

#[test]
fn valid_proof_verifies_with_pinned_org_key_and_code_original() {
    let proof = signed_fixture_proof(&pk_b());
    let code = approval_code_a();
    let verified = verify(proof.clone(), NOW, Some(&code)).unwrap();
    assert_eq!(verified.org_id(), &org_a());
    assert_eq!(verified.device_id(), &dev_a());
    assert_eq!(verified.device_public_key(), &pk_a());
    assert_eq!(verified.role(), DeviceRole::Both);
    assert_eq!(verified.issued_at(), ISSUED_AT);
    assert_eq!(verified.expires_at(), EXPIRES_AT);
    assert_eq!(verified.revocation_id(), &revocation_id_a());
    assert_eq!(verified.groups(), &[group_a_eng(), group_a_ops()]);

    // Group membership comes from the organization-signed proof.
    let membership = group_membership(&verified);
    assert!(membership.contains(&group_a_eng()));
    assert!(membership.contains(&group_a_ops()));
    assert!(!membership.contains(&common::group_b_eng()));
    assert_eq!(membership.len(), 2);
    assert!(!membership.is_empty());

    // After registration the code original is discarded; hash-only check is
    // skipped, but the proof still verifies.
    let verified_post_registration = verify(proof.clone(), NOW, None).unwrap();
    assert_eq!(verified_post_registration.groups(), verified.groups());

    // CBOR bytes path produces the same verified identity.
    let verified_cbor = verify_registration_proof_cbor(
        &FixtureCrypto,
        &proof.to_cbor(),
        &RegistrationVerifyContext {
            now: NOW,
            pin: Some(&fixture_pin()),
            expected_approval_code: Some(&code),
        },
    )
    .unwrap();
    assert_eq!(verified_cbor, verified);
}

#[test]
fn tampered_signature_is_rejected() {
    let proof = signed_fixture_proof(&pk_b());
    let mut signature_bytes = *proof.signature().as_bytes();
    signature_bytes[0] ^= 0x01;
    let signature = Signature::from_bytes(signature_bytes);
    let proof = RegistrationProof::new(
        *proof.org_id(),
        *proof.device_id(),
        *proof.device_public_key(),
        proof.role(),
        proof.issued_at(),
        proof.expires_at(),
        *proof.revocation_id(),
        *proof.approval_code_hash(),
        proof.groups().to_vec(),
        signature,
    );
    assert_eq!(
        verify(proof, NOW, None),
        Err(IdentityError::InvalidSignature)
    );
}

#[test]
fn tampered_proof_body_is_rejected() {
    let valid = signed_fixture_proof(&pk_b());
    let signature = *valid.signature();

    // Changed group membership under the original signature.
    let tampered_groups = RegistrationProof::new(
        *valid.org_id(),
        *valid.device_id(),
        *valid.device_public_key(),
        valid.role(),
        valid.issued_at(),
        valid.expires_at(),
        *valid.revocation_id(),
        *valid.approval_code_hash(),
        vec![group_a_eng()],
        signature,
    );
    assert_eq!(
        verify(tampered_groups, NOW, None),
        Err(IdentityError::InvalidSignature)
    );

    // Changed issuance time under the original signature.
    let tampered_issued = RegistrationProof::new(
        *valid.org_id(),
        *valid.device_id(),
        *valid.device_public_key(),
        valid.role(),
        valid.issued_at() + 1,
        valid.expires_at() + 1,
        *valid.revocation_id(),
        *valid.approval_code_hash(),
        valid.groups().to_vec(),
        signature,
    );
    assert_eq!(
        verify(tampered_issued, NOW + 1, None),
        Err(IdentityError::InvalidSignature)
    );

    // Changed role under the original signature.
    let tampered_role = RegistrationProof::new(
        *valid.org_id(),
        *valid.device_id(),
        *valid.device_public_key(),
        DeviceRole::Host,
        valid.issued_at(),
        valid.expires_at(),
        *valid.revocation_id(),
        *valid.approval_code_hash(),
        valid.groups().to_vec(),
        signature,
    );
    assert_eq!(
        verify(tampered_role, NOW, None),
        Err(IdentityError::InvalidSignature)
    );

    // Device ID must equal the first 16 bytes of SHA-256(device public key).
    let wrong_device_id = RegistrationProof::new(
        *valid.org_id(),
        DeviceId::from_bytes(*org_b().as_bytes()),
        *valid.device_public_key(),
        valid.role(),
        valid.issued_at(),
        valid.expires_at(),
        *valid.revocation_id(),
        *valid.approval_code_hash(),
        valid.groups().to_vec(),
        signature,
    );
    assert_eq!(
        verify(wrong_device_id, NOW, None),
        Err(IdentityError::DeviceIdMismatch)
    );

    // Proof organization must match the pinned organization.
    let wrong_org = RegistrationProof::new(
        org_b(),
        *valid.device_id(),
        *valid.device_public_key(),
        valid.role(),
        valid.issued_at(),
        valid.expires_at(),
        *valid.revocation_id(),
        *valid.approval_code_hash(),
        valid.groups().to_vec(),
        signature,
    );
    assert_eq!(
        verify(wrong_org, NOW, None),
        Err(IdentityError::PinOrgMismatch)
    );
}

#[test]
fn tofu_is_forbidden() {
    let proof = signed_fixture_proof(&pk_b());
    let context = RegistrationVerifyContext {
        now: NOW,
        pin: None,
        expected_approval_code: None,
    };
    assert_eq!(
        verify_registration_proof(&FixtureCrypto, proof, &context),
        Err(IdentityError::TofuForbidden)
    );

    // The admin approval channel also refuses to pin on first contact.
    let channel = TestApprovalChannel { approved: None };
    assert_eq!(
        pin_org_key_from_admin_channel(&FixtureCrypto, &channel),
        Err(IdentityError::TofuForbidden)
    );
}

#[test]
fn validity_window_checks() {
    let proof = signed_fixture_proof(&pk_b());
    assert_eq!(
        verify(proof.clone(), ISSUED_AT - 1, None),
        Err(IdentityError::ProofNotYetValid)
    );
    assert_eq!(
        verify(proof.clone(), EXPIRES_AT + 1, None),
        Err(IdentityError::ProofExpired)
    );
    assert!(verify(proof.clone(), ISSUED_AT, None).is_ok());
    assert!(verify(proof.clone(), EXPIRES_AT, None).is_ok());

    let invalid_window = RegistrationProof::new(
        *proof.org_id(),
        *proof.device_id(),
        *proof.device_public_key(),
        proof.role(),
        EXPIRES_AT,
        ISSUED_AT,
        *proof.revocation_id(),
        *proof.approval_code_hash(),
        proof.groups().to_vec(),
        fixture_sign(&pk_b(), &proof.signing_input()),
    );
    assert_eq!(
        verify(invalid_window, NOW, None),
        Err(IdentityError::InvalidValidityWindow)
    );
}

#[test]
fn approval_code_original_must_match_at_registration() {
    let proof = signed_fixture_proof(&pk_b());
    let mut wrong_code = approval_code_a();
    wrong_code[15] ^= 0xff;
    assert_eq!(
        verify(proof.clone(), NOW, Some(&wrong_code)),
        Err(IdentityError::ApprovalCodeMismatch)
    );
    assert!(verify(proof, NOW, Some(&approval_code_a())).is_ok());
}

#[test]
fn empty_group_membership_is_allowed_and_authenticated() {
    let unsigned = unsigned_fixture_proof();
    let unsigned = RegistrationProof::new(
        *unsigned.org_id(),
        *unsigned.device_id(),
        *unsigned.device_public_key(),
        unsigned.role(),
        unsigned.issued_at(),
        unsigned.expires_at(),
        *unsigned.revocation_id(),
        *unsigned.approval_code_hash(),
        Vec::new(),
        Signature::from_bytes([0u8; 64]),
    );
    let signature = fixture_sign(&pk_b(), &unsigned.signing_input());
    let signed = RegistrationProof::new(
        *unsigned.org_id(),
        *unsigned.device_id(),
        *unsigned.device_public_key(),
        unsigned.role(),
        unsigned.issued_at(),
        unsigned.expires_at(),
        *unsigned.revocation_id(),
        *unsigned.approval_code_hash(),
        Vec::new(),
        signature,
    );
    let verified = verify(signed, NOW, None).unwrap();
    let membership = group_membership(&verified);
    assert!(membership.is_empty());
    assert_eq!(membership.len(), 0);
    assert!(!membership.contains(&group_a_eng()));
}

#[test]
fn device_role_encoding_and_permits() {
    assert_eq!(DeviceRole::Host.as_u8(), 0);
    assert_eq!(DeviceRole::Controller.as_u8(), 1);
    assert_eq!(DeviceRole::Both.as_u8(), 2);
    assert_eq!(DeviceRole::from_u8(0), Ok(DeviceRole::Host));
    assert_eq!(DeviceRole::from_u8(1), Ok(DeviceRole::Controller));
    assert_eq!(DeviceRole::from_u8(2), Ok(DeviceRole::Both));
    assert_eq!(DeviceRole::from_u8(3), Err(IdentityError::InvalidRole(3)));

    assert!(DeviceRole::Host.permits(DeviceRole::Host));
    assert!(!DeviceRole::Host.permits(DeviceRole::Controller));
    assert!(DeviceRole::Controller.permits(DeviceRole::Controller));
    assert!(!DeviceRole::Controller.permits(DeviceRole::Host));
    assert!(DeviceRole::Both.permits(DeviceRole::Host));
    assert!(DeviceRole::Both.permits(DeviceRole::Controller));
    assert!(DeviceRole::Both.permits(DeviceRole::Both));
}
