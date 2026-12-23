//! Test fixtures for the identity module.
//!
//! The SHA-256 implementation below is an independent test-only implementation
//! (validated against NIST vectors) so the ID derivation vectors are checked
//! against real SHA-256 digests without adding a dependency to the pure core.
//! The signature verifier is a deterministic fixture that stands in for the
//! Ed25519 adapter port. M0-09 tests exercise only the pure port contract;
//! real Ed25519 verification is an adapter responsibility and is not covered
//! by these tests.

#![allow(dead_code)]

use airhand_module::identity::{
    AdminApprovalChannel, AdminRotationConfirmation, ApprovalCodeHash, DeviceId, GroupId,
    IdentityCrypto, OrgId, OrgPin, PublicKey, RegistrationProof, RevocationId,
    RotationChainVerifier, Signature, derive_key_id, pin_org_key_from_admin_channel,
};

// --- Independent SHA-256 (FIPS 180-4) ---------------------------------------

const K: [u32; 64] = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

pub fn sha256(data: &[u8]) -> [u8; 32] {
    let mut state: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
        0x5be0cd19,
    ];
    let bit_len = (data.len() as u64).wrapping_mul(8);
    let mut message = data.to_vec();
    message.push(0x80);
    while message.len() % 64 != 56 {
        message.push(0);
    }
    message.extend_from_slice(&bit_len.to_be_bytes());

    for chunk in message.chunks_exact(64) {
        let mut w = [0u32; 64];
        for (index, word) in chunk.chunks_exact(4).enumerate() {
            w[index] = u32::from_be_bytes([word[0], word[1], word[2], word[3]]);
        }
        for index in 16..64 {
            let s0 = w[index - 15].rotate_right(7)
                ^ w[index - 15].rotate_right(18)
                ^ (w[index - 15] >> 3);
            let s1 = w[index - 2].rotate_right(17)
                ^ w[index - 2].rotate_right(19)
                ^ (w[index - 2] >> 10);
            w[index] = w[index - 16]
                .wrapping_add(s0)
                .wrapping_add(w[index - 7])
                .wrapping_add(s1);
        }
        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut h] = state;
        for index in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = h
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(K[index])
                .wrapping_add(w[index]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);
            h = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }
        let deltas = [a, b, c, d, e, f, g, h];
        for (slot, delta) in state.iter_mut().zip(deltas) {
            *slot = slot.wrapping_add(delta);
        }
    }

    let mut out = [0u8; 32];
    for (index, word) in state.iter().enumerate() {
        out[index * 4..index * 4 + 4].copy_from_slice(&word.to_be_bytes());
    }
    out
}

// --- Hex helpers ------------------------------------------------------------

pub fn hex_encode(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push_str(&format!("{byte:02x}"));
    }
    out
}

pub fn hex_to_vec(hex: &str) -> Vec<u8> {
    assert!(hex.len() % 2 == 0, "hex string must have even length");
    (0..hex.len())
        .step_by(2)
        .map(|index| u8::from_str_radix(&hex[index..index + 2], 16).unwrap())
        .collect()
}

pub fn hex_to_array<const N: usize>(hex: &str) -> [u8; N] {
    let bytes = hex_to_vec(hex);
    assert_eq!(bytes.len(), N, "expected {N} bytes");
    let mut out = [0u8; N];
    out.copy_from_slice(&bytes);
    out
}

// --- Fixture crypto and signature scheme ------------------------------------

/// Deterministic fixture signature: two SHA-256 blocks over the public key,
/// message and a trailing domain byte. Only tests use this; the real Ed25519
/// verifier sits behind `IdentityCrypto`.
pub fn fixture_sign(public_key: &PublicKey, message: &[u8]) -> Signature {
    let capacity = public_key.as_bytes().len() + message.len() + 24;
    let mut first_input = Vec::with_capacity(capacity);
    first_input.extend_from_slice(b"fixture-ed25519-a:");
    first_input.extend_from_slice(public_key.as_bytes());
    first_input.extend_from_slice(message);
    let mut second_input = Vec::with_capacity(capacity);
    second_input.extend_from_slice(b"fixture-ed25519-b:");
    second_input.extend_from_slice(public_key.as_bytes());
    second_input.extend_from_slice(message);
    let first = sha256(&first_input);
    let second = sha256(&second_input);
    let mut signature = [0u8; 64];
    signature[..32].copy_from_slice(&first);
    signature[32..].copy_from_slice(&second);
    Signature::from_bytes(signature)
}

pub struct FixtureCrypto;

impl IdentityCrypto for FixtureCrypto {
    fn sha256(&self, input: &[u8]) -> [u8; 32] {
        sha256(input)
    }

    fn verify_ed25519(
        &self,
        public_key: &PublicKey,
        message: &[u8],
        signature: &Signature,
    ) -> bool {
        fixture_sign(public_key, message) == *signature
    }
}

pub struct TestApprovalChannel {
    pub approved: Option<(OrgId, PublicKey)>,
}

impl AdminApprovalChannel for TestApprovalChannel {
    fn approved_org_key(&self) -> Option<(OrgId, PublicKey)> {
        self.approved
    }
}

pub fn pin_for(org_id: OrgId, public_key: PublicKey) -> OrgPin {
    pin_org_key_from_admin_channel(
        &FixtureCrypto,
        &TestApprovalChannel {
            approved: Some((org_id, public_key)),
        },
    )
    .expect("admin approval channel provides a key")
}

