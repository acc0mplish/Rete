//! Identity schema, registration-proof verification and server-side
//! authentication interfaces (PRD-3 9장, G5).
//!
//! This module freezes the pure, IO-free part of the identity model:
//!
//! * typed 16-byte identifiers and their SHA-256 derivations
//!   ([`OrgId`], [`DeviceId`], [`GroupId`], [`KeyId`], [`RevocationId`]);
//! * the canonical CBOR registration proof (`[org, device, public key, role,
//!   issued, expires, revocation id, approval code hash, groups, signature]`)
//!   and its `airhand-register-v1` signing input;
//! * group membership derived only from an organization-signed registration
//!   proof — self-claimed group lists cannot be passed to the membership or
//!   server-authentication API at the type level;
//! * organization-key pinning (TOFU is forbidden), revocation-list freshness
//!   and rollback checks, clone detection and server-side device
//!   authentication interfaces.
//!
//! Cryptography stays behind [`IdentityCrypto`]. The core assembles the exact
//! bytes to verify and interprets the port's verdict; it never links a hash or
//! Ed25519 crate (`scripts/check-deps.py` keeps the allowlist empty). Fixture
//! implementations live in `tests/common`.
//!
//! The registration/issuance server is deliberately not implemented here
//! (PRD-3 16장: M1 and beyond remain fixture-based).

mod cbor;
mod crypto;
mod ids;
mod proof;
mod trust;

pub use crypto::{AdminApprovalChannel, IdentityCrypto, RotationChainVerifier};
pub use ids::{
    ApprovalCodeHash, DeviceId, GROUP_ID_DOMAIN, GroupId, KeyId, OrgId, PublicKey,
    REGISTER_SIGNATURE_DOMAIN, REVOCATION_SIGNATURE_DOMAIN, RevocationId, Signature,
    derive_approval_code_hash, derive_device_id, derive_group_id, derive_key_id,
};
pub use proof::{
    DeviceRole, GroupMembership, RegistrationProof, RegistrationVerifyContext,
    VerifiedRegistration, group_membership, verify_registration_proof,
    verify_registration_proof_cbor,
};
pub use trust::{
    ActiveKeyUse, AuthenticatedServerDevice, CloneVerdict, DeviceAuthenticator, OrgPin,
    REQUEST_CLOCK_SKEW_SECS, REQUEST_NONCE_WINDOW_SECS, REVOCATION_MAX_STALE_SECS, ReplayRejection,
    RevocationList, ServerAuthContext, SessionId, accept_revocation_list,
    authenticate_server_device, check_request_freshness, detect_clone, evaluate_revocation,
    pin_org_key_from_admin_channel, rotate_org_pin, verify_revocation_list,
};

/// Failures of identity parsing, proof verification and trust decisions.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum IdentityError {
    /// The registration proof or revocation list is not canonical CBOR, or has
    /// the wrong shape or field sizes.
    InvalidEncoding,
    /// The role byte was not one of `0=host`, `1=controller`, `2=both`.
    InvalidRole(u8),
    /// No organization key was pinned. Trust-on-first-use is forbidden: an
    /// administrator must pin the key through [`AdminApprovalChannel`].
    TofuForbidden,
    /// The registration proof's organization does not match the pinned
    /// organization.
    PinOrgMismatch,
    /// The proof's device ID is not the first 16 bytes of
    /// SHA-256(device public key).
    DeviceIdMismatch,
    /// The organization signature over the registration proof did not verify.
    InvalidSignature,
    /// The proof's `issued` value is later than its `expires` value.
    InvalidValidityWindow,
    /// The verification time is earlier than the proof's `issued` value.
    ProofNotYetValid,
    /// The verification time is later than the proof's `expires` value.
    ProofExpired,
    /// The approval-code hash in the proof does not match the code original the
    /// verifier issued at registration time.
    ApprovalCodeMismatch,
    /// The organization key rotation chain was not signed by the pinned key.
    RotationChainInvalid,
    /// A revocation list's entries are not canonical (sorted byte order,
    /// no duplicates).
    RevocationListNotCanonical,
    /// A revocation list's version is not strictly greater than the last
    /// accepted version.
    RevocationVersionReplay,
    /// A revocation list's `issued` timestamp is in the future.
    RevocationFutureIssued,
}

/// Result of comparing the current time against a revocation list.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RevocationState {
    /// The list is at most 72 hours old. The `revoked` flag says whether the
    /// target identifier is listed.
    Fresh {
        /// Whether the target identifier is revoked.
        revoked: bool,
        /// Age of the list in seconds (`now - issued`).
        age_secs: u64,
    },
    /// The list is older than 72 hours. The device-side policy TTL clause
    /// decides how stale input is applied; the `revoked` flag is still
    /// reported so a listed identifier is never resurrected by staleness.
    Stale {
        /// Whether the target identifier is revoked.
        revoked: bool,
        /// Age of the list in seconds (`now - issued`).
        age_secs: u64,
    },
    /// No revocation list is available (never synced).
    Unavailable,
}

/// Failures of the server-side device authentication interface.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ServerAuthError {
    /// The registration proof failed decoding or organization-key verification.
    InvalidProof(IdentityError),
    /// The server has no revocation list; server authentication fails closed.
    RevocationUnavailable,
    /// The revocation list is older than the 72-hour stale limit.
    RevocationStale,
    /// The revocation list failed evaluation (for example, a future issuance
    /// timestamp).
    RevocationInvalid(IdentityError),
    /// The proof's revocation identifier appears in the revocation list.
    Revoked,
    /// The proof's device role cannot satisfy the required role.
    RoleNotPermitted {
        /// Role the server resource required.
        required: DeviceRole,
        /// Role granted by the registration proof.
        granted: DeviceRole,
    },
    /// The same registration key is active in two different sessions. Both
    /// registrations must be stopped and an administrator must re-register.
    CloneDetected {
        /// Device ID whose key is active twice.
        device_id: DeviceId,
        /// The two conflicting sessions (current request first).
        sessions: [SessionId; 2],
    },
}
