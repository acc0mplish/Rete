//! Independent fixture-vector tests for identity identifier derivation.
//!
//! Expected digests were computed independently with Python `hashlib.sha256`
//! from the frozen derivation rules (PRD-3 9장 / 형식 동결표). The test-side
//! SHA-256 implementation in `common` is validated against NIST vectors first.

mod common;

use airhand_module::identity::{
    ApprovalCodeHash, DEVICE_REVOCATION_SIGNATURE_DOMAIN, DeviceId, GROUP_ID_DOMAIN, GroupId,
    KeyId, REGISTER_SIGNATURE_DOMAIN, REMOTE_APPROVAL_REVOCATION_DOMAIN, derive_approval_code_hash,
    derive_device_id, derive_group_id, derive_key_id,
};
use common::{
    APPROVAL_HASH_A_HEX, DEV_A_HEX, DEV_B_HEX, FixtureCrypto, GROUP_A_ENG_HEX, GROUP_A_OPS_HEX,
    GROUP_B_ENG_HEX, ORG_A_HEX, PK_A_HEX, approval_code_a, hex_encode, org_a, org_b, pk_a, pk_b,
    sha256,
};

#[test]
fn test_sha256_matches_nist_vectors() {
    assert_eq!(
        hex_encode(&sha256(b"")),
        "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
    );
    assert_eq!(
        hex_encode(&sha256(b"abc")),
        "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    );
    assert_eq!(
        hex_encode(&sha256(
            b"abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"
        )),
        "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1"
    );
}

#[test]
fn device_id_fixture_vectors() {
    assert_eq!(
        hex_encode(derive_device_id(&FixtureCrypto, &pk_a()).as_bytes()),
        DEV_A_HEX
    );
    assert_eq!(
        hex_encode(derive_device_id(&FixtureCrypto, &pk_b()).as_bytes()),
        DEV_B_HEX
    );
    // Device ID is the first 16 bytes of SHA-256(public key) only.
    assert_eq!(DEV_A_HEX, &hex_encode(&sha256(&hex_to_pk(PK_A_HEX)))[..32]);
}

fn hex_to_pk(hex: &str) -> [u8; 32] {
    common::hex_to_array::<32>(hex)
}

#[test]
fn key_id_fixture_vector() {
    let key_id: KeyId = derive_key_id(&FixtureCrypto, &pk_a());
    assert_eq!(hex_encode(key_id.as_bytes()), DEV_A_HEX);
    // Same hash prefix rule as device ID, but a distinct type.
    let device_id = DeviceId::from_bytes(*key_id.as_bytes());
    assert_eq!(hex_encode(device_id.as_bytes()), DEV_A_HEX);
}

#[test]
fn group_id_fixture_vectors() {
    let crypto = FixtureCrypto;
    assert_eq!(
        hex_encode(derive_group_id(&crypto, &org_a(), "engineering").as_bytes()),
        GROUP_A_ENG_HEX
    );
    assert_eq!(
        hex_encode(derive_group_id(&crypto, &org_a(), "ops").as_bytes()),
        GROUP_A_OPS_HEX
    );
    assert_eq!(
        hex_encode(derive_group_id(&crypto, &org_b(), "engineering").as_bytes()),
        GROUP_B_ENG_HEX
    );
    // Independent check of the frozen concatenation
    // "airhand-group" || org ID || group name.
    let mut input = Vec::new();
    input.extend_from_slice(GROUP_ID_DOMAIN);
    input.extend_from_slice(&hex_to_pk_org(ORG_A_HEX));
    input.extend_from_slice(b"engineering");
    let actual = hex_encode(derive_group_id(&crypto, &org_a(), "engineering").as_bytes());
    let expected = hex_encode(&sha256(&input));
    assert_eq!(actual.as_str(), &expected[..32]);
}

fn hex_to_pk_org(hex: &str) -> [u8; 16] {
    common::hex_to_array::<16>(hex)
}

#[test]
fn group_id_and_device_id_spaces_are_separated() {
    // Use the same 32 raw bytes two ways: as org ID || group name for group ID
    // derivation, and as a 32-byte public key for device ID derivation. The
    // `airhand-group` domain prefix keeps the two spaces apart even when the
    // concatenated bytes are identical.
    let group_name_bytes = hex_to_pk_org("101112131415161718191a1b1c1d1e1f");
    let group_name = core::str::from_utf8(&group_name_bytes).unwrap();
    let mut concatenated = Vec::new();
    concatenated.extend_from_slice(&hex_to_pk_org(ORG_A_HEX));
    concatenated.extend_from_slice(group_name_bytes.as_slice());
    assert_eq!(concatenated.len(), 32);

    let group_id: GroupId = derive_group_id(&FixtureCrypto, &org_a(), group_name);
    assert_eq!(
        hex_encode(group_id.as_bytes()),
        "09eb6a379a0bedb7e88eb9221a70aeb0"
    );

    // Device-ID rule applied to the same 32 bytes would yield a different
    // value because group derivation hashes "airhand-group" || those bytes.
    let mut as_public_key = [0u8; 32];
    as_public_key.copy_from_slice(&concatenated);
    let device_id_for_same_bytes = derive_device_id(
        &FixtureCrypto,
        &airhand_module::identity::PublicKey::from_bytes(as_public_key),
    );
    assert_eq!(
        hex_encode(device_id_for_same_bytes.as_bytes()),
        "e36e4cfc48158372ca388c741a0d89ee"
    );
    assert_ne!(group_id.as_bytes(), device_id_for_same_bytes.as_bytes());

    // Also distinct from the fixture device ID derived from pk_a.
    let device_id: DeviceId = derive_device_id(&FixtureCrypto, &pk_a());
    assert_eq!(hex_encode(device_id.as_bytes()), DEV_A_HEX);
    assert_ne!(group_id.as_bytes(), device_id.as_bytes());

    // The domain prefix is frozen by the format table.
    assert_eq!(GROUP_ID_DOMAIN, b"airhand-group");
    assert_eq!(REGISTER_SIGNATURE_DOMAIN, "airhand-register-v1");
    assert_eq!(
        DEVICE_REVOCATION_SIGNATURE_DOMAIN,
        "airhand-device-revocation-v1"
    );
    assert_eq!(REMOTE_APPROVAL_REVOCATION_DOMAIN, "airhand-revocation-v1");
}

#[test]
fn approval_code_hash_fixture_vector() {
    let crypto = FixtureCrypto;
    let code = approval_code_a();
    let hash: ApprovalCodeHash = derive_approval_code_hash(&crypto, &org_a(), &pk_a(), &code);
    assert_eq!(hex_encode(hash.as_bytes()), APPROVAL_HASH_A_HEX);

    // Independent recomputation: SHA-256(0x00 || org || SHA-256(pk) || code).
    let mut input = Vec::new();
    input.push(0x00);
    input.extend_from_slice(&hex_to_pk_org(ORG_A_HEX));
    input.extend_from_slice(&sha256(&hex_to_pk(PK_A_HEX)));
    input.extend_from_slice(&code);
    assert_eq!(hex_encode(&sha256(&input)), APPROVAL_HASH_A_HEX);

    // Binding changes with organization, key or code.
    assert_ne!(
        derive_approval_code_hash(&crypto, &org_b(), &pk_a(), &code),
        hash
    );
    assert_ne!(
        derive_approval_code_hash(&crypto, &org_a(), &pk_b(), &code),
        hash
    );
    let mut other_code = code.clone();
    other_code[0] ^= 0x01;
    assert_ne!(
        derive_approval_code_hash(&crypto, &org_a(), &pk_a(), &other_code),
        hash
    );
}