pub struct TestRotationVerifier {
    pub expected_pinned: PublicKey,
    pub expected_new: PublicKey,
    pub valid: bool,
}

impl RotationChainVerifier for TestRotationVerifier {
    fn verify_org_key_rotation(
        &self,
        _org_id: &OrgId,
        pinned_key: &PublicKey,
        new_key: &PublicKey,
        evidence: &[u8],
    ) -> bool {
        self.valid
            && *pinned_key == self.expected_pinned
            && *new_key == self.expected_new
            && evidence == b"old-key-signed-chain"
    }
}

pub struct TestRotationConfirmation {
    pub confirmed: bool,
    pub expected_org: OrgId,
    pub expected_new: PublicKey,
}

impl AdminRotationConfirmation for TestRotationConfirmation {
    fn confirm_org_key_rotation(&self, org_id: &OrgId, new_key: &PublicKey) -> bool {
        self.confirmed && *org_id == self.expected_org && *new_key == self.expected_new
    }
}

// --- Fixed fixtures ---------------------------------------------------------

pub const ORG_A_HEX: &str = "00112233445566778899aabbccddeeff";
pub const ORG_B_HEX: &str = "ffeeddccbbaa99887766554433221100";
pub const PK_A_HEX: &str = "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f";
pub const PK_B_HEX: &str = "a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1";
pub const DEV_A_HEX: &str = "630dcd2966c4336691125448bbb25b4f";
pub const DEV_B_HEX: &str = "52fe6094743bfd4f9be4321d98adc7e2";
pub const GROUP_A_ENG_HEX: &str = "3623f8a1aa511176bf08fb1c532cc3d9";
pub const GROUP_A_OPS_HEX: &str = "69997935b421d8ee62e02473eaf5c2fd";
pub const GROUP_B_ENG_HEX: &str = "c2414350017c937b32c1a099528fb04e";
pub const APPROVAL_HASH_A_HEX: &str =
    "61f4ceeec645b103a3b1a42fdb0d2ff772c76b36d38afca7319348e0490da137";
pub const REVOCATION_ID_A_HEX: &str = "aabbccddeeff00112233445566778899";
pub const REVOCATION_ID_B_HEX: &str = "0102030405060708090a0b0c0d0e0f10";
pub const APPROVAL_CODE_HEX: &str = "000102030405060708090a0b0c0d0e0f";

pub const ISSUED_AT: u64 = 1_700_000_000;
pub const EXPIRES_AT: u64 = 1_700_086_400;
pub const NOW: u64 = 1_700_000_100;

pub fn org_a() -> OrgId {
    OrgId::from_bytes(hex_to_array(ORG_A_HEX))
}
pub fn org_b() -> OrgId {
    OrgId::from_bytes(hex_to_array(ORG_B_HEX))
}
pub fn pk_a() -> PublicKey {
    PublicKey::from_bytes(hex_to_array(PK_A_HEX))
}
pub fn pk_b() -> PublicKey {
    PublicKey::from_bytes(hex_to_array(PK_B_HEX))
}
pub fn pk_c() -> PublicKey {
    PublicKey::from_bytes(hex_to_array::<32>(&"c3".repeat(32)))
}
pub fn dev_a() -> DeviceId {
    DeviceId::from_bytes(hex_to_array(DEV_A_HEX))
}
pub fn group_a_eng() -> GroupId {
    GroupId::from_bytes(hex_to_array(GROUP_A_ENG_HEX))
}
pub fn group_a_ops() -> GroupId {
    GroupId::from_bytes(hex_to_array(GROUP_A_OPS_HEX))
}
pub fn group_b_eng() -> GroupId {
    GroupId::from_bytes(hex_to_array(GROUP_B_ENG_HEX))
}
pub fn revocation_id_a() -> RevocationId {
    RevocationId::from_bytes(hex_to_array(REVOCATION_ID_A_HEX))
}
pub fn revocation_id_b() -> RevocationId {
    RevocationId::from_bytes(hex_to_array(REVOCATION_ID_B_HEX))
}
pub fn approval_hash_a() -> ApprovalCodeHash {
    ApprovalCodeHash::from_bytes(hex_to_array(APPROVAL_HASH_A_HEX))
}
pub fn approval_code_a() -> Vec<u8> {
    hex_to_vec(APPROVAL_CODE_HEX)
}

/// Builds the unsigned fixture proof body (signature placeholder), used to
/// compute the signing input.
pub fn unsigned_fixture_proof() -> RegistrationProof {
    RegistrationProof::new(
        org_a(),
        dev_a(),
        pk_a(),
        airhand_module::identity::DeviceRole::Both,
        ISSUED_AT,
        EXPIRES_AT,
        revocation_id_a(),
        approval_hash_a(),
        vec![group_a_eng(), group_a_ops()],
        Signature::from_bytes([0u8; 64]),
    )
}

/// Signs the fixture proof with `org_key` through the fixture signature port.
pub fn signed_fixture_proof(org_key: &PublicKey) -> RegistrationProof {
    let unsigned = unsigned_fixture_proof();
    let signature = fixture_sign(org_key, &unsigned.signing_input());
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
        signature,
    )
}

pub fn org_key_id(org_key: &PublicKey) -> airhand_module::identity::KeyId {
    derive_key_id(&FixtureCrypto, org_key)
}
