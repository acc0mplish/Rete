//! Byte-level audit log engine: framing, verification, tail recovery,
//! appending and retention/capacity deletion with anchor replacement.
//!
//! This module performs no filesystem IO. [`crate::storage::AuditLog`] wraps
//! these functions with `audit.lock`, fsync and atomic replacement.

use crate::error::{AuditError, CborError};
use crate::record::{
    AuditRecord, EVENT_CHAIN_ANCHOR, LOCAL_EVENTS, NO_REASON, ZERO_HASH, parse_anchor_summary,
};

/// Capacity cap: 64 MiB including framing prefixes, records and anchors.
pub const DEFAULT_CAP_BYTES: u64 = 67_108_864;
/// Retention period: 30 days in Unix seconds.
pub const DEFAULT_RETENTION_SECS: u64 = 2_592_000;
/// Capacity deletion target numerator: 4/5 of the cap (80%).
pub const CAPACITY_TARGET_NUMERATOR: u128 = 4;
/// Capacity deletion target denominator.
pub const CAPACITY_TARGET_DENOMINATOR: u128 = 5;

/// Returns `floor(cap_bytes * 4 / 5)`, the post-deletion capacity target.
pub fn capacity_target(cap_bytes: u64) -> u64 {
    ((u128::from(cap_bytes) * CAPACITY_TARGET_NUMERATOR) / CAPACITY_TARGET_DENOMINATOR) as u64
}

/// One complete frame parsed from the audit file.
#[derive(Clone, Debug)]
pub struct ParsedFrame<'a> {
    /// Offset of the 4-byte big-endian length prefix.
    pub frame_offset: usize,
    /// Complete frame bytes (length prefix plus CBOR body).
    pub raw: &'a [u8],
    /// CBOR body bytes.
    pub body: &'a [u8],
}

/// Result of decoding one complete frame.
#[derive(Clone, Debug)]
pub struct DecodedFrame<'a> {
    /// Framing information.
    pub frame: ParsedFrame<'a>,
    /// Decoded record, if CBOR decoding succeeded.
    pub record: Result<AuditRecord, CborError>,
}

/// Framing scan result over an audit file payload.
#[derive(Clone, Debug)]
pub struct Scan<'a> {
    /// Complete frames in file order.
    pub frames: Vec<DecodedFrame<'a>>,
    /// Offset where an incomplete trailing frame starts, if any.
    pub partial_tail_start: Option<usize>,
}

/// Reason one audit file failed verification.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum VerifyFailure {
    /// The file ends with an incomplete length prefix or body.
    TailPartial {
        /// Offset where the incomplete frame starts.
        offset: usize,
        /// Number of trailing bytes available.
        available: usize,
    },
    /// A complete frame did not decode as a nine-element audit record.
    InvalidRecord {
        /// Zero-based frame index.
        index: usize,
        /// Decoder error text.
        detail: String,
    },
    /// Event value was outside the frozen `0..=10` range.
    EventOutOfRange {
        /// Zero-based frame index.
        index: usize,
        /// Wire event value.
        event: u8,
    },
    /// Recomputed hash did not match the stored hash.
    HashMismatch {
        /// Zero-based frame index.
        index: usize,
    },
    /// A non-anchor record 0 did not use the all-zero genesis previous hash.
    GenesisLink {
        /// Zero-based frame index (always 0).
        index: usize,
    },
    /// Record `i` did not link to its predecessor under the frozen rules.
    ChainLink {
        /// Zero-based frame index.
        index: usize,
    },
    /// Event 10 appeared somewhere other than record 0.
    AnchorPosition {
        /// Zero-based frame index.
        index: usize,
    },
    /// More than one anchor record appeared.
    DuplicateAnchor {
        /// Number of anchor records found.
        count: usize,
    },
    /// An anchor's internal fields disagreed with its summary or fixed values.
    AnchorInternal {
        /// Zero-based frame index.
        index: usize,
        /// Which internal invariant failed.
        detail: &'static str,
    },
    /// A local event carried non-zero identifiers or a non-empty summary.
    LocalEventFields {
        /// Zero-based frame index.
        index: usize,
    },
}

/// Verification outcome with the frozen "last complete record reason" field.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct VerifyResult {
    /// True only when there is no partial tail and every frozen rule holds.
    pub valid: bool,
    /// All discovered rule violations.
    pub failures: Vec<VerifyFailure>,
    /// Number of complete frames found.
    pub complete_frames: usize,
    /// Reason field of the last decodable complete record, or 255.
    pub last_reason: u8,
    /// Offset of an incomplete trailing frame, if present.
    pub partial_tail_start: Option<usize>,
}

