//! Polling request authentication and server-side replay guard (PRD-1 section
//! 6).
//!
//! Poll request payload: canonical CBOR array
//! `[request_id bstr 16, poll nonce bstr 16, timestamp u64 (Unix seconds),
//! signature bstr 64]`. The host device registration key signs the canonical
//! three-element body under domain `airhand-approval-poll-v1`.
//!
//! The server stores polling nonces for 60 seconds keyed by
//! `(organization ID, request_id, host key hash)`; nonce reuse inside the
//! window is rejected and keys are independent. The timestamp must be within
//! +/-30 seconds of the server clock. No production server is implemented
//! here; [`PollReplayGuard`] holds the frozen verification rule for fixtures
//! and future server adapters.

use std::collections::HashMap;

use airhand_audit::cbor::{Value, decode_canonical};
use airhand_module::identity::{
    IdentityCrypto, OrgId, PublicKey, REQUEST_CLOCK_SKEW_SECS, REQUEST_NONCE_WINDOW_SECS,
    ReplayRejection, Signature, check_request_freshness,
};

use crate::codec::{
    decode_array_shape, encode_value, exact_bytes, request_id_field, signing_input_for_items,
    unsigned,
};
use crate::error::ApprovalError;
use crate::{APPROVAL_POLL_SIGNATURE_DOMAIN, DeviceKeySigner, RequestId};

/// Host polling authentication payload.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PollAuthPayload {
    request_id: RequestId,
    nonce: [u8; 16],
    timestamp: u64,
    signature: Signature,
}

impl PollAuthPayload {
    /// Builds and signs a polling authentication payload.
    pub fn sign(
        request_id: RequestId,
        nonce: [u8; 16],
        timestamp: u64,
        signer: &impl DeviceKeySigner,
    ) -> Result<Self, ApprovalError> {
        if request_id.is_zero() {
            return Err(ApprovalError::ZeroRequestId);
        }
        let mut payload = Self {
            request_id,
            nonce,
            timestamp,
            signature: Signature::from_bytes([0u8; 64]),
        };
        let signing_input = payload.signing_input()?;
        payload.signature = signer.sign(&signing_input)?;
        Ok(payload)
    }

    /// Registered approval request identifier.
    pub const fn request_id(&self) -> RequestId {
        self.request_id
    }

    /// 128-bit polling nonce.
    pub const fn nonce(&self) -> &[u8; 16] {
        &self.nonce
    }

    /// Request timestamp in Unix seconds.
    pub const fn timestamp(&self) -> u64 {
        self.timestamp
    }

    /// Device registration signature bytes.
    pub const fn signature(&self) -> &Signature {
        &self.signature
    }

    fn body_values(&self) -> Vec<Value> {
        vec![
            Value::Bytes(self.request_id.as_bytes().to_vec()),
            Value::Bytes(self.nonce.to_vec()),
            Value::Unsigned(self.timestamp),
        ]
    }

    /// Returns the exact signing input: domain `airhand-approval-poll-v1`,
    /// `0x00`, u32 BE length, and the canonical three-element body array.
    pub fn signing_input(&self) -> Result<Vec<u8>, ApprovalError> {
        signing_input_for_items(APPROVAL_POLL_SIGNATURE_DOMAIN, self.body_values())
    }

    fn to_value(&self) -> Value {
        let mut items = self.body_values();
        items.push(Value::Bytes(self.signature.as_bytes().to_vec()));
        Value::Array(items)
    }

    /// Encodes the full four-element payload as canonical CBOR.
    pub fn to_cbor(&self) -> Result<Vec<u8>, ApprovalError> {
        encode_value(&self.to_value())
    }

    /// Decodes a polling authentication payload from canonical CBOR bytes.
    pub fn from_cbor(bytes: &[u8]) -> Result<Self, ApprovalError> {
        let value = decode_canonical(bytes).map_err(ApprovalError::Cbor)?;
        let items = decode_array_shape(
            &value,
            4,
            "poll authentication payload must be a 4-element array",
        )?;
        let request_id = request_id_field(&items[0], "poll request id")?;
        let nonce = exact_bytes::<16>(&items[1], "poll nonce")?;
        let timestamp = unsigned(&items[2], "poll timestamp")?;
        let signature = Signature::from_bytes(exact_bytes::<64>(&items[3], "poll signature")?);
        Ok(Self {
            request_id,
            nonce,
            timestamp,
            signature,
        })
    }

    /// Verifies the device registration signature over the three-element body.
    pub fn verify(
        &self,
        crypto: &impl IdentityCrypto,
        host_registration_public_key: &PublicKey,
    ) -> Result<(), ApprovalError> {
        let signing_input = self.signing_input()?;
        if !crypto.verify_ed25519(
            host_registration_public_key,
            &signing_input,
            &self.signature,
        ) {
            return Err(ApprovalError::InvalidSignature {
                what: "poll authentication",
            });
        }
        Ok(())
    }
}

