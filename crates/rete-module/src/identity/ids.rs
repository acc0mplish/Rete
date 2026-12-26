//! Typed identity identifiers and their frozen derivation rules.
//!
//! * Device ID: first 16 bytes of `SHA-256(registration public key)`.
//! * Key ID: first 16 bytes of `SHA-256(public key)` (issuer/key identifiers).
//! * Group ID: first 16 bytes of
//!   `SHA-256("rete-group" || org ID || group name UTF-8)`. The domain prefix
//!   separates the group ID space from the device ID space. The legacy
//!   `airhand-group` domain is kept as [`LEGACY_GROUP_ID_DOMAIN`] for the
//!   one-major compatibility window.
//! * Approval code hash:
//!   `SHA-256(0x00 || org ID || SHA-256(device public key) || approval code)`.

use super::IdentityCrypto;

/// Domain prefix for group ID derivation (`rete-group`).
pub const GROUP_ID_DOMAIN: &[u8] = b"rete-group";

/// Legacy pre-rename group ID derivation domain (`airhand-group`), kept
/// readable for one major compatibility window.
pub const LEGACY_GROUP_ID_DOMAIN: &[u8] = b"airhand-group";

/// Signature domain for the organization signature over a registration proof.
pub const REGISTER_SIGNATURE_DOMAIN: &str = "rete-register-v1";

/// Legacy pre-rename registration-proof signature domain, still accepted
/// during the one-major compatibility window.
pub const LEGACY_REGISTER_SIGNATURE_DOMAIN: &str = "airhand-register-v1";

/// Signature domain for the M0-09 device-revocation fixture list.
///
/// **M0-09 fixture-local only; not wire-frozen.** This string is not in the
/// PRD-rest-categories.md frozen signature/derivation domain inventory.
/// PRD-3 9장 freezes device revocation as a server-distributed list but does
/// not freeze its wire format or domain. M0-08 and M1 (and later milestones)
/// must not adopt or emit this domain on the wire without first freezing a
/// domain in the PRD; treat it as a test-fixture constant kept disjoint from
/// the PRD-1 6장 remote-approval admin-key revocation list domain
/// [`REMOTE_APPROVAL_REVOCATION_DOMAIN`].
pub const DEVICE_REVOCATION_SIGNATURE_DOMAIN: &str = "rete-device-revocation-v1";

/// Legacy pre-rename device-revocation fixture signature domain, still
/// accepted during the one-major compatibility window.
pub const LEGACY_DEVICE_REVOCATION_SIGNATURE_DOMAIN: &str = "airhand-device-revocation-v1";

/// PRD-1 6장 remote-approval revocation-list domain (admin-key revocation,
/// owned by the M1 remote-approval channel). M0-09 never uses this domain for
/// device revocation; it is exported so cross-context rejection is testable.
pub const REMOTE_APPROVAL_REVOCATION_DOMAIN: &str = "rete-revocation-v1";

/// Legacy pre-rename remote-approval revocation-list domain, still accepted
/// by approval verification during the one-major compatibility window.
pub const LEGACY_REMOTE_APPROVAL_REVOCATION_DOMAIN: &str = "airhand-revocation-v1";

