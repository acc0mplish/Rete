//! Error types for the remote approval channel.

use airhand_audit::CborError;
use airhand_module::identity::KeyId;
use thiserror::Error;

/// Failure of a device registration key signer port.
#[derive(Debug, Error, Clone, PartialEq, Eq)]
#[error("device key signing failed: {0}")]
pub struct SignerError(pub String);

impl SignerError {
    /// Creates a signer failure with a diagnostic message.
    pub fn new(message: impl Into<String>) -> Self {
        Self(message.into())
    }
}

/// Failure of the pluggable approval transport.
#[derive(Debug, Error, Clone, PartialEq, Eq)]
pub enum TransportError {
    /// The endpoint could not be reached or timed out.
    #[error("approval transport unavailable: {0}")]
    Unavailable(String),
    /// The organization server explicitly rejected the request.
    #[error("approval server rejected the request: {0}")]
    Rejected(String),
    /// The transport exchanged bytes that did not follow its own contract.
    #[error("approval transport protocol error: {0}")]
    Protocol(String),
}

impl TransportError {
    /// Creates an unavailable transport error.
    pub fn unavailable(message: impl Into<String>) -> Self {
        Self::Unavailable(message.into())
    }

    /// Creates a server rejection error.
    pub fn rejected(message: impl Into<String>) -> Self {
        Self::Rejected(message.into())
    }

    /// Creates a transport protocol error.
    pub fn protocol(message: impl Into<String>) -> Self {
        Self::Protocol(message.into())
    }
}