impl VerifyResult {
    /// Returns the first failure when verification failed.
    pub fn first_failure(&self) -> Option<&VerifyFailure> {
        self.failures.first()
    }
}

/// Outcome of the `recover` operation.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RecoverOutcome {
    /// File bytes after truncating any incomplete trailing frame.
    pub output: Vec<u8>,
    /// Number of bytes truncated from the tail.
    pub truncated_bytes: usize,
    /// Verification of the recovered bytes.
    pub verify: VerifyResult,
}

/// Outcome of appending records to raw file bytes.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AppendBytesOutcome {
    /// Payload with the new frames appended.
    pub output: Vec<u8>,
    /// Verification of the resulting bytes.
    pub verify: VerifyResult,
}

/// Outcome of applying the deletion table to raw file bytes.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DeleteOutcome {
    /// File bytes after tail recovery, deletion and anchor replacement.
    pub output: Vec<u8>,
    /// Number of whole frames deleted from the head.
    pub deleted_count: usize,
    /// Number of surviving original frames after the deletion prefix.
    pub retained_count: usize,
    /// Number of partial tail bytes truncated before deletion.
    pub truncated_tail_bytes: usize,
    /// New anchor written at the head when `deleted_count > 0`.
    pub anchor: Option<AuditRecord>,
    /// Verification of the output bytes.
    pub verify: VerifyResult,
}

impl DeleteOutcome {
    /// Returns whether the operation output passed verification.
    pub fn accepted(&self) -> bool {
        self.verify.valid
    }
}

/// Wraps a record in a u32 big-endian length prefix.
pub fn frame_record(record: &AuditRecord) -> Result<Vec<u8>, AuditError> {
    let cbor = record.to_cbor();
    let len = u32::try_from(cbor.len())
        .map_err(|_| AuditError::InvalidRecord("record exceeds u32 framing length".to_owned()))?;
    let mut frame = Vec::with_capacity(4 + cbor.len());
    frame.extend_from_slice(&len.to_be_bytes());
    frame.extend_from_slice(&cbor);
    Ok(frame)
}

/// Scans raw audit bytes into complete frames and an optional partial tail.
///
/// A tail is partial only when the last frame is truncated inside its 4-byte
/// length prefix or its declared body. A complete frame with invalid CBOR is
/// reported as a decode error, not a partial tail.
pub fn scan<'a>(bytes: &'a [u8]) -> Scan<'a> {
    let mut frames = Vec::new();
    let mut offset = 0usize;
    let mut partial_tail_start = None;
    while offset < bytes.len() {
        if bytes.len() - offset < 4 {
            partial_tail_start = Some(offset);
            break;
        }
        let len_bytes = &bytes[offset..offset + 4];
        let declared =
            u32::from_be_bytes([len_bytes[0], len_bytes[1], len_bytes[2], len_bytes[3]]) as usize;
        let body_start = offset + 4;
        let Some(body_end) = body_start.checked_add(declared) else {
            partial_tail_start = Some(offset);
            break;
        };
        if body_end > bytes.len() {
            partial_tail_start = Some(offset);
            break;
        }
        let body = &bytes[body_start..body_end];
        let raw = &bytes[offset..body_end];
        let record = AuditRecord::from_cbor(body);
        frames.push(DecodedFrame {
            frame: ParsedFrame {
                frame_offset: offset,
                raw,
                body,
            },
            record,
        });
        offset = body_end;
    }
    Scan {
        frames,
        partial_tail_start,
    }
}

/// Returns the reason of the last decodable complete record, or 255.
fn last_complete_reason(scan: &Scan<'_>) -> u8 {
    scan.frames
        .iter()
        .rev()
        .find_map(|frame| frame.record.as_ref().ok().map(|record| record.reason))
        .unwrap_or(NO_REASON)
}

