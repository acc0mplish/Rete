//! `ui.branding` product token format and offline verification.
//!
//! M4 design (frozen by this implementation and PRD-3 section 10):
//!
//! ```text
//! token = [grant: tstr, target_type: u8, target_id: bstr 16,
//!          issued: u64, expires: u64, issuer: bstr 16, signature: bstr 64]
//! ```
//!
//! * `grant` must be `"ui.branding"` (the only product grant).
//! * `target_type`: `0 = organization`, `1 = device`; `target_id` is the
//!   16-byte organization or device identifier.
//! * `issued` / `expires`: Unix seconds. A token with `issued > expires` is
//!   malformed. A token is valid while `issued <= now <= expires`; it is
//!   expired when a valid, targeted token has `now > expires`; `now < issued`
//!   is not yet valid and maps to absent.
//! * `issuer`: the issuer key ID, the first 16 bytes of SHA-256 of the
//!   Ed25519 issuer public key (same key-ID rule as policy issuers).
//! * `signature`: Ed25519 over
//!   `"rete-entitlement-v1" || 0x00 || u32 BE length || canonical CBOR
//!   array(6) of the first six elements` (array header rewritten to 6). The
//!   legacy `"airhand-entitlement-v1"` domain is accepted for one major.
//! * The full token file is the canonical CBOR array(7) with no trailing
//!   bytes.
//!
//! Verification is fully offline: the caller supplies local organization and
//! device identifiers, the current time and trusted issuer public keys. No
//! revocation list or phone-home check exists; a token ends only by expiry
//! (PRD-3 section 10, T14).

use std::fmt;

use crate::decision::EntitlementState;
use crate::identity::{
    DeviceId, IdentityCrypto, KeyId, OrgId, PublicKey, Signature, VerifiedRegistration,
    derive_key_id,
};
use crate::manifest::GrantId;
use crate::policy::cbor::{CborError, Decoder, Encoder};
use crate::reason::ReasonCode;

/// Signing domain for `ui.branding` product tokens.
pub const ENTITLEMENT_SIGNATURE_DOMAIN: &str = "rete-entitlement-v1";

/// Legacy pre-rename product-token signing domain, still accepted during the
/// one-major compatibility window.
pub const LEGACY_ENTITLEMENT_SIGNATURE_DOMAIN: &str = "airhand-entitlement-v1";

/// Total number of elements in the canonical token array.
pub const TOKEN_ARRAY_LEN: usize = 7;

/// Number of signed elements in the token body (the signature is excluded).
pub const TOKEN_BODY_ARRAY_LEN: usize = 6;

/// Token target selector code: organization ID.
const TARGET_TYPE_ORG: u8 = 0;

/// Token target selector code: device ID.
const TARGET_TYPE_DEVICE: u8 = 1;

/// Product token decoding or construction failure.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum TokenError {
    /// Input is not canonical CBOR with the exact token shape and no trailing
    /// bytes.
    InvalidEncoding,
    /// The grant string is not the single frozen `ui.branding` grant.
    UnsupportedGrant,
    /// The target type byte is neither `0` (organization) nor `1` (device).
    InvalidTargetType(u8),
    /// `issued` is later than `expires`.
    InvalidValidityWindow,
}

impl fmt::Display for TokenError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidEncoding => f.write_str("product token is not canonical CBOR"),
            Self::UnsupportedGrant => f.write_str("product token grant is not ui.branding"),
            Self::InvalidTargetType(value) => {
                write!(f, "product token target type {value} is invalid")
            }
            Self::InvalidValidityWindow => {
                f.write_str("product token issued time is later than expiry")
            }
        }
    }
}

impl std::error::Error for TokenError {}

impl From<CborError> for TokenError {
    fn from(_: CborError) -> Self {
        Self::InvalidEncoding
    }
}

/// Target of a product token: exactly one organization or device identifier.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum TokenTarget {
    /// Token applies to an organization ID.
    Org(OrgId),
    /// Token applies to a device ID.
    Device(DeviceId),
}

impl TokenTarget {
    /// Returns the wire target type byte (`0 = org`, `1 = device`).
    pub const fn type_code(self) -> u8 {
        match self {
            Self::Org(_) => TARGET_TYPE_ORG,
            Self::Device(_) => TARGET_TYPE_DEVICE,
        }
    }

    /// Returns the 16-byte target identifier.
    pub const fn id_bytes(&self) -> &[u8; 16] {
        match self {
            Self::Org(id) => id.as_bytes(),
            Self::Device(id) => id.as_bytes(),
        }
    }
}

