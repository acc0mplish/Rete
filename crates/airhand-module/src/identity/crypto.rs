//! Cryptography and administrator-channel ports for the pure identity core.
//!
//! The core never links SHA-256 or Ed25519. Adapters outside `airhand-module`
//! implement these ports; tests use fixture implementations.

use super::{OrgId, PublicKey, Signature};

/// Pure cryptography port used by identity derivation and proof verification.
pub trait IdentityCrypto {
    /// Returns SHA-256 of `input`.
    fn sha256(&self, input: &[u8]) -> [u8; 32];

    /// Verifies an Ed25519 signature over `message` under `public_key`.
    fn verify_ed25519(&self, public_key: &PublicKey, message: &[u8], signature: &Signature)
    -> bool;
}

/// Port for the separate administrator approval channel that pins an
/// organization public key at registration time (PRD-3 9장).
///
/// Implementations represent the administrator app / approval channel. The
/// core never pins a key on first contact: when the channel has no explicit
/// approval, [`super::pin_org_key_from_admin_channel`] returns
/// [`super::IdentityError::TofuForbidden`].
pub trait AdminApprovalChannel {
    /// Returns the organization ID and public key explicitly approved by an
    /// administrator, or `None` when no approval exists.
    fn approved_org_key(&self) -> Option<(OrgId, PublicKey)>;
}

/// Port for verifying an organization-key rotation chain.
///
/// PRD-3 9장 allows pin rotation only when the previously pinned organization
/// key signs the new key; a broken chain requires administrator re-registration.
/// The rotation wire format is not frozen by M0-09, so the core treats the
/// chain bytes as opaque and delegates verification to this port.
pub trait RotationChainVerifier {
    /// Returns `true` only when `evidence` carries a valid chain signed by
    /// `pinned_key` approving `new_key` for `org_id`.
    fn verify_org_key_rotation(
        &self,
        org_id: &OrgId,
        pinned_key: &PublicKey,
        new_key: &PublicKey,
        evidence: &[u8],
    ) -> bool;
}