macro_rules! id_type {
    ($(#[$meta:meta])* $name:ident, $len:expr) => {
        $(#[$meta])*
        #[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
        pub struct $name([u8; $len]);

        impl $name {
            /// Creates the identifier from its raw bytes.
            pub const fn from_bytes(bytes: [u8; $len]) -> Self {
                Self(bytes)
            }

            /// Returns the raw bytes of the identifier.
            pub const fn as_bytes(&self) -> &[u8; $len] {
                &self.0
            }

            /// Consumes the identifier and returns its raw bytes.
            pub const fn into_bytes(self) -> [u8; $len] {
                self.0
            }
        }

        impl core::fmt::Debug for $name {
            fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
                write!(f, concat!(stringify!($name), "(0x"))?;
                for byte in self.0 {
                    write!(f, "{byte:02x}")?;
                }
                write!(f, ")")
            }
        }
    };
}

id_type!(
    /// Organization identifier (16 bytes).
    OrgId,
    16
);
id_type!(
    /// Device identifier: first 16 bytes of SHA-256(registration public key).
    DeviceId,
    16
);
id_type!(
    /// Group identifier: first 16 bytes of
    /// SHA-256("rete-group" || org ID || group name UTF-8).
    GroupId,
    16
);
id_type!(
    /// Key identifier: first 16 bytes of SHA-256(public key).
    KeyId,
    16
);
id_type!(
    /// Revocation identifier carried by a registration proof (16 bytes).
    RevocationId,
    16
);
id_type!(
    /// Approval-code hash carried by a registration proof (32 bytes).
    ApprovalCodeHash,
    32
);
id_type!(
    /// Public key (Ed25519, 32 bytes) for an organization, device or admin key.
    PublicKey,
    32
);
id_type!(
    /// Ed25519 signature (64 bytes).
    Signature,
    64
);

fn first_16(digest: &[u8; 32]) -> [u8; 16] {
    let mut out = [0u8; 16];
    out.copy_from_slice(&digest[..16]);
    out
}

/// Derives the device ID: first 16 bytes of SHA-256(registration public key).
pub fn derive_device_id(
    crypto: &impl IdentityCrypto,
    registration_public_key: &PublicKey,
) -> DeviceId {
    DeviceId::from_bytes(first_16(&crypto.sha256(registration_public_key.as_bytes())))
}

/// Derives a key ID: first 16 bytes of SHA-256(public key).
pub fn derive_key_id(crypto: &impl IdentityCrypto, public_key: &PublicKey) -> KeyId {
    KeyId::from_bytes(first_16(&crypto.sha256(public_key.as_bytes())))
}

/// Derives a group ID: first 16 bytes of
/// SHA-256("rete-group" || org ID || group name UTF-8).
///
/// The group ID space is separated from the device ID space by the
/// `rete-group` domain prefix and by the distinct [`GroupId`] and
/// [`DeviceId`] types.
pub fn derive_group_id(crypto: &impl IdentityCrypto, org_id: &OrgId, group_name: &str) -> GroupId {
    derive_group_id_with_domain(crypto, org_id, group_name, GROUP_ID_DOMAIN)
}

/// Derives a group ID with the legacy `airhand-group` domain.
///
/// Kept for one-major compatibility with identifiers derived before the rename
/// gate; new derivations use [`derive_group_id`].
pub fn derive_legacy_group_id(
    crypto: &impl IdentityCrypto,
    org_id: &OrgId,
    group_name: &str,
) -> GroupId {
    derive_group_id_with_domain(crypto, org_id, group_name, LEGACY_GROUP_ID_DOMAIN)
}

fn derive_group_id_with_domain(
    crypto: &impl IdentityCrypto,
    org_id: &OrgId,
    group_name: &str,
    domain: &[u8],
) -> GroupId {
    let name = group_name.as_bytes();
    let mut input = Vec::with_capacity(domain.len() + org_id.as_bytes().len() + name.len());
    input.extend_from_slice(domain);
    input.extend_from_slice(org_id.as_bytes());
    input.extend_from_slice(name);
    GroupId::from_bytes(first_16(&crypto.sha256(&input)))
}

/// Derives the approval-code hash:
/// `SHA-256(0x00 || org ID || SHA-256(device public key) || approval code)`.
///
/// The device public-key hash is the full 32-byte SHA-256 digest (the device ID
/// is its first 16 bytes). The verifier compares this against the code
/// original it issued at registration time; after registration the code
/// original is discarded and the hash alone is not an oracle.
pub fn derive_approval_code_hash(
    crypto: &impl IdentityCrypto,
    org_id: &OrgId,
    registration_public_key: &PublicKey,
    approval_code: &[u8],
) -> ApprovalCodeHash {
    let key_hash = crypto.sha256(registration_public_key.as_bytes());
    let mut input =
        Vec::with_capacity(1 + org_id.as_bytes().len() + key_hash.len() + approval_code.len());
    input.push(0x00);
    input.extend_from_slice(org_id.as_bytes());
    input.extend_from_slice(&key_hash);
    input.extend_from_slice(approval_code);
    ApprovalCodeHash::from_bytes(crypto.sha256(&input))
}

/// Builds the common signature input from PRD-1 6장 / PRD-3 9장:
/// `domain || 0x00 || u32 BE (payload length) || payload`.
pub(crate) fn signature_input(domain: &str, payload: &[u8]) -> Vec<u8> {
    let length = u32::try_from(payload.len()).expect("identity payload always fits in u32");
    let mut out = Vec::with_capacity(domain.len() + 1 + 4 + payload.len());
    out.extend_from_slice(domain.as_bytes());
    out.push(0x00);
    out.extend_from_slice(&length.to_be_bytes());
    out.extend_from_slice(payload);
    out
}