/// Unsigned product token body.
///
/// The signing input excludes the signature, so the adapter signs
/// [`ProductTokenDraft::signing_input`] and calls
/// [`ProductTokenDraft::finish`] to produce a complete token.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ProductTokenDraft {
    /// Product grant; validated as `ui.branding`.
    pub grant: GrantId,
    /// Target organization or device.
    pub target: TokenTarget,
    /// Issued-at Unix time in seconds.
    pub issued: u64,
    /// Expiry Unix time in seconds.
    pub expires: u64,
    /// Issuer key ID (first 16 bytes of SHA-256 of the issuer public key).
    pub issuer: KeyId,
}

impl ProductTokenDraft {
    /// Creates a `ui.branding` token body.
    pub fn ui_branding(
        target: TokenTarget,
        issued: u64,
        expires: u64,
        issuer: KeyId,
    ) -> Result<Self, TokenError> {
        let draft = Self {
            grant: GrantId::ui_branding(),
            target,
            issued,
            expires,
            issuer,
        };
        draft.validate()?;
        Ok(draft)
    }

    /// Validates the grant and validity window.
    pub fn validate(&self) -> Result<(), TokenError> {
        if !self.grant.is_valid() {
            return Err(TokenError::UnsupportedGrant);
        }
        if self.issued > self.expires {
            return Err(TokenError::InvalidValidityWindow);
        }
        Ok(())
    }

    /// Returns the exact bytes the issuer signs:
    /// `rete-entitlement-v1 || 0x00 || u32 BE length || CBOR array(6)`.
    pub fn signing_input(&self) -> Vec<u8> {
        self.signing_input_with_domain(ENTITLEMENT_SIGNATURE_DOMAIN)
    }

    /// Returns the exact signing input using an explicit domain string.
    ///
    /// New signatures use [`ENTITLEMENT_SIGNATURE_DOMAIN`]; this helper lets
    /// callers and compatibility tests construct the legacy
    /// `airhand-entitlement-v1` input accepted for one major.
    pub fn signing_input_with_domain(&self, domain: &str) -> Vec<u8> {
        let mut encoder = Encoder::new();
        encoder.array(TOKEN_BODY_ARRAY_LEN);
        self.encode_elements(&mut encoder);
        let body = encoder.into_bytes();
        let length = u32::try_from(body.len()).expect("product token body fits in u32");
        let mut out = Vec::with_capacity(domain.len() + 1 + 4 + body.len());
        out.extend_from_slice(domain.as_bytes());
        out.push(0x00);
        out.extend_from_slice(&length.to_be_bytes());
        out.extend_from_slice(&body);
        out
    }

    /// Attaches a signature and returns the complete product token.
    pub fn finish(self, signature: Signature) -> ProductToken {
        ProductToken {
            grant: self.grant,
            target: self.target,
            issued: self.issued,
            expires: self.expires,
            issuer: self.issuer,
            signature,
        }
    }

    fn encode_elements(&self, encoder: &mut Encoder) {
        encoder.text(self.grant.as_str());
        encoder.uint(u64::from(self.target.type_code()));
        encoder.bytes(self.target.id_bytes());
        encoder.uint(self.issued);
        encoder.uint(self.expires);
        encoder.bytes(self.issuer.as_bytes());
    }
}

/// Complete signed `ui.branding` product token.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ProductToken {
    /// Product grant; always `ui.branding` for a decoded token.
    pub grant: GrantId,
    /// Target organization or device.
    pub target: TokenTarget,
    /// Issued-at Unix time in seconds.
    pub issued: u64,
    /// Expiry Unix time in seconds.
    pub expires: u64,
    /// Issuer key ID.
    pub issuer: KeyId,
    /// Ed25519 signature over [`ProductToken::signing_input`].
    pub signature: Signature,
}

impl ProductToken {
    /// Returns the unsigned body used to reconstruct the signing input.
    pub fn draft(&self) -> ProductTokenDraft {
        ProductTokenDraft {
            grant: self.grant.clone(),
            target: self.target,
            issued: self.issued,
            expires: self.expires,
            issuer: self.issuer,
        }
    }

    /// Returns the exact bytes the issuer signs.
    pub fn signing_input(&self) -> Vec<u8> {
        self.draft().signing_input()
    }

    /// Returns the exact signing input using an explicit domain string.
    pub fn signing_input_with_domain(&self, domain: &str) -> Vec<u8> {
        self.draft().signing_input_with_domain(domain)
    }

