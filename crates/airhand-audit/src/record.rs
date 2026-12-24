//! Frozen audit record format, hash chain and anchor construction.
//!
//! PRD-3 format freeze:
//! `[timestamp u64, event u8, module String, reason u8, peer_device bstr 16,
//! session_id bstr 16, summary bstr, prev_hash bstr 32, hash bstr 32]`.
//! The hash is `SHA-256(prev_hash || canonical CBOR(array of the first eight
//! elements with the array header rewritten to 8))`.

use sha2::{Digest, Sha256};

use crate::cbor::{Encoder, Value, decode_canonical};
use crate::error::CborError;

/// Number of elements in a framed audit record.
pub const RECORD_ELEMENTS: usize = 9;
/// Number of elements covered by the record hash.
pub const HASH_INPUT_ELEMENTS: usize = 8;
/// Genesis previous hash: 32 zero bytes.
pub const ZERO_HASH: [u8; 32] = [0u8; 32];
/// Anchor event value.
pub const EVENT_CHAIN_ANCHOR: u8 = 10;
/// "No reason" value.
pub const NO_REASON: u8 = 255;
/// Local event values that require zero peer/session identifiers and an empty summary.
pub const LOCAL_EVENTS: [u8; 4] = [3, 4, 5, 6];

/// One audit record in the frozen nine-element layout.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AuditRecord {
    /// Unix timestamp in seconds.
    pub timestamp: u64,
    /// PRD-3 audit event value (`0..=10` for valid records).
    pub event: u8,
    /// Module identifier, or the empty string for local and anchor records.
    pub module: String,
    /// Reason code value, or [`NO_REASON`] (255).
    pub reason: u8,
    /// Peer public-key hash prefix (16 bytes).
    pub peer_device: [u8; 16],
    /// Session identifier (16 bytes).
    pub session_id: [u8; 16],
    /// Summary bytes.
    pub summary: Vec<u8>,
    /// Previous record hash (32 bytes).
    pub prev_hash: [u8; 32],
    /// Stored record hash (32 bytes).
    pub hash: [u8; 32],
}

impl AuditRecord {
    /// Creates a record and computes its hash from the supplied previous hash.
    #[allow(clippy::too_many_arguments)]
    pub fn chained(
        prev_hash: [u8; 32],
        timestamp: u64,
        event: u8,
        module: impl Into<String>,
        reason: u8,
        peer_device: [u8; 16],
        session_id: [u8; 16],
        summary: Vec<u8>,
    ) -> Self {
        let mut record = Self {
            timestamp,
            event,
            module: module.into(),
            reason,
            peer_device,
            session_id,
            summary,
            prev_hash,
            hash: ZERO_HASH,
        };
        record.hash = record.compute_hash();
        record
    }

    /// Creates a record with an explicit stored hash (used by corpus loaders).
    #[allow(clippy::too_many_arguments)]
    pub fn with_hash(
        timestamp: u64,
        event: u8,
        module: impl Into<String>,
        reason: u8,
        peer_device: [u8; 16],
        session_id: [u8; 16],
        summary: Vec<u8>,
        prev_hash: [u8; 32],
        hash: [u8; 32],
    ) -> Self {
        Self {
            timestamp,
            event,
            module: module.into(),
            reason,
            peer_device,
            session_id,
            summary,
            prev_hash,
            hash,
        }
    }

    /// Returns whether this record is a chain anchor (event 10).
    pub fn is_anchor(&self) -> bool {
        self.event == EVENT_CHAIN_ANCHOR
    }

    /// Returns whether the event value is one of the frozen local events.
    pub fn is_local_event(&self) -> bool {
        LOCAL_EVENTS.contains(&self.event)
    }

    /// Encodes the canonical CBOR for the first eight elements with an array
    /// header rewritten to eight elements.
    pub fn hash_input_prefix(&self) -> Vec<u8> {
        let mut encoder = Encoder::new();
        encoder.array(HASH_INPUT_ELEMENTS);
        encoder.uint(self.timestamp);
        encoder.uint(u64::from(self.event));
        encoder.text(&self.module);
        encoder.uint(u64::from(self.reason));
        encoder.bytes(&self.peer_device);
        encoder.bytes(&self.session_id);
        encoder.bytes(&self.summary);
        encoder.bytes(&self.prev_hash);
        encoder.into_bytes()
    }

    /// Computes the record hash from `self.prev_hash` and the first eight fields.
    pub fn compute_hash(&self) -> [u8; 32] {
        let mut hasher = Sha256::new();
        hasher.update(self.prev_hash);
        hasher.update(self.hash_input_prefix());
        hasher.finalize().into()
    }

