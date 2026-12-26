//! Trust-anchor pinning, revocation freshness/rollback, clone and replay
//! decisions, and the server-side device authentication interface.
//!
//! All functions are pure: adapters supply pinned keys, revocation lists,
//! active key uses and current time; this module returns decisions.

use super::cbor::{Decoder, Encoder};
use super::crypto::{
    AdminApprovalChannel, AdminRotationConfirmation, IdentityCrypto, RotationChainVerifier,
};
use super::ids::{
    DEVICE_REVOCATION_SIGNATURE_DOMAIN, DeviceId, KeyId, LEGACY_DEVICE_REVOCATION_SIGNATURE_DOMAIN,
    OrgId, PublicKey, RevocationId, Signature, derive_key_id, signature_input,
};
use super::proof::{
    DeviceRole, GroupMembership, RegistrationVerifyContext, VerifiedRegistration, group_membership,
    verify_registration_proof_cbor,
};
use super::{IdentityError, RevocationState, ServerAuthError};

/// Maximum revocation-list staleness (72 hours, in seconds).
pub const REVOCATION_MAX_STALE_SECS: u64 = 72 * 60 * 60;

/// Clock tolerance for server-side request authentication (30 seconds).
pub const REQUEST_CLOCK_SKEW_SECS: u64 = 30;

/// Server-side nonce storage window (60 seconds).
pub const REQUEST_NONCE_WINDOW_SECS: u64 = 60;

/// Pinned organization trust anchor.
///
/// Established only through [`pin_org_key_from_admin_channel`] (explicit
/// administrator approval) or [`rotate_org_pin`] (old-key-signed rotation
/// chain plus separate administrator-app confirmation). TOFU is forbidden:
/// there is no first-contact auto-pinning path.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct OrgPin {
    org_id: OrgId,
    public_key: PublicKey,
    key_id: KeyId,
}

impl OrgPin {
    /// Pinned organization identifier.
    pub const fn org_id(&self) -> &OrgId {
        &self.org_id
    }

    /// Pinned organization public key.
    pub const fn public_key(&self) -> &PublicKey {
        &self.public_key
    }

    /// Key ID: first 16 bytes of SHA-256(organization public key).
    pub const fn key_id(&self) -> &KeyId {
        &self.key_id
    }
}

/// Pins the organization public key explicitly approved through the separate
/// administrator approval channel.
///
/// Returns [`IdentityError::TofuForbidden`] when the channel has no explicit
/// approval; first contact never establishes trust automatically.
pub fn pin_org_key_from_admin_channel(
    crypto: &impl IdentityCrypto,
    channel: &impl AdminApprovalChannel,
) -> Result<OrgPin, IdentityError> {
    let (org_id, public_key) = channel
        .approved_org_key()
        .ok_or(IdentityError::TofuForbidden)?;
    Ok(OrgPin {
        org_id,
        public_key,
        key_id: derive_key_id(crypto, &public_key),
    })
}

/// Rotates a pinned organization key when the pinned key signs the new key
/// **and** the administrator app separately confirms the chain replacement.
///
/// PRD-3 9장 requires the separate administrator-app confirmation because a
/// stolen organization key can forge a rotation chain undetectably. A missing
/// confirmation returns
/// [`IdentityError::RotationAdminConfirmationMissing`]; a broken chain returns
/// [`IdentityError::RotationChainInvalid`]; both require administrator
/// re-registration (no recovery path through the rotation channel). `evidence`
/// is opaque to the core; the port verifies that it is signed by
/// `pin.public_key()` and approves `new_public_key`.
pub fn rotate_org_pin(
    crypto: &impl IdentityCrypto,
    pin: &OrgPin,
    new_public_key: &PublicKey,
    evidence: &[u8],
    verifier: &impl RotationChainVerifier,
    admin_confirmation: &impl AdminRotationConfirmation,
) -> Result<OrgPin, IdentityError> {
    if !admin_confirmation.confirm_org_key_rotation(pin.org_id(), new_public_key) {
        return Err(IdentityError::RotationAdminConfirmationMissing);
    }
    if !verifier.verify_org_key_rotation(pin.org_id(), pin.public_key(), new_public_key, evidence) {
        return Err(IdentityError::RotationChainInvalid);
    }
    Ok(OrgPin {
        org_id: pin.org_id,
        public_key: *new_public_key,
        key_id: derive_key_id(crypto, new_public_key),
    })
}