    /// Encodes the full seven-element token as canonical CBOR.
    pub fn to_cbor(&self) -> Vec<u8> {
        let mut encoder = Encoder::new();
        encoder.array(TOKEN_ARRAY_LEN);
        self.draft().encode_elements(&mut encoder);
        encoder.bytes(self.signature.as_bytes());
        encoder.into_bytes()
    }

    /// Decodes a token from canonical CBOR and validates its shape.
    ///
    /// Signature, target, issuer and time checks are performed by
    /// [`verify_token`].
    pub fn from_cbor(bytes: &[u8]) -> Result<Self, TokenError> {
        let mut decoder = Decoder::new(bytes);
        decoder.expect_array_len(TOKEN_ARRAY_LEN)?;
        let grant = GrantId::new(decoder.text()?);
        if !grant.is_valid() {
            return Err(TokenError::UnsupportedGrant);
        }
        let type_code = decoder.u8()?;
        let target_id = decoder.bytes_exact::<16>()?;
        let target = match type_code {
            TARGET_TYPE_ORG => TokenTarget::Org(OrgId::from_bytes(target_id)),
            TARGET_TYPE_DEVICE => TokenTarget::Device(DeviceId::from_bytes(target_id)),
            other => return Err(TokenError::InvalidTargetType(other)),
        };
        let issued = decoder.uint()?;
        let expires = decoder.uint()?;
        let issuer = KeyId::from_bytes(decoder.bytes_exact::<16>()?);
        let signature = Signature::from_bytes(decoder.bytes_exact::<64>()?);
        decoder.finish()?;
        if issued > expires {
            return Err(TokenError::InvalidValidityWindow);
        }
        Ok(Self {
            grant,
            target,
            issued,
            expires,
            issuer,
            signature,
        })
    }
}

/// Trusted issuer public key entry for offline token verification.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TrustedIssuer {
    /// Key ID the token must carry; must equal `derive_key_id(public_key)`.
    pub key_id: KeyId,
    /// Ed25519 issuer public key.
    pub public_key: PublicKey,
}

impl TrustedIssuer {
    /// Creates a trusted issuer and derives its key ID from the public key.
    pub fn new(crypto: &impl IdentityCrypto, public_key: PublicKey) -> Self {
        let key_id = derive_key_id(crypto, &public_key);
        Self { key_id, public_key }
    }

    /// Creates a trusted issuer from explicit parts.
    ///
    /// The verifier rejects the entry when `key_id` does not match the
    /// SHA-256-derived key ID of `public_key`, which is useful for testing
    /// mismatched trust anchors.
    pub const fn from_parts(key_id: KeyId, public_key: PublicKey) -> Self {
        Self { key_id, public_key }
    }
}

/// Local identity and time context for token verification.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct EntitlementVerifyContext {
    /// Current Unix time in seconds.
    pub now: u64,
    /// Local organization ID, when the device is bound to an organization.
    pub org_id: Option<OrgId>,
    /// Local device ID.
    pub device_id: Option<DeviceId>,
}

impl EntitlementVerifyContext {
    /// Creates a verification context from explicit local identifiers.
    pub const fn new(now: u64, org_id: Option<OrgId>, device_id: Option<DeviceId>) -> Self {
        Self {
            now,
            org_id,
            device_id,
        }
    }

    /// Creates a verification context from a verified registration proof.
    pub fn from_registration(now: u64, registration: &VerifiedRegistration) -> Self {
        Self {
            now,
            org_id: Some(*registration.org_id()),
            device_id: Some(*registration.device_id()),
        }
    }

    fn target_matches(&self, target: TokenTarget) -> bool {
        match target {
            TokenTarget::Org(expected) => self.org_id == Some(expected),
            TokenTarget::Device(expected) => self.device_id == Some(expected),
        }
    }
}

/// Why a product token mapped to `EntitlementState::Absent`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum AbsentReason {
    /// No token bytes (missing token file or empty file).
    NoToken,
    /// Token bytes failed canonical CBOR or shape validation.
    InvalidToken,
    /// No trusted issuer entry matches the token issuer key ID.
    UnknownIssuer,
    /// The trusted issuer entry's key ID does not match its public key.
    IssuerKeyIdMismatch,
    /// Token target (organization or device ID) does not match this app.
    TargetMismatch,
    /// Ed25519 signature verification failed.
    InvalidSignature,
    /// `now` is earlier than the token's `issued` time.
    NotYetValid,
}

impl AbsentReason {
    /// Stable identifier for logs and tests (`entitlement_required` maps to
    /// all variants).
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::NoToken => "no_token",
            Self::InvalidToken => "invalid_token",
            Self::UnknownIssuer => "unknown_issuer",
            Self::IssuerKeyIdMismatch => "issuer_key_id_mismatch",
            Self::TargetMismatch => "target_mismatch",
            Self::InvalidSignature => "invalid_signature",
            Self::NotYetValid => "not_yet_valid",
        }
    }
}