    /// Encodes the record as a canonical nine-element CBOR array.
    pub fn to_cbor(&self) -> Vec<u8> {
        let mut encoder = Encoder::new();
        encoder.array(RECORD_ELEMENTS);
        encoder.uint(self.timestamp);
        encoder.uint(u64::from(self.event));
        encoder.text(&self.module);
        encoder.uint(u64::from(self.reason));
        encoder.bytes(&self.peer_device);
        encoder.bytes(&self.session_id);
        encoder.bytes(&self.summary);
        encoder.bytes(&self.prev_hash);
        encoder.bytes(&self.hash);
        encoder.into_bytes()
    }

    /// Decodes one canonical nine-element CBOR record.
    pub fn from_cbor(bytes: &[u8]) -> Result<Self, CborError> {
        let value = decode_canonical(bytes)?;
        Self::from_value(&value)
    }

    /// Converts a decoded CBOR value into an audit record.
    pub fn from_value(value: &Value) -> Result<Self, CborError> {
        let items = value
            .as_array()
            .ok_or_else(|| CborError::Unsupported("audit record must be an array".to_owned()))?;
        if items.len() != RECORD_ELEMENTS {
            return Err(CborError::Unsupported(format!(
                "audit record must have {RECORD_ELEMENTS} elements, found {}",
                items.len()
            )));
        }
        let timestamp = expect_uint(&items[0], "timestamp")?;
        let event = expect_u8(&items[1], "event")?;
        let module = expect_text(&items[2], "module")?.to_owned();
        let reason = expect_u8(&items[3], "reason")?;
        let peer_device = expect_bstr_fixed::<16>(&items[4], "peer device")?;
        let session_id = expect_bstr_fixed::<16>(&items[5], "session id")?;
        let summary = expect_bytes(&items[6], "summary")?.to_vec();
        let prev_hash = expect_bstr_fixed::<32>(&items[7], "previous hash")?;
        let hash = expect_bstr_fixed::<32>(&items[8], "hash")?;
        Ok(Self {
            timestamp,
            event,
            module,
            reason,
            peer_device,
            session_id,
            summary,
            prev_hash,
            hash,
        })
    }

    /// Builds the replacement anchor for a deletion prefix.
    pub fn make_anchor(deleted_last: &AuditRecord) -> Self {
        let summary = anchor_summary(deleted_last.hash, deleted_last.timestamp);
        Self::chained(
            deleted_last.hash,
            deleted_last.timestamp,
            EVENT_CHAIN_ANCHOR,
            "",
            NO_REASON,
            [0u8; 16],
            [0u8; 16],
            summary,
        )
    }

    /// Builds an anchor input directly from a deleted hash and timestamp.
    pub fn anchor_from_parts(deleted_hash: [u8; 32], deleted_timestamp: u64) -> Self {
        Self::chained(
            deleted_hash,
            deleted_timestamp,
            EVENT_CHAIN_ANCHOR,
            "",
            NO_REASON,
            [0u8; 16],
            [0u8; 16],
            anchor_summary(deleted_hash, deleted_timestamp),
        )
    }
}

/// Encodes the frozen `[bytes u64, secs u64]` session summary payload.
pub fn aggregate_summary(bytes: u64, secs: u64) -> Vec<u8> {
    let mut encoder = Encoder::new();
    encoder.array(2);
    encoder.uint(bytes);
    encoder.uint(secs);
    encoder.into_bytes()
}

/// Encodes the anchor summary `[deleted hash bstr 32, deleted timestamp u64]`.
pub fn anchor_summary(deleted_hash: [u8; 32], deleted_timestamp: u64) -> Vec<u8> {
    let mut encoder = Encoder::new();
    encoder.array(2);
    encoder.bytes(&deleted_hash);
    encoder.uint(deleted_timestamp);
    encoder.into_bytes()
}

/// Parses an anchor summary payload, enforcing the canonical two-element array
/// of a 32-byte hash and a u64 timestamp with no trailing bytes.
pub fn parse_anchor_summary(summary: &[u8]) -> Option<([u8; 32], u64)> {
    let value = decode_canonical(summary).ok()?;
    let items = value.as_array()?;
    if items.len() != 2 {
        return None;
    }
    let hash = expect_bstr_fixed::<32>(&items[0], "anchor deleted hash").ok()?;
    let timestamp = expect_uint(&items[1], "anchor deleted timestamp").ok()?;
    Some((hash, timestamp))
}