/// Verifies raw audit file bytes against the frozen E-06 rules without
/// modifying the input.
pub fn verify_bytes(bytes: &[u8]) -> VerifyResult {
    let scanned = scan(bytes);
    let mut failures = Vec::new();
    let complete_frames = scanned.frames.len();
    let last_reason = last_complete_reason(&scanned);

    if let Some(offset) = scanned.partial_tail_start {
        failures.push(VerifyFailure::TailPartial {
            offset,
            available: bytes.len() - offset,
        });
    }

    let mut anchor_count = 0usize;
    for (index, frame) in scanned.frames.iter().enumerate() {
        let record = match &frame.record {
            Ok(record) => record,
            Err(error) => {
                failures.push(VerifyFailure::InvalidRecord {
                    index,
                    detail: error.to_string(),
                });
                continue;
            }
        };
        if record.event > EVENT_CHAIN_ANCHOR {
            failures.push(VerifyFailure::EventOutOfRange {
                index,
                event: record.event,
            });
        }
        if record.compute_hash() != record.hash {
            failures.push(VerifyFailure::HashMismatch { index });
        }
        if LOCAL_EVENTS.contains(&record.event)
            && (record.peer_device != [0u8; 16]
                || record.session_id != [0u8; 16]
                || !record.summary.is_empty())
        {
            failures.push(VerifyFailure::LocalEventFields { index });
        }

        let is_anchor = record.event == EVENT_CHAIN_ANCHOR;
        if is_anchor {
            anchor_count += 1;
            if index != 0 {
                failures.push(VerifyFailure::AnchorPosition { index });
            }
            if let Some(detail) = anchor_internal_error(record) {
                failures.push(VerifyFailure::AnchorInternal { index, detail });
            }
        } else if index == 0 && record.prev_hash != ZERO_HASH {
            failures.push(VerifyFailure::GenesisLink { index });
        }

        if index > 0 {
            match scanned.frames[index - 1].record.as_ref() {
                Err(_) => failures.push(VerifyFailure::ChainLink { index }),
                Ok(previous) => {
                    let linked = if index == 1 && previous.is_anchor() {
                        record.prev_hash == previous.hash || record.prev_hash == previous.prev_hash
                    } else {
                        record.prev_hash == previous.hash
                    };
                    if !linked {
                        failures.push(VerifyFailure::ChainLink { index });
                    }
                }
            }
        }
    }
    if anchor_count > 1 {
        failures.push(VerifyFailure::DuplicateAnchor {
            count: anchor_count,
        });
    }

    VerifyResult {
        valid: failures.is_empty(),
        failures,
        complete_frames,
        last_reason,
        partial_tail_start: scanned.partial_tail_start,
    }
}

fn anchor_internal_error(record: &AuditRecord) -> Option<&'static str> {
    if !record.module.is_empty() {
        return Some("anchor module must be empty");
    }
    if record.reason != NO_REASON {
        return Some("anchor reason must be 255");
    }
    if record.peer_device != [0u8; 16] || record.session_id != [0u8; 16] {
        return Some("anchor peer and session identifiers must be zero");
    }
    match parse_anchor_summary(&record.summary) {
        None => Some("anchor summary must be canonical [bstr 32, u64] inside a bstr"),
        Some((deleted_hash, deleted_timestamp)) => {
            if record.prev_hash != deleted_hash {
                return Some("anchor previous hash must equal the summary hash");
            }
            if record.timestamp != deleted_timestamp {
                return Some("anchor timestamp must equal the summary timestamp");
            }
            None
        }
    }
}

/// Truncates an incomplete trailing frame and verifies the remaining bytes.
pub fn recover_bytes(bytes: &[u8]) -> RecoverOutcome {
    let scanned = scan(bytes);
    match scanned.partial_tail_start {
        Some(offset) => {
            let output = bytes[..offset].to_vec();
            let truncated_bytes = bytes.len() - offset;
            let verify = verify_bytes(&output);
            RecoverOutcome {
                output,
                truncated_bytes,
                verify,
            }
        }
        None => RecoverOutcome {
            output: bytes.to_vec(),
            truncated_bytes: 0,
            verify: verify_bytes(bytes),
        },
    }
}

/// Appends records in canonical framed form without modifying the input slice.
///
/// The records' stored field and hash values are used verbatim, matching the
/// E-06 corpus append operation.
pub fn append_bytes(
    payload: &[u8],
    records: &[AuditRecord],
) -> Result<AppendBytesOutcome, AuditError> {
    let mut output = payload.to_vec();
    for record in records {
        output.extend_from_slice(&frame_record(record)?);
    }
    let verify = verify_bytes(&output);
    Ok(AppendBytesOutcome { output, verify })
}