impl fmt::Display for AbsentReason {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Offline verification result for the `ui.branding` product token.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum EntitlementVerdict {
    /// Token is valid for this organization or device, signed and not expired.
    Valid(ProductToken),
    /// Token is valid for this app and signed, but `now > expires`.
    Expired(ProductToken),
    /// Token is absent, malformed, untrusted, mismatched or not yet valid.
    Absent(AbsentReason),
}

impl EntitlementVerdict {
    /// Maps the verdict to the M0-07 fourth-layer decision input.
    pub const fn state(&self) -> EntitlementState {
        match self {
            Self::Valid(_) => EntitlementState::Valid,
            Self::Expired(_) => EntitlementState::Expired,
            Self::Absent(_) => EntitlementState::Absent,
        }
    }

    /// Reason code reported for a rejected branding theme, if any.
    pub const fn reason_code(&self) -> Option<ReasonCode> {
        match self.state() {
            EntitlementState::Valid => None,
            EntitlementState::Absent => Some(ReasonCode::EntitlementRequired),
            EntitlementState::Expired => Some(ReasonCode::EntitlementExpired),
        }
    }

    /// Returns the verified token for valid and expired verdicts.
    pub const fn token(&self) -> Option<&ProductToken> {
        match self {
            Self::Valid(token) | Self::Expired(token) => Some(token),
            Self::Absent(_) => None,
        }
    }

    /// Returns the absent reason when the verdict is absent.
    pub const fn absent_reason(&self) -> Option<AbsentReason> {
        match self {
            Self::Absent(reason) => Some(*reason),
            Self::Valid(_) | Self::Expired(_) => None,
        }
    }

    /// Returns whether the token grants `ui.branding`.
    pub const fn is_valid(&self) -> bool {
        matches!(self, Self::Valid(_))
    }
}

/// Verifies a product token offline and maps it to the fourth-layer verdict.
///
/// `token_bytes` is `None` or empty when no token file is present. The
/// function is pure: the caller supplies trusted issuer public keys and the
/// local time. Checks run in this order:
///
/// 1. decode canonical CBOR (malformed tokens are absent);
/// 2. find the trusted issuer by key ID and confirm the key ID matches the
///    public key;
/// 3. match the token target against the local organization or device ID;
/// 4. verify the Ed25519 signature over [`ProductToken::signing_input`];
/// 5. map time: `now > expires` is expired, `now < issued` is absent,
///    otherwise valid.
///
/// Target and signature are checked before expiry so a tampered or mismatched
/// token is `entitlement_required` (absent), not `entitlement_expired`.
pub fn verify_token(
    crypto: &impl IdentityCrypto,
    token_bytes: Option<&[u8]>,
    context: &EntitlementVerifyContext,
    trusted_issuers: &[TrustedIssuer],
) -> EntitlementVerdict {
    let Some(bytes) = token_bytes.filter(|bytes| !bytes.is_empty()) else {
        return EntitlementVerdict::Absent(AbsentReason::NoToken);
    };
    let token = match ProductToken::from_cbor(bytes) {
        Ok(token) => token,
        Err(_) => return EntitlementVerdict::Absent(AbsentReason::InvalidToken),
    };
    let Some(issuer) = trusted_issuers
        .iter()
        .find(|issuer| issuer.key_id == token.issuer)
    else {
        return EntitlementVerdict::Absent(AbsentReason::UnknownIssuer);
    };
    if derive_key_id(crypto, &issuer.public_key) != issuer.key_id {
        return EntitlementVerdict::Absent(AbsentReason::IssuerKeyIdMismatch);
    }
    if !context.target_matches(token.target) {
        return EntitlementVerdict::Absent(AbsentReason::TargetMismatch);
    }
    let primary_input = token.signing_input();
    let legacy_input = token.signing_input_with_domain(LEGACY_ENTITLEMENT_SIGNATURE_DOMAIN);
    if !crypto.verify_ed25519(&issuer.public_key, &primary_input, &token.signature)
        && !crypto.verify_ed25519(&issuer.public_key, &legacy_input, &token.signature)
    {
        return EntitlementVerdict::Absent(AbsentReason::InvalidSignature);
    }
    if context.now > token.expires {
        return EntitlementVerdict::Expired(token);
    }
    if context.now < token.issued {
        return EntitlementVerdict::Absent(AbsentReason::NotYetValid);
    }
    EntitlementVerdict::Valid(token)
}