/// M0-09 device-revocation fixture list:
/// `[issued u64, version u64, [revocation ID bstr 16], signature bstr 64]`.
///
/// Ownership: PRD-3 9장 freezes server-distributed revocation but not its wire
/// format or domain. This fixture format is **M0-09-local and not
/// wire-frozen**; [`DEVICE_REVOCATION_SIGNATURE_DOMAIN`]
/// (`rete-device-revocation-v1`) is not in the PRD-rest frozen domain
/// inventory and M0-08/M1 must not use it on the wire without a PRD freeze.
/// It is deliberately separate from the PRD-1 6장 remote-approval admin-key
/// revocation list (`rete-revocation-v1`, owned by M1). The four-element
/// shape is similar, but signatures never cross-verify because the signed
/// domain differs.
///
/// Entries are canonical when sorted in byte order with duplicates removed;
/// decoding rejects non-canonical order or duplicates.
///
/// This type is an unverified wire value. All decisions accept only
/// [`VerifiedDeviceRevocationList`], produced by
/// [`accept_device_revocation_list`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeviceRevocationList {
    issued_at: u64,
    version: u64,
    entries: Vec<RevocationId>,
    signature: Signature,
}

impl DeviceRevocationList {
    /// Builds a list, sorting and deduplicating entries into canonical order.
    pub fn new(
        issued_at: u64,
        version: u64,
        mut entries: Vec<RevocationId>,
        signature: Signature,
    ) -> Self {
        entries.sort_unstable();
        entries.dedup();
        Self {
            issued_at,
            version,
            entries,
            signature,
        }
    }

    /// List issuance time (Unix seconds). Staleness is measured from this.
    pub const fn issued_at(&self) -> u64 {
        self.issued_at
    }

    /// Monotonic list version.
    pub const fn version(&self) -> u64 {
        self.version
    }

    /// Canonical sorted revocation identifiers.
    pub fn entries(&self) -> &[RevocationId] {
        &self.entries
    }

    /// Organization signature over the canonical list body.
    pub const fn signature(&self) -> &Signature {
        &self.signature
    }

    fn encode_body(&self, encoder: &mut Encoder) {
        encoder.array(3);
        encoder.uint(self.issued_at);
        encoder.uint(self.version);
        encoder.array(self.entries.len());
        for entry in &self.entries {
            encoder.bytes(entry.as_bytes());
        }
    }

    /// Returns the exact bytes the organization key signs: domain
    /// `rete-device-revocation-v1` (M0-09 device-revocation fixture domain,
    /// not the PRD-1 remote-approval `rete-revocation-v1` domain), `0x00`,
    /// u32 BE length, and the canonical CBOR array `[issued, version, [ids]]`.
    pub fn signing_input(&self) -> Vec<u8> {
        self.signing_input_with_domain(DEVICE_REVOCATION_SIGNATURE_DOMAIN)
    }

    /// Returns the exact signing input using an explicit domain string.
    ///
    /// New signatures use [`DEVICE_REVOCATION_SIGNATURE_DOMAIN`]; this helper
    /// lets callers and compatibility tests construct the legacy
    /// `airhand-device-revocation-v1` input accepted for one major.
    pub fn signing_input_with_domain(&self, domain: &str) -> Vec<u8> {
        let mut encoder = Encoder::new();
        self.encode_body(&mut encoder);
        signature_input(domain, &encoder.into_bytes())
    }

    /// Encodes the full four-element list as canonical CBOR.
    pub fn to_cbor(&self) -> Vec<u8> {
        let mut encoder = Encoder::new();
        encoder.array(4);
        encoder.uint(self.issued_at);
        encoder.uint(self.version);
        encoder.array(self.entries.len());
        for entry in &self.entries {
            encoder.bytes(entry.as_bytes());
        }
        encoder.bytes(self.signature.as_bytes());
        encoder.into_bytes()
    }

    /// Decodes a revocation list from canonical CBOR. Rejects non-canonical
    /// integers/lengths, trailing bytes, wrong arity/sizes, and entry lists
    /// that are unsorted or contain duplicates.
    pub fn from_cbor(bytes: &[u8]) -> Result<Self, IdentityError> {
        let mut decoder = Decoder::new(bytes);
        decoder.array(4)?;
        let issued_at = decoder.uint()?;
        let version = decoder.uint()?;
        let count = decoder.array_len()?;
        let mut entries = Vec::new();
        for _ in 0..count {
            entries.push(RevocationId::from_bytes(decoder.bytes_exact::<16>()?));
        }
        if entries.windows(2).any(|pair| pair[0] >= pair[1]) {
            return Err(IdentityError::RevocationListNotCanonical);
        }
        let signature = Signature::from_bytes(decoder.bytes_exact::<64>()?);
        decoder.finish()?;
        Ok(Self {
            issued_at,
            version,
            entries,
            signature,
        })
    }
}