/// Failure of canonical approval parameter map validation.
#[derive(Debug, Error, Clone, PartialEq, Eq)]
pub enum ParamsError {
    /// The raw parameter bytes exceed the 16 KiB cap.
    #[error("parameters exceed {size} bytes (max {max})")]
    TooLarge {
        /// Actual byte length.
        size: usize,
        /// Frozen maximum (16 KiB).
        max: usize,
    },
    /// Container nesting exceeds the frozen depth of four.
    #[error("parameter nesting depth {depth} exceeds {max}")]
    DepthExceeded {
        /// Reached depth.
        depth: usize,
        /// Frozen maximum depth.
        max: usize,
    },
    /// The top-level parameter value is not a CBOR map.
    #[error("parameter CBOR must be a map")]
    NotAMap,
    /// A map key is not a text string.
    #[error("parameter map key must be a text string")]
    KeyNotText,
    /// A map repeats a key.
    #[error("duplicate parameter map key")]
    DuplicateKey,
    /// Map keys are not in canonical order (encoded length, then bytes).
    #[error("parameter map keys are not in canonical order")]
    KeyOrder,
    /// The bytes use a forbidden or non-canonical CBOR encoding.
    #[error("non-canonical parameter CBOR: {0}")]
    NonCanonical(&'static str),
    /// The value type is outside integer, text, bool, null, array and map.
    #[error("unsupported parameter value: {0}")]
    UnsupportedValue(&'static str),
    /// A text string is not valid UTF-8.
    #[error("invalid UTF-8 in parameter text")]
    InvalidUtf8,
    /// The parameter item is truncated.
    #[error("truncated parameter CBOR")]
    Truncated,
    /// Bytes remain after the top-level map.
    #[error("trailing bytes after parameter map")]
    TrailingBytes,
    /// The supplied `params_hash` does not match SHA-256 of the raw bytes.
    #[error("parameter hash does not match the parameter bytes")]
    HashMismatch,
    /// Terminal parameters violated the frozen terminal parameter schema.
    #[error("invalid terminal parameters: {0}")]
    Terminal(&'static str),
}

/// Failure while handling remote approval messages or decisions.
#[derive(Debug, Error, Clone, PartialEq, Eq)]
pub enum ApprovalError {
    /// The canonical CBOR layer rejected the bytes.
    #[error("canonical CBOR error: {0}")]
    Cbor(#[from] CborError),
    /// The CBOR item had the wrong top-level shape or array arity.
    #[error("invalid approval wire shape: {0}")]
    Shape(&'static str),
    /// A field had the wrong type or size.
    #[error("invalid approval field {field}: {reason}")]
    Field {
        /// Field name.
        field: &'static str,
        /// Short reason.
        reason: &'static str,
    },
    /// An Ed25519 signature did not verify for the named signed object.
    #[error("invalid {what} signature")]
    InvalidSignature {
        /// Signed object name.
        what: &'static str,
    },
    /// The request identifier is the all-zero broadcast-cancel sentinel.
    #[error("approval request_id must not be all zero")]
    ZeroRequestId,
    /// The approval request or registration payload is already expired.
    #[error("approval request expired at {expires_at} (now {now})")]
    RequestExpired {
        /// Grant expiry instant.
        expires_at: u64,
        /// Evaluation instant.
        now: u64,
    },
    /// The registration payload names a different organization than expected.
    #[error("registration payload organization does not match the expected organization")]
    RegistrationOrgMismatch,
    /// The pinned organization trust anchor does not match the request.
    #[error("organization pin does not match the approval request organization")]
    OrgPinMismatch,
    /// Approval parameters failed canonical or terminal validation.
    #[error("approval parameters are invalid: {0}")]
    Params(#[from] ParamsError),
    /// The administrator certificate names another organization.
    #[error("approval certificate organization mismatch")]
    CertificateOrgMismatch,
    /// The certificate approver key ID is not SHA-256(admin key) prefix.
    #[error("approval certificate key ID does not match the administrator public key")]
    CertificateKeyIdMismatch,
    /// The administrator certificate has expired.
    #[error("approval certificate expired at {expires_at} (now {now})")]
    CertificateExpired {
        /// Certificate expiry instant.
        expires_at: u64,
        /// Evaluation instant.
        now: u64,
    },
    /// The revocation list key IDs are not sorted without duplicates.
    #[error("revocation key IDs must be sorted in byte order without duplicates")]
    RevocationListNotCanonical,
    /// The revocation list issuance time is in the future.
    #[error("revocation list issued in the future ({issued_at} > {now})")]
    RevocationFutureIssued {
        /// List issuance instant.
        issued_at: u64,
        /// Evaluation instant.
        now: u64,
    },
    /// The revocation list is older than the frozen 72-hour limit.
    #[error("revocation list is stale: age {age_secs}s exceeds {max_age_secs}s")]
    RevocationStale {
        /// List issuance instant.
        issued_at: u64,
        /// Evaluation instant.
        now: u64,
        /// Age of the list in seconds.
        age_secs: u64,
        /// Frozen stale limit (72 hours).
        max_age_secs: u64,
    },
    /// A lower revocation-list version arrived after a higher one.
    #[error("revocation list version replay: offered {version}, last accepted {last_version}")]
    RevocationVersionReplay {
        /// Offered version.
        version: u64,
        /// Last accepted version.
        last_version: u64,
    },
    /// The same revocation-list version carried different contents.
    #[error("revocation list version {version} conflicts with the accepted list")]
    RevocationVersionConflict {
        /// Conflicting version.
        version: u64,
    },
    /// The signing administrator key is on the revocation list.
    #[error("approver key {approver_key_id:?} is revoked")]
    ApproverRevoked {
        /// Revoked approver key ID.
        approver_key_id: KeyId,
    },
    /// The decision's approver key ID does not match the certificate.
    #[error("approval decision approver key does not match the administrator certificate")]
    ApproverKeyMismatch {
        /// Key ID from the certificate.
        expected: KeyId,
        /// Key ID carried by the decision signature.
        actual: KeyId,
    },
    /// The decision value byte is not 1 (approve) or 2 (deny).
    #[error("invalid approval decision value {0}")]
    InvalidDecisionValue(u64),
    /// The remote approval configuration is invalid.
    #[error("invalid approval configuration: {0}")]
    InvalidConfig(&'static str),
    /// Poll authentication request ID did not match the registered request.
    #[error("poll request_id does not match the registered approval request")]
    PollRequestMismatch,
    /// Poll authentication host key hash did not match the device key.
    #[error("poll host key hash does not match the device registration key")]
    PollHostKeyMismatch,
    /// Poll nonce was reused inside the 60-second window.
    #[error("poll nonce was reused inside the replay window")]
    PollNonceReused,
    /// Poll timestamp was older than the 30-second tolerance.
    #[error("poll timestamp is too old by {skew} seconds (limit 30)")]
    PollTimestampTooOld {
        /// Amount by which the timestamp precedes local time.
        skew: u64,
    },
    /// Poll timestamp was later than the 30-second tolerance.
    #[error("poll timestamp is in the future by {skew} seconds (limit 30)")]
    PollTimestampInFuture {
        /// Amount by which the timestamp exceeds local time.
        skew: u64,
    },
    /// The device key signer port failed.
    #[error("device signer failed: {0}")]
    Signer(#[from] SignerError),
    /// The pluggable transport failed.
    #[error("approval transport failed: {0}")]
    Transport(#[from] TransportError),
}
