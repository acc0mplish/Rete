//! Policy bundle receipt verification (E-05 verification order).
//!
//! The verifier checks, in order: canonical CBOR and integrity rules,
//! organization match, organization pin and issuer hash, Ed25519 signature over
//! the `rete-policy-v1` signing input (legacy `airhand-policy-v1` accepted for
//! one major), audience match against the device ID
//! or organization-signed registration groups, per-audience version monotonic,
//! future-issued tolerance, expiry, and revocation list entries.
//!
//! Rejected bundles consume no version and replace no stored policy.

use std::fmt;

use crate::identity::{
    DeviceId, GroupId, IdentityCrypto, KeyId, OrgId, OrgPin, VerifiedRegistration, derive_key_id,
};
use crate::reason::ReasonCode;

use super::bundle::{
    FUTURE_ISSUED_TOLERANCE_SECS, POLICY_TTL_RETENTION_SECS, PolicyBundle,
    REVOCATION_MAX_STALE_SECS,
};

/// Revocation state supplied by the device revocation adapter or fixture.
///
/// An absent input (`synced_at: None` with empty lists) is equivalent to a
/// fresh list without entries (E-05). Listed entries keep applying even when
/// the list is stale; staleness additionally triggers the risky-module allow
/// denial rule during evaluation.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct RevocationInput {
    /// Last successful revocation-list synchronization time. `None` means no
    /// revocation input was supplied (fresh, empty).
    pub synced_at: Option<u64>,
    /// Revoked bundle issuer key IDs.
    pub revoked_issuers: Vec<KeyId>,
    /// Revoked local device key IDs.
    pub revoked_device_keys: Vec<DeviceId>,
}

impl RevocationInput {
    /// Returns whether the revocation list is stale (`now - synced_at >
    /// 259,200` seconds).
    pub fn is_stale(&self, now: u64) -> bool {
        self.synced_at
            .is_some_and(|synced| now.saturating_sub(synced) > REVOCATION_MAX_STALE_SECS)
    }

    /// Returns whether `issuer` appears in the revoked issuer list.
    pub fn issuer_revoked(&self, issuer: &KeyId) -> bool {
        self.revoked_issuers.contains(issuer)
    }

    /// Returns whether `device` appears in the revoked device-key list.
    pub fn device_revoked(&self, device: &DeviceId) -> bool {
        self.revoked_device_keys.contains(device)
    }
}

/// Inputs for verifying one received policy bundle.
#[derive(Clone, Copy, Debug)]
pub struct PolicyVerifyContext<'a> {
    /// Current Unix time in seconds.
    pub now: u64,
    /// Local organization identifier (registration proof org ID).
    pub org_id: OrgId,
    /// Local device identifier (registration key hash prefix).
    pub device_id: DeviceId,
    /// Organization-signed group membership from the verified registration
    /// proof. Self-claimed group lists must not be passed here.
    pub groups: &'a [GroupId],
    /// Pinned organization trust anchor.
    pub pin: &'a OrgPin,
}

impl<'a> PolicyVerifyContext<'a> {
    /// Creates a verification context from explicit identity fields.
    pub const fn new(
        now: u64,
        org_id: OrgId,
        device_id: DeviceId,
        groups: &'a [GroupId],
        pin: &'a OrgPin,
    ) -> Self {
        Self {
            now,
            org_id,
            device_id,
            groups,
            pin,
        }
    }

    /// Creates a verification context from an M0-09 verified registration
    /// proof and the pinned organization key.
    pub fn from_registration(
        now: u64,
        registration: &'a VerifiedRegistration,
        pin: &'a OrgPin,
    ) -> Self {
        Self {
            now,
            org_id: *registration.org_id(),
            device_id: *registration.device_id(),
            groups: registration.groups(),
            pin,
        }
    }

    fn audience_matches(&self, audience: &[u8; 16]) -> bool {
        self.device_id.as_bytes() == audience
            || self.groups.iter().any(|group| group.as_bytes() == audience)
    }
}

/// Policy bundle receipt rejection.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum PolicyRejection {
    /// Canonical CBOR / shape / integrity validation failed.
    InvalidBundle(super::bundle::BundleError),
    /// Bundle organization ID does not match the local organization.
    OrgMismatch,
    /// The pinned organization key belongs to a different organization.
    PinOrgMismatch,
    /// Bundle issuer is not the first 16 bytes of the pinned organization key
    /// hash.
    IssuerPinMismatch,
    /// Ed25519 signature verification failed.
    InvalidSignature,
    /// Audience is neither the local device ID nor an organization-signed
    /// registration group.
    AudienceMismatch,
    /// Bundle version is not strictly greater than the last consumed version
    /// for this audience.
    VersionRollback {
        /// Bundle audience.
        audience: [u8; 16],
        /// Offered bundle version.
        version: u64,
        /// Last consumed version for the audience.
        last_version: u64,
    },
    /// `now < issued - 300`.
    FutureIssued,
    /// `now > expires`.
    Expired,
    /// Bundle issuer is on the revocation list (fresh or stale list entries).
    IssuerRevoked,
    /// The local device key is on the revocation list; the device becomes
    /// unregistered and organization bundle inputs are dropped.
    DeviceRevoked,
}