/// Verifies the device-organization signature over a device revocation list.
///
/// The list is signed under the M0-09 device-revocation domain
/// (`rete-device-revocation-v1`; legacy `airhand-device-revocation-v1` is
/// accepted for one major); a remote-approval list signed under PRD-1
/// `rete-revocation-v1` fails here.
pub fn verify_device_revocation_list(
    crypto: &impl IdentityCrypto,
    list: &DeviceRevocationList,
    org_public_key: &PublicKey,
) -> Result<(), IdentityError> {
    let primary = list.signing_input();
    let legacy = list.signing_input_with_domain(LEGACY_DEVICE_REVOCATION_SIGNATURE_DOMAIN);
    if crypto.verify_ed25519(org_public_key, &primary, list.signature())
        || crypto.verify_ed25519(org_public_key, &legacy, list.signature())
    {
        Ok(())
    } else {
        Err(IdentityError::InvalidSignature)
    }
}

/// Device revocation list verified under a pinned organization key.
///
/// Constructed only by [`accept_device_revocation_list`]; fields are private
/// and there is no other constructor. All revocation decisions and
/// [`ServerAuthContext`] take this type, so a forged or unverified wire list
/// cannot enter a decision at the type level.
///
/// ```compile_fail
/// use rete_module::identity::{
///     DeviceRevocationList, ServerAuthContext, SessionId, Signature,
/// };
///
/// let forged = DeviceRevocationList::new(0, 1, Vec::new(), Signature::from_bytes([0; 64]));
/// let session = SessionId::from_bytes([0; 16]);
/// let _context = ServerAuthContext {
///     now: 0,
///     pin: None,
///     revocation: Some(&forged),
///     active_key_uses: &[],
///     current_session: &session,
///     required_role: None,
/// };
/// ```
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedDeviceRevocationList {
    list: DeviceRevocationList,
    org_public_key: PublicKey,
    org_key_id: KeyId,
}

impl VerifiedDeviceRevocationList {
    /// Underlying device revocation list.
    pub const fn list(&self) -> &DeviceRevocationList {
        &self.list
    }

    /// List issuance time (Unix seconds). Staleness is measured from this.
    pub const fn issued_at(&self) -> u64 {
        self.list.issued_at()
    }

    /// Monotonic list version.
    pub const fn version(&self) -> u64 {
        self.list.version()
    }

    /// Canonical sorted revocation identifiers.
    pub fn entries(&self) -> &[RevocationId] {
        self.list.entries()
    }

    /// Organization signature that was verified.
    pub const fn signature(&self) -> &Signature {
        self.list.signature()
    }

    /// Organization public key that verified this list.
    pub const fn org_public_key(&self) -> &PublicKey {
        &self.org_public_key
    }

    /// Organization key ID that verified this list.
    pub const fn org_key_id(&self) -> &KeyId {
        &self.org_key_id
    }
}

/// Verifies a newly received device revocation list against the pinned
/// organization key and consumes its version.
///
/// Rejects a list signed under another key or domain (including a PRD-1
/// remote-approval list), a future issuance time, and a list whose version is
/// not strictly greater than `last_version` (replay of an older or duplicate
/// list). Returns a [`VerifiedDeviceRevocationList`] bound to `pin`; only this
/// function constructs that type.
pub fn accept_device_revocation_list(
    crypto: &impl IdentityCrypto,
    list: DeviceRevocationList,
    pin: &OrgPin,
    last_version: Option<u64>,
    now: u64,
) -> Result<VerifiedDeviceRevocationList, IdentityError> {
    verify_device_revocation_list(crypto, &list, pin.public_key())?;
    if now < list.issued_at() {
        return Err(IdentityError::RevocationFutureIssued);
    }
    if let Some(last) = last_version {
        if list.version() <= last {
            return Err(IdentityError::RevocationVersionReplay);
        }
    }
    Ok(VerifiedDeviceRevocationList {
        list,
        org_public_key: *pin.public_key(),
        org_key_id: *pin.key_id(),
    })
}