/// Applies the E-06 deletion and anchor replacement table to raw audit bytes.
pub fn delete_bytes(
    payload: &[u8],
    now: u64,
    cap_bytes: u64,
    retention_secs: u64,
) -> DeleteOutcome {
    let scanned = scan(payload);
    let truncated_tail_bytes = scanned
        .partial_tail_start
        .map_or(0, |offset| payload.len() - offset);
    let recovered: &[u8] = match scanned.partial_tail_start {
        Some(offset) => &payload[..offset],
        None => payload,
    };

    // Re-scan the recovered bytes so complete frame offsets and raw slices are
    // relative to the output base.
    let recovered_scan = scan(recovered);
    if recovered_scan
        .frames
        .iter()
        .any(|frame| frame.record.is_err())
    {
        let verify = verify_bytes(recovered);
        return DeleteOutcome {
            output: recovered.to_vec(),
            deleted_count: 0,
            retained_count: recovered_scan.frames.len(),
            truncated_tail_bytes,
            anchor: None,
            verify,
        };
    }

    let records: Vec<&AuditRecord> = recovered_scan
        .frames
        .iter()
        .map(|frame| {
            frame
                .record
                .as_ref()
                .expect("decoded records checked above")
        })
        .collect();
    let frame_lens: Vec<u64> = recovered_scan
        .frames
        .iter()
        .map(|frame| frame.frame.raw.len() as u64)
        .collect();
    let n = records.len();
    let size_before = recovered.len() as u64;

    if n == 0 {
        let verify = verify_bytes(recovered);
        return DeleteOutcome {
            output: recovered.to_vec(),
            deleted_count: 0,
            retained_count: 0,
            truncated_tail_bytes,
            anchor: None,
            verify,
        };
    }

    // An anchor-only file is a valid log and is never re-deleted.
    if n == 1 && records[0].is_anchor() {
        let verify = verify_bytes(recovered);
        return DeleteOutcome {
            output: recovered.to_vec(),
            deleted_count: 0,
            retained_count: 1,
            truncated_tail_bytes,
            anchor: None,
            verify,
        };
    }

    let size_trigger = size_before > cap_bytes;
    let first_non_anchor = records.iter().position(|record| !record.is_anchor());
    let retention_trigger = first_non_anchor
        .map(|index| records[index].timestamp.saturating_add(retention_secs) <= now)
        .unwrap_or(false);

    if !size_trigger && !retention_trigger {
        let verify = verify_bytes(recovered);
        return DeleteOutcome {
            output: recovered.to_vec(),
            deleted_count: 0,
            retained_count: n,
            truncated_tail_bytes,
            anchor: None,
            verify,
        };
    }

    // Retention deletion target: the head prefix of non-anchor records (plus a
    // head anchor when one exists and is followed by non-anchor records).
    let mut delete_count = if retention_trigger {
        let mut count = 0usize;
        if records[0].is_anchor() {
            // Retention trigger guarantees a non-anchor record follows.
            count = 1;
        }
        while count < n {
            let record = records[count];
            if record.is_anchor() {
                break;
            }
            if record.timestamp.saturating_add(retention_secs) <= now {
                count += 1;
            } else {
                break;
            }
        }
        count
    } else {
        0
    };

    let target = capacity_target(cap_bytes);
    let mut suffix_sum = vec![0u64; n + 1];
    for index in (0..n).rev() {
        suffix_sum[index] = suffix_sum[index + 1].saturating_add(frame_lens[index]);
    }

    let size_after = |count: usize| -> u64 {
        if count == 0 {
            return size_before;
        }
        let anchor = AuditRecord::make_anchor(records[count - 1]);
        let anchor_len = frame_record(&anchor).map_or(0, |frame| frame.len() as u64);
        anchor_len.saturating_add(suffix_sum[count])
    };

    if size_trigger {
        while delete_count < n && size_after(delete_count) > target {
            delete_count += 1;
        }
    }

    if delete_count == 0 {
        let verify = verify_bytes(recovered);
        return DeleteOutcome {
            output: recovered.to_vec(),
            deleted_count: 0,
            retained_count: n,
            truncated_tail_bytes,
            anchor: None,
            verify,
        };
    }

    let anchor = AuditRecord::make_anchor(records[delete_count - 1]);
    let mut output = Vec::with_capacity(size_after(delete_count) as usize);
    match frame_record(&anchor) {
        Ok(frame) => output.extend_from_slice(&frame),
        Err(_) => {
            let verify = verify_bytes(recovered);
            return DeleteOutcome {
                output: recovered.to_vec(),
                deleted_count: 0,
                retained_count: n,
                truncated_tail_bytes,
                anchor: None,
                verify,
            };
        }
    }
    for frame in &recovered_scan.frames[delete_count..] {
        output.extend_from_slice(frame.frame.raw);
    }
    let verify = verify_bytes(&output);
    DeleteOutcome {
        output,
        deleted_count: delete_count,
        retained_count: n - delete_count,
        truncated_tail_bytes,
        anchor: Some(anchor),
        verify,
    }
}