impl PolicyRejection {
    /// All bundle receipt rejections map to `policy_denied` (4) in the frozen
    /// E-05 fixture reason mapping.
    pub const fn reason_code(&self) -> ReasonCode {
        ReasonCode::PolicyDenied
    }

    /// Fixture reason byte for this rejection (`policy_denied` = 4).
    pub const fn fixture_reason(&self) -> u8 {
        self.reason_code().as_u8()
    }
}

impl fmt::Display for PolicyRejection {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            PolicyRejection::InvalidBundle(error) => write!(f, "invalid bundle: {error}"),
            PolicyRejection::OrgMismatch => write!(f, "bundle organization mismatch"),
            PolicyRejection::PinOrgMismatch => write!(f, "pinned organization mismatch"),
            PolicyRejection::IssuerPinMismatch => write!(f, "issuer does not match pinned key"),
            PolicyRejection::InvalidSignature => write!(f, "bundle signature invalid"),
            PolicyRejection::AudienceMismatch => write!(f, "bundle audience mismatch"),
            PolicyRejection::VersionRollback {
                version,
                last_version,
                ..
            } => write!(
                f,
                "bundle version {version} is not greater than last version {last_version}"
            ),
            PolicyRejection::FutureIssued => write!(f, "bundle issued in the future"),
            PolicyRejection::Expired => write!(f, "bundle expired"),
            PolicyRejection::IssuerRevoked => write!(f, "bundle issuer revoked"),
            PolicyRejection::DeviceRevoked => write!(f, "local device key revoked"),
        }
    }
}

impl std::error::Error for PolicyRejection {}

/// Bundle that passed receipt verification.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct VerifiedPolicyBundle {
    bundle: PolicyBundle,
    verified_at: u64,
}

impl VerifiedPolicyBundle {
    /// Verified bundle.
    pub const fn bundle(&self) -> &PolicyBundle {
        &self.bundle
    }

    /// Verification instant (Unix seconds).
    pub const fn verified_at(&self) -> u64 {
        self.verified_at
    }

    /// Consumes the wrapper and returns the bundle.
    pub fn into_bundle(self) -> PolicyBundle {
        self.bundle
    }
}

/// Verifies one received policy bundle.
///
/// `last_version` returns the last consumed version for an audience (`0` when
/// no version has been consumed). Rejected bundles consume no version; the
/// caller updates state only on `Ok`.
pub fn verify_policy_bundle<F>(
    crypto: &impl IdentityCrypto,
    payload: &[u8],
    context: &PolicyVerifyContext<'_>,
    last_version: F,
    revocation: &RevocationInput,
) -> Result<VerifiedPolicyBundle, PolicyRejection>
where
    F: Fn(&[u8; 16]) -> u64,
{
    let bundle = PolicyBundle::from_cbor(payload).map_err(PolicyRejection::InvalidBundle)?;

    if bundle.org_id() != &context.org_id {
        return Err(PolicyRejection::OrgMismatch);
    }
    if context.pin.org_id() != &context.org_id {
        return Err(PolicyRejection::PinOrgMismatch);
    }
    let pinned_key_id = derive_key_id(crypto, context.pin.public_key());
    if bundle.issuer() != &pinned_key_id {
        return Err(PolicyRejection::IssuerPinMismatch);
    }
    let primary_input = bundle.signing_input();
    let legacy_input =
        bundle.signing_input_with_domain(crate::policy::bundle::LEGACY_POLICY_SIGNATURE_DOMAIN);
    if !crypto.verify_ed25519(context.pin.public_key(), &primary_input, bundle.signature())
        && !crypto.verify_ed25519(context.pin.public_key(), &legacy_input, bundle.signature())
    {
        return Err(PolicyRejection::InvalidSignature);
    }
    if !context.audience_matches(bundle.audience()) {
        return Err(PolicyRejection::AudienceMismatch);
    }
    let last = last_version(bundle.audience());
    if bundle.version() <= last {
        return Err(PolicyRejection::VersionRollback {
            audience: *bundle.audience(),
            version: bundle.version(),
            last_version: last,
        });
    }
    if bundle.issued() > context.now.saturating_add(FUTURE_ISSUED_TOLERANCE_SECS) {
        return Err(PolicyRejection::FutureIssued);
    }
    if context.now > bundle.expires() {
        return Err(PolicyRejection::Expired);
    }
    if revocation.device_revoked(&context.device_id) {
        return Err(PolicyRejection::DeviceRevoked);
    }
    if revocation.issuer_revoked(bundle.issuer()) {
        return Err(PolicyRejection::IssuerRevoked);
    }

    Ok(VerifiedPolicyBundle {
        bundle,
        verified_at: context.now,
    })
}

/// Bundle freshness state for one candidate during evaluation.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum BundleFreshness {
    /// `now <= expires`.
    Fresh,
    /// `expires < now <= expires + 72h`.
    ExpiredWithinRetention,
    /// `now > expires + 72h`.
    ExpiredBeyondRetention,
}

impl BundleFreshness {
    /// Classifies a bundle expiry time at `now`.
    pub fn classify(now: u64, expires: u64) -> Self {
        if now <= expires {
            Self::Fresh
        } else if now - expires <= POLICY_TTL_RETENTION_SECS {
            Self::ExpiredWithinRetention
        } else {
            Self::ExpiredBeyondRetention
        }
    }
}