/// Evaluates a verified device revocation list at `now` for `target`.
///
/// * `None` yields [`RevocationState::Unavailable`].
/// * A future `issued` timestamp is rejected.
/// * Age is `now - issued`; age greater than 72 hours is stale, exactly 72
///   hours is still fresh.
pub fn evaluate_revocation(
    list: Option<&VerifiedDeviceRevocationList>,
    now: u64,
    target: &RevocationId,
) -> Result<RevocationState, IdentityError> {
    let Some(list) = list else {
        return Ok(RevocationState::Unavailable);
    };
    if now < list.issued_at() {
        return Err(IdentityError::RevocationFutureIssued);
    }
    let age_secs = now - list.issued_at();
    let revoked = list.entries().contains(target);
    if age_secs > REVOCATION_MAX_STALE_SECS {
        Ok(RevocationState::Stale { revoked, age_secs })
    } else {
        Ok(RevocationState::Fresh { revoked, age_secs })
    }
}

/// Session identifier (16 bytes) used for simultaneous key-use tracking.
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct SessionId([u8; 16]);

impl SessionId {
    /// Creates a session identifier from raw bytes.
    pub const fn from_bytes(bytes: [u8; 16]) -> Self {
        Self(bytes)
    }

    /// Returns the raw bytes.
    pub const fn as_bytes(&self) -> &[u8; 16] {
        &self.0
    }
}

impl core::fmt::Debug for SessionId {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        write!(f, "SessionId(0x")?;
        for byte in self.0 {
            write!(f, "{byte:02x}")?;
        }
        write!(f, ")")
    }
}

/// An active use of a device registration key observed by the server.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ActiveKeyUse {
    device_id: DeviceId,
    session_id: SessionId,
}

impl ActiveKeyUse {
    /// Records an active session using `device_id`.
    pub const fn new(device_id: DeviceId, session_id: SessionId) -> Self {
        Self {
            device_id,
            session_id,
        }
    }

    /// Device ID whose registration key is in use.
    pub const fn device_id(&self) -> &DeviceId {
        &self.device_id
    }

    /// Session using the key.
    pub const fn session_id(&self) -> &SessionId {
        &self.session_id
    }
}

/// Clone-detection verdict for simultaneous registration-key use.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CloneVerdict {
    /// No other session uses this device ID.
    Unique,
    /// The current session already holds this device ID (idempotent refresh).
    SameSession,
    /// The same registration key is active in another session. Both sessions
    /// must be stopped and an administrator must re-register the device.
    CloneDetected {
        /// Device ID whose key is active in two devices.
        device_id: DeviceId,
        /// Conflicting sessions: current request first, then the other session.
        sessions: [SessionId; 2],
    },
}

/// Detects simultaneous use of the same registration key in two sessions.
///
/// Clone detection requires server contact (PRD-3 9장); offline and
/// self-hosted deployments cannot detect clones.
pub fn detect_clone(
    device_id: &DeviceId,
    current_session: &SessionId,
    active_uses: &[ActiveKeyUse],
) -> CloneVerdict {
    let mut same_session = false;
    let mut other_session = None;
    for active in active_uses {
        if active.device_id() != device_id {
            continue;
        }
        if active.session_id() == current_session {
            same_session = true;
        } else if other_session.is_none() {
            other_session = Some(*active.session_id());
        }
    }
    if let Some(other) = other_session {
        CloneVerdict::CloneDetected {
            device_id: *device_id,
            sessions: [*current_session, other],
        }
    } else if same_session {
        CloneVerdict::SameSession
    } else {
        CloneVerdict::Unique
    }
}

/// Reason a server-side request fails replay/freshness checks.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReplayRejection {
    /// The nonce was already seen inside the 60-second window.
    NonceReused,
    /// The request timestamp is older than `now - 30s`.
    TimestampTooOld,
    /// The request timestamp is later than `now + 30s`.
    TimestampInFuture,
}

/// Checks request freshness and nonce reuse for server-side authentication.
///
/// The timestamp must be within ±30 seconds of `now`; the nonce must not have
/// been seen inside the 60-second storage window (`REQUEST_NONCE_WINDOW_SECS`).
pub fn check_request_freshness(
    now: u64,
    timestamp: u64,
    nonce_seen: bool,
) -> Result<(), ReplayRejection> {
    if nonce_seen {
        return Err(ReplayRejection::NonceReused);
    }
    if timestamp > now {
        if timestamp - now > REQUEST_CLOCK_SKEW_SECS {
            return Err(ReplayRejection::TimestampInFuture);
        }
    } else if now - timestamp > REQUEST_CLOCK_SKEW_SECS {
        return Err(ReplayRejection::TimestampTooOld);
    }
    Ok(())
}