/// Parses a `[bytes u64, secs u64]` session summary payload.
pub fn parse_aggregate_summary(summary: &[u8]) -> Option<(u64, u64)> {
    let value = decode_canonical(summary).ok()?;
    let items = value.as_array()?;
    if items.len() != 2 {
        return None;
    }
    Some((
        expect_uint(&items[0], "summary bytes").ok()?,
        expect_uint(&items[1], "summary secs").ok()?,
    ))
}

/// Returns the wire value for an optional reason code.
pub fn reason_value(reason: Option<airhand_module::reason::ReasonCode>) -> u8 {
    reason.map_or(NO_REASON, |code| code.as_u8())
}

fn expect_uint(value: &Value, field: &str) -> Result<u64, CborError> {
    value.as_u64().ok_or_else(|| {
        CborError::Unsupported(format!("audit record {field} must be an unsigned integer"))
    })
}

fn expect_u8(value: &Value, field: &str) -> Result<u8, CborError> {
    let number = expect_uint(value, field)?;
    u8::try_from(number)
        .map_err(|_| CborError::Unsupported(format!("audit record {field} must fit in u8")))
}

fn expect_text<'a>(value: &'a Value, field: &str) -> Result<&'a str, CborError> {
    value.as_text().ok_or_else(|| {
        CborError::Unsupported(format!("audit record {field} must be a text string"))
    })
}

fn expect_bytes<'a>(value: &'a Value, field: &str) -> Result<&'a [u8], CborError> {
    value.as_bytes().ok_or_else(|| {
        CborError::Unsupported(format!("audit record {field} must be a byte string"))
    })
}

fn expect_bstr_fixed<const N: usize>(value: &Value, field: &str) -> Result<[u8; N], CborError> {
    let bytes = expect_bytes(value, field)?;
    if bytes.len() != N {
        return Err(CborError::Unsupported(format!(
            "audit record {field} must be {N} bytes, found {}",
            bytes.len()
        )));
    }
    let mut out = [0u8; N];
    out.copy_from_slice(bytes);
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cbor::encode_canonical;

    fn sample_record() -> AuditRecord {
        AuditRecord::chained(
            ZERO_HASH,
            1_700_000_000,
            0,
            "terminal",
            4,
            [0x11; 16],
            [0x22; 16],
            Vec::new(),
        )
    }

    #[test]
    fn hash_covers_previous_hash_and_first_eight_fields() {
        let record = sample_record();
        assert_eq!(record.hash, record.compute_hash());
        assert_ne!(record.hash, ZERO_HASH);
        let cbor = record.to_cbor();
        let decoded = AuditRecord::from_cbor(&cbor).unwrap();
        assert_eq!(decoded, record);
        // The hash input is an 8-element array, not the 9-element record.
        assert_eq!(record.hash_input_prefix()[0], 0x88);
        assert_eq!(cbor[0], 0x89);
        let mut hasher = Sha256::new();
        hasher.update(ZERO_HASH);
        hasher.update(record.hash_input_prefix());
        let expected: [u8; 32] = hasher.finalize().into();
        assert_eq!(record.hash, expected);
    }

    #[test]
    fn anchor_summary_and_internal_fields_round_trip() {
        let deleted_hash = [0xab; 32];
        let summary = anchor_summary(deleted_hash, 1_700_000_123);
        assert_eq!(
            parse_anchor_summary(&summary),
            Some((deleted_hash, 1_700_000_123))
        );
        let anchor = AuditRecord::anchor_from_parts(deleted_hash, 1_700_000_123);
        assert!(anchor.is_anchor());
        assert_eq!(anchor.timestamp, 1_700_000_123);
        assert_eq!(anchor.prev_hash, deleted_hash);
        assert_eq!(anchor.module, "");
        assert_eq!(anchor.reason, NO_REASON);
        assert_eq!(anchor.peer_device, [0u8; 16]);
        assert_eq!(anchor.session_id, [0u8; 16]);
        assert_eq!(
            parse_anchor_summary(&anchor.summary),
            Some((deleted_hash, 1_700_000_123))
        );
        assert_eq!(anchor.hash, anchor.compute_hash());
    }

    #[test]
    fn aggregate_summary_round_trips() {
        let summary = aggregate_summary(1234, 60);
        assert_eq!(parse_aggregate_summary(&summary), Some((1234, 60)));
        assert_eq!(
            encode_canonical(&Value::Bytes(summary.clone())).unwrap()[0],
            0x46
        );
    }
}