/// Returns whether a raw record satisfies the fixed field rules for its event.
pub fn record_field_violation(record: &AuditRecord) -> Result<(), &'static str> {
    if record.event > EVENT_CHAIN_ANCHOR {
        return Err("event value outside 0..=10");
    }
    if record.is_anchor() {
        return anchor_internal_error(record).map_or(Ok(()), Err);
    }
    if LOCAL_EVENTS.contains(&record.event)
        && (record.peer_device != [0u8; 16]
            || record.session_id != [0u8; 16]
            || !record.summary.is_empty())
    {
        return Err("local event requires zero identifiers and an empty summary");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::record::anchor_summary;

    fn rec(prev: [u8; 32], ts: u64, event: u8, reason: u8) -> AuditRecord {
        let (module, peer, session, summary) = match event {
            3..=6 => ("", [0u8; 16], [0u8; 16], Vec::new()),
            10 => ("", [0u8; 16], [0u8; 16], anchor_summary(prev, ts)),
            _ => ("terminal", [1u8; 16], [2u8; 16], Vec::new()),
        };
        AuditRecord::chained(prev, ts, event, module, reason, peer, session, summary)
    }

    #[test]
    fn capacity_target_is_floor_of_four_fifths() {
        assert_eq!(capacity_target(DEFAULT_CAP_BYTES), 53_687_091);
        assert_eq!(capacity_target(100), 80);
        assert_eq!(capacity_target(4), 3);
        assert_eq!(capacity_target(0), 0);
    }

    #[test]
    fn empty_file_verifies_with_no_reason() {
        let result = verify_bytes(&[]);
        assert!(result.valid);
        assert_eq!(result.last_reason, NO_REASON);
        assert_eq!(result.complete_frames, 0);
    }

    #[test]
    fn partial_tail_is_rejected_by_verify_and_truncated_by_recover() {
        let first = rec(ZERO_HASH, 100, 0, 4);
        let mut bytes = frame_record(&first).unwrap();
        let complete_len = bytes.len();
        bytes.extend_from_slice(&58u32.to_be_bytes());
        bytes.extend_from_slice(&[0x80, 0x01]);
        assert!(!verify_bytes(&bytes).valid);
        assert_eq!(
            verify_bytes(&bytes).first_failure(),
            Some(&VerifyFailure::TailPartial {
                offset: complete_len,
                available: 6
            })
        );
        let recovered = recover_bytes(&bytes);
        assert_eq!(recovered.truncated_bytes, 6);
        assert!(recovered.verify.valid);
        assert_eq!(recovered.verify.last_reason, 4);
    }

    #[test]
    fn local_event_fields_are_enforced() {
        let bad = AuditRecord::with_hash(
            100,
            3,
            "",
            4,
            [1u8; 16],
            [0u8; 16],
            Vec::new(),
            ZERO_HASH,
            [0u8; 32],
        );
        let bad = AuditRecord {
            hash: bad.compute_hash(),
            ..bad
        };
        let result = verify_bytes(&frame_record(&bad).unwrap());
        assert!(
            result
                .failures
                .contains(&VerifyFailure::LocalEventFields { index: 0 })
        );
    }

    #[test]
    fn hash_chain_and_anchor_links_follow_frozen_rules() {
        let r0 = rec(ZERO_HASH, 100, 0, 4);
        let r1 = rec(r0.hash, 101, 2, 4);
        let mut bytes = frame_record(&r0).unwrap();
        bytes.extend_from_slice(&frame_record(&r1).unwrap());
        assert!(verify_bytes(&bytes).valid);

        // Anchor sharing the deleted tip.
        let anchor = AuditRecord::make_anchor(&r0);
        let shared = rec(anchor.prev_hash, 102, 2, 4);
        let mut anchored = frame_record(&anchor).unwrap();
        anchored.extend_from_slice(&frame_record(&shared).unwrap());
        assert!(verify_bytes(&anchored).valid);

        // Append after an anchor-only log links to the anchor hash.
        let after_anchor = rec(anchor.hash, 103, 0, 7);
        let mut anchor_only_append = frame_record(&anchor).unwrap();
        anchor_only_append.extend_from_slice(&frame_record(&after_anchor).unwrap());
        let result = verify_bytes(&anchor_only_append);
        assert!(result.valid, "{:?}", result.failures);

        // Any other previous hash breaks the link.
        let broken = rec([0x99; 32], 104, 0, 8);
        let mut broken_bytes = frame_record(&anchor).unwrap();
        broken_bytes.extend_from_slice(&frame_record(&broken).unwrap());
        assert!(!verify_bytes(&broken_bytes).valid);
    }
}