/// Inputs to the server-side device authentication decision.
#[derive(Debug, Clone, Copy)]
pub struct ServerAuthContext<'a> {
    /// Current UNIX time in seconds.
    pub now: u64,
    /// Pinned organization trust anchor. `None` is rejected as TOFU.
    pub pin: Option<&'a OrgPin>,
    /// Signature-verified device revocation list bound to the pinned
    /// organization key. `None` fails closed; a list verified under another
    /// organization key is rejected.
    pub revocation: Option<&'a VerifiedDeviceRevocationList>,
    /// Active key uses observed by the server for clone detection.
    pub active_key_uses: &'a [ActiveKeyUse],
    /// Session presenting this request.
    pub current_session: &'a SessionId,
    /// Role required by the server resource, if any.
    pub required_role: Option<DeviceRole>,
}

/// Device authenticated by the server from a registration proof.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AuthenticatedServerDevice {
    registration: VerifiedRegistration,
    revocation_age_secs: u64,
}

impl AuthenticatedServerDevice {
    /// Verified registration proof.
    pub const fn registration(&self) -> &VerifiedRegistration {
        &self.registration
    }

    /// Authenticated device ID.
    pub const fn device_id(&self) -> &DeviceId {
        self.registration.device_id()
    }

    /// Organization-signed device role.
    pub const fn role(&self) -> DeviceRole {
        self.registration.role()
    }

    /// Organization-guaranteed group membership.
    pub fn group_membership(&self) -> GroupMembership<'_> {
        group_membership(&self.registration)
    }

    /// Age in seconds of the revocation list used for this decision.
    pub const fn revocation_age_secs(&self) -> u64 {
        self.revocation_age_secs
    }
}

/// Server-side device authentication port.
///
/// Adapters implementing this trait verify the device's registration proof
/// (PRD-3 10장: server-axis authentication uses the registration proof) and
/// return the authenticated device or a fail-closed rejection.
pub trait DeviceAuthenticator {
    /// Authenticates a device presenting `proof_cbor`.
    fn authenticate(
        &self,
        proof_cbor: &[u8],
        context: &ServerAuthContext<'_>,
    ) -> Result<AuthenticatedServerDevice, ServerAuthError>;
}

/// Pure server-side authentication decision.
///
/// Verifies the registration proof against the pinned organization key and
/// current time, requires the device role, checks that the verified revocation
/// list is bound to the same pinned organization key, checks revocation
/// freshness and membership (fail-closed on missing or stale lists), and
/// rejects clone detection. A clone rejection returns both conflicting
/// sessions so the server can stop both registrations.
pub fn authenticate_server_device(
    crypto: &impl IdentityCrypto,
    proof_cbor: &[u8],
    context: &ServerAuthContext<'_>,
) -> Result<AuthenticatedServerDevice, ServerAuthError> {
    let verify_context = RegistrationVerifyContext {
        now: context.now,
        pin: context.pin,
        expected_approval_code: None,
    };
    let registration = verify_registration_proof_cbor(crypto, proof_cbor, &verify_context)
        .map_err(ServerAuthError::InvalidProof)?;
    let pin = context
        .pin
        .ok_or(ServerAuthError::InvalidProof(IdentityError::TofuForbidden))?;

    if let Some(required) = context.required_role {
        let granted = registration.role();
        if !granted.permits(required) {
            return Err(ServerAuthError::RoleNotPermitted { required, granted });
        }
    }

    let Some(revocation_list) = context.revocation else {
        return Err(ServerAuthError::RevocationUnavailable);
    };
    if revocation_list.org_public_key() != pin.public_key() {
        return Err(ServerAuthError::RevocationOrgMismatch);
    }
    let revocation = evaluate_revocation(
        Some(revocation_list),
        context.now,
        registration.revocation_id(),
    )
    .map_err(ServerAuthError::RevocationInvalid)?;
    let revocation_age_secs = match revocation {
        RevocationState::Unavailable => return Err(ServerAuthError::RevocationUnavailable),
        RevocationState::Fresh { revoked: true, .. }
        | RevocationState::Stale { revoked: true, .. } => return Err(ServerAuthError::Revoked),
        RevocationState::Fresh {
            revoked: false,
            age_secs,
        } => age_secs,
        RevocationState::Stale { revoked: false, .. } => {
            return Err(ServerAuthError::RevocationStale);
        }
    };

    match detect_clone(
        registration.device_id(),
        context.current_session,
        context.active_key_uses,
    ) {
        CloneVerdict::Unique | CloneVerdict::SameSession => {}
        CloneVerdict::CloneDetected {
            device_id,
            sessions,
        } => {
            return Err(ServerAuthError::CloneDetected {
                device_id,
                sessions,
            });
        }
    }

    Ok(AuthenticatedServerDevice {
        registration,
        revocation_age_secs,
    })
}