/// Server-side expectations for one poll authentication check.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PollAuthExpectation {
    /// Organization that owns the approval request.
    pub org_id: OrgId,
    /// Registered request identifier.
    pub request_id: RequestId,
    /// SHA-256 of the registered host device public key.
    pub host_key_hash: [u8; 32],
}

/// Polling request authenticated by the replay guard.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct VerifiedPollAuth {
    request_id: RequestId,
    nonce: [u8; 16],
    timestamp: u64,
}

impl VerifiedPollAuth {
    /// Registered request identifier.
    pub const fn request_id(&self) -> RequestId {
        self.request_id
    }

    /// Authenticated polling nonce.
    pub const fn nonce(&self) -> &[u8; 16] {
        &self.nonce
    }

    /// Authenticated request timestamp.
    pub const fn timestamp(&self) -> u64 {
        self.timestamp
    }
}

type NonceKey = (OrgId, RequestId, [u8; 32]);

/// Frozen server-side polling replay guard: 60-second nonce window, 30-second
/// clock tolerance and independent nonce namespaces per
/// `(org ID, request_id, host key hash)`.
#[derive(Clone, Debug)]
pub struct PollReplayGuard {
    window_secs: u64,
    entries: HashMap<NonceKey, Vec<([u8; 16], u64)>>,
}

impl Default for PollReplayGuard {
    fn default() -> Self {
        Self::new()
    }
}

impl PollReplayGuard {
    /// Creates a guard with the frozen 60-second nonce window.
    pub fn new() -> Self {
        Self::with_window(REQUEST_NONCE_WINDOW_SECS)
    }

    /// Creates a guard with an explicit nonce window (tests only).
    pub fn with_window(window_secs: u64) -> Self {
        Self {
            window_secs,
            entries: HashMap::new(),
        }
    }

    /// Verifies a polling authentication payload and records its nonce.
    ///
    /// Order: decode canonical CBOR, check request ID and host key hash,
    /// verify the signature, check timestamp tolerance and nonce reuse, then
    /// store the nonce for the replay window.
    pub fn authenticate(
        &mut self,
        crypto: &impl IdentityCrypto,
        host_registration_public_key: &PublicKey,
        expected: &PollAuthExpectation,
        payload_cbor: &[u8],
        now: u64,
    ) -> Result<VerifiedPollAuth, ApprovalError> {
        let payload = PollAuthPayload::from_cbor(payload_cbor)?;
        if payload.request_id() != expected.request_id {
            return Err(ApprovalError::PollRequestMismatch);
        }
        let host_key_hash = crypto.sha256(host_registration_public_key.as_bytes());
        if host_key_hash != expected.host_key_hash {
            return Err(ApprovalError::PollHostKeyMismatch);
        }
        payload.verify(crypto, host_registration_public_key)?;
        let key = (expected.org_id, expected.request_id, expected.host_key_hash);
        let nonce = *payload.nonce();
        let nonce_seen = self.nonce_seen(&key, &nonce, now);
        match check_request_freshness(now, payload.timestamp(), nonce_seen) {
            Ok(()) => {}
            Err(ReplayRejection::NonceReused) => return Err(ApprovalError::PollNonceReused),
            Err(ReplayRejection::TimestampTooOld) => {
                return Err(ApprovalError::PollTimestampTooOld {
                    skew: now.saturating_sub(payload.timestamp()),
                });
            }
            Err(ReplayRejection::TimestampInFuture) => {
                return Err(ApprovalError::PollTimestampInFuture {
                    skew: payload.timestamp().saturating_sub(now),
                });
            }
        }
        self.record_nonce(key, nonce, now);
        Ok(VerifiedPollAuth {
            request_id: payload.request_id(),
            nonce,
            timestamp: payload.timestamp(),
        })
    }

    /// Returns the frozen clock tolerance used by request freshness checks.
    pub const fn clock_skew_secs() -> u64 {
        REQUEST_CLOCK_SKEW_SECS
    }

    fn nonce_seen(&self, key: &NonceKey, nonce: &[u8; 16], now: u64) -> bool {
        self.entries.get(key).is_some_and(|list| {
            list.iter().any(|(seen_nonce, seen_at)| {
                seen_nonce == nonce
                    && (*seen_at > now || now.saturating_sub(*seen_at) < self.window_secs)
            })
        })
    }

    fn record_nonce(&mut self, key: NonceKey, nonce: [u8; 16], now: u64) {
        let list = self.entries.entry(key).or_default();
        list.retain(|(_, seen_at)| {
            *seen_at > now || now.saturating_sub(*seen_at) < self.window_secs
        });
        list.push((nonce, now));
    }
}
