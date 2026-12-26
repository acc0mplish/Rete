//! Polling request authentication and server-side replay guard (PRD-1 section
//! 6).
//!
//! Poll request payload: canonical CBOR array
//! `[request_id bstr 16, poll nonce bstr 16, timestamp u64 (Unix seconds),
//! signature bstr 64]`. The host device registration key signs the canonical
//! three-element body under domain `rete-approval-poll-v1` (legacy
//! `airhand-approval-poll-v1` accepted for one major).
//!
//! The server stores polling nonces for 60 seconds keyed by
//! `(organization ID, request_id, host key hash)`; nonce reuse inside the
//! window is rejected and keys are independent. The timestamp must be within
//! +/-30 seconds of the server clock. No production server is implemented
//! here; [`PollReplayGuard`] holds the frozen verification rule for fixtures
//! and future server adapters.

use std::collections::HashMap;

use rete_audit::cbor::{Value, decode_canonical};
use rete_module::identity::{
    IdentityCrypto, OrgId, PublicKey, REQUEST_CLOCK_SKEW_SECS, REQUEST_NONCE_WINDOW_SECS,
    ReplayRejection, Signature, check_request_freshness,
};

use crate::codec::{
    decode_array_shape, encode_value, exact_bytes, request_id_field, signing_input_for_items,
    unsigned, verify_ed25519_with_domains,
};
use crate::error::ApprovalError;
use crate::{
    APPROVAL_POLL_SIGNATURE_DOMAIN, DeviceKeySigner, LEGACY_APPROVAL_POLL_SIGNATURE_DOMAIN,
    RequestId,
};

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

    /// Returns the exact signing input: domain `rete-approval-poll-v1`,
    /// `0x00`, u32 BE length, and the canonical three-element body array.
    pub fn signing_input(&self) -> Result<Vec<u8>, ApprovalError> {
        self.signing_input_with_domain(APPROVAL_POLL_SIGNATURE_DOMAIN)
    }

    /// Returns the signing input using an explicit domain string.
    pub fn signing_input_with_domain(&self, domain: &str) -> Result<Vec<u8>, ApprovalError> {
        signing_input_for_items(domain, self.body_values())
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
        let legacy_input = self.signing_input_with_domain(LEGACY_APPROVAL_POLL_SIGNATURE_DOMAIN)?;
        if !verify_ed25519_with_domains(
            crypto,
            host_registration_public_key,
            &signing_input,
            &legacy_input,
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
        self.prune_expired(now);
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

    fn prune_expired(&mut self, now: u64) {
        let window_secs = self.window_secs;
        self.entries.retain(|_, list| {
            list.retain(|(_, seen_at)| {
                *seen_at > now || now.saturating_sub(*seen_at) < window_secs
            });
            !list.is_empty()
        });
    }

    fn record_nonce(&mut self, key: NonceKey, nonce: [u8; 16], now: u64) {
        self.prune_expired(now);
        self.entries.entry(key).or_default().push((nonce, now));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn expired_nonce_keys_are_pruned() {
        let mut guard = PollReplayGuard::with_window(60);
        let key_a = (
            OrgId::from_bytes([1; 16]),
            RequestId::from_bytes([1; 16]),
            [1u8; 32],
        );
        let key_b = (
            OrgId::from_bytes([2; 16]),
            RequestId::from_bytes([2; 16]),
            [2u8; 32],
        );
        guard.record_nonce(key_a, [0x11; 16], 100);
        guard.record_nonce(key_b, [0x22; 16], 150);
        assert_eq!(guard.entries.len(), 2);

        // At 200, key_a is 100 seconds old (expired) and key_b is 50 seconds
        // old (still live).
        guard.prune_expired(200);
        assert_eq!(guard.entries.len(), 1);
        assert!(guard.entries.contains_key(&key_b));

        // At 210, key_b reaches the 60-second boundary and its key is removed.
        guard.prune_expired(210);
        assert!(guard.entries.is_empty());

        // Recording a fresh nonce also prunes keys that expired in the meantime.
        guard.record_nonce(key_a, [0x33; 16], 300);
        guard.record_nonce(key_b, [0x44; 16], 400);
        assert_eq!(guard.entries.len(), 1);
        assert!(guard.entries.contains_key(&key_b));
    }
}
