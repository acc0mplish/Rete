//! SESSION 2 module envelope wire codec (PRD-2 section 8 and appendix G).
//!
//! The envelope header is an eight-element CBOR array: `[extension_id, kind,
//! wire_version, subsession_id, envelope_generation, negotiated,
//! refuse_reason, payload]`. Senders always write all eight elements with
//! explicit nulls for absent optional fields. Receivers accept definite arrays
//! of length 5..=8 (missing optional tail fields read as null), reject arrays
//! shorter than 5 as malformed, and skip trailing elements after the eighth.
//!
//! `ModuleControl` carries control kinds (Open, Accept, Refuse, Close) and
//! `ModuleBulk` carries Data. The kind number is a closed set; an unknown kind
//! is rejected by the header decoder and the frame is discarded without a
//! Refuse reply.

use minicbor::data::Type;
use minicbor::decode::{Decoder, Error as DecodeError};
use minicbor::encode::{Encoder, Error as EncodeError, Write};

use crate::SessionLane;

/// Closed envelope kind set (PRD-2 appendix G).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum EnvelopeKind {
    /// Open a module subsession.
    Open = 0,
    /// Accept an Open and carry negotiated constraints.
    Accept = 1,
    /// Refuse an Open or an Active subsession.
    Refuse = 2,
    /// Bulk Data frame.
    Data = 3,
    /// Close a subsession or acknowledge a Refuse.
    Close = 4,
}

impl EnvelopeKind {
    /// Wire value of this kind.
    pub const fn as_u8(self) -> u8 {
        self as u8
    }

    /// Decodes a known kind; values outside 0..=4 are unknown.
    pub const fn from_u8(value: u8) -> Option<Self> {
        match value {
            0 => Some(Self::Open),
            1 => Some(Self::Accept),
            2 => Some(Self::Refuse),
            3 => Some(Self::Data),
            4 => Some(Self::Close),
            _ => None,
        }
    }

    /// Control-lane kinds are Open, Accept, Refuse and Close.
    pub const fn is_control(self) -> bool {
        !matches!(self, Self::Data)
    }

    /// Only Data travels on the bulk lane.
    pub const fn is_bulk(self) -> bool {
        matches!(self, Self::Data)
    }
}

/// Negotiated constraints carried by Accept (header field 5).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Negotiated {
    /// Selected module wire version.
    pub selected_wire: u16,
    /// Read-only mode requested by policy/assessment.
    pub read_only: bool,
    /// Optional grant lifetime in seconds; zero is invalid on the wire.
    pub expires_in_secs: Option<u32>,
    /// Maximum concurrent subsessions; zero is invalid on the wire.
    pub subsession_limit: u8,
}

impl<C> minicbor::Encode<C> for Negotiated {
    fn encode<W: Write>(&self, e: &mut Encoder<W>, _: &mut C) -> Result<(), EncodeError<W::Error>> {
        e.array(4)?;
        e.u16(self.selected_wire)?;
        e.bool(self.read_only)?;
        match self.expires_in_secs {
            Some(secs) => {
                e.u32(secs)?;
            }
            None => {
                e.null()?;
            }
        }
        e.u8(self.subsession_limit)?;
        Ok(())
    }
}

impl<'b, C> minicbor::Decode<'b, C> for Negotiated {
    fn decode(d: &mut Decoder<'b>, _: &mut C) -> Result<Self, DecodeError> {
        decode_negotiated(d)
    }
}

fn decode_negotiated(d: &mut Decoder<'_>) -> Result<Negotiated, DecodeError> {
    let start = d.position();
    if d.array()? != Some(4) {
        return Err(
            DecodeError::message("negotiated must be a definite 4-element array").at(start),
        );
    }
    let selected_wire = d.u16()?;
    let read_only = d.bool()?;
    let expires_in_secs = if d.datatype()? == Type::Null {
        d.skip()?;
        None
    } else {
        Some(d.u32()?)
    };
    let subsession_limit = d.u8()?;
    Ok(Negotiated {
        selected_wire,
        read_only,
        expires_in_secs,
        subsession_limit,
    })
}

/// Envelope header (PRD-2 appendix G, eight fixed elements).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EnvelopeHeader {
    /// Owning module extension id.
    pub extension_id: u16,
    /// Envelope kind.
    pub kind: EnvelopeKind,
    /// Module wire version.
    pub wire_version: u16,
    /// Subsession id (controller-opened odd, host-opened even and nonzero).
    pub subsession_id: u32,
    /// Envelope generation, 1..=65535 (0 is invalid).
    pub envelope_generation: u16,
    /// Negotiated constraints (Accept only).
    pub negotiated: Option<Negotiated>,
    /// Refusal reason code (Refuse only).
    pub refuse_reason: Option<u8>,
    /// Opaque module payload.
    pub payload: Option<Vec<u8>>,
}

impl EnvelopeHeader {
    /// Fixed wire array length written by SESSION 2 senders.
    pub const WIRE_LEN: u64 = 8;
}

impl<C> minicbor::Encode<C> for EnvelopeHeader {
    fn encode<W: Write>(&self, e: &mut Encoder<W>, _: &mut C) -> Result<(), EncodeError<W::Error>> {
        e.array(Self::WIRE_LEN)?;
        e.u16(self.extension_id)?;
        e.u8(self.kind.as_u8())?;
        e.u16(self.wire_version)?;
        e.u32(self.subsession_id)?;
        e.u16(self.envelope_generation)?;
        match &self.negotiated {
            Some(n) => {
                e.array(4)?;
                e.u16(n.selected_wire)?;
                e.bool(n.read_only)?;
                match n.expires_in_secs {
                    Some(secs) => {
                        e.u32(secs)?;
                    }
                    None => {
                        e.null()?;
                    }
                }
                e.u8(n.subsession_limit)?;
            }
            None => {
                e.null()?;
            }
        }
        match self.refuse_reason {
            Some(reason) => {
                e.u8(reason)?;
            }
            None => {
                e.null()?;
            }
        }
        match &self.payload {
            Some(payload) => {
                e.bytes(payload)?;
            }
            None => {
                e.null()?;
            }
        }
        Ok(())
    }
}

impl<'b, C> minicbor::Decode<'b, C> for EnvelopeHeader {
    fn decode(d: &mut Decoder<'b>, _: &mut C) -> Result<Self, DecodeError> {
        decode_header_fields(d).map_err(|error| {
            let position = d.position();
            match error {
                HeaderError::Malformed => {
                    DecodeError::message("malformed envelope header").at(position)
                }
                HeaderError::UnknownKind(_) => {
                    DecodeError::message("unknown envelope kind").at(position)
                }
                HeaderError::ShortHeader(_) => {
                    DecodeError::message("short envelope header").at(position)
                }
            }
        })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum HeaderError {
    Malformed,
    UnknownKind(u8),
    ShortHeader(usize),
}

impl HeaderError {
    fn map_decode(self, position: usize) -> EnvelopeParseError {
        match self {
            HeaderError::Malformed => EnvelopeParseError::MalformedHeader(position),
            HeaderError::UnknownKind(kind) => EnvelopeParseError::UnknownKind(kind),
            HeaderError::ShortHeader(len) => EnvelopeParseError::ShortHeader(len),
        }
    }
}

fn decode_header_fields(d: &mut Decoder<'_>) -> Result<EnvelopeHeader, HeaderError> {
    let len = match d.array() {
        Ok(Some(len)) => len,
        Ok(None) | Err(_) => return Err(HeaderError::Malformed),
    };
    if len < 5 {
        return Err(HeaderError::ShortHeader(len as usize));
    }
    let extension_id = d.u16().map_err(|_| HeaderError::Malformed)?;
    let kind_raw = d.u8().map_err(|_| HeaderError::Malformed)?;
    let kind = EnvelopeKind::from_u8(kind_raw).ok_or(HeaderError::UnknownKind(kind_raw))?;
    let wire_version = d.u16().map_err(|_| HeaderError::Malformed)?;
    let subsession_id = d.u32().map_err(|_| HeaderError::Malformed)?;
    let envelope_generation = d.u16().map_err(|_| HeaderError::Malformed)?;
    let negotiated = if len >= 6 {
        if d.datatype().map_err(|_| HeaderError::Malformed)? == Type::Null {
            d.skip().map_err(|_| HeaderError::Malformed)?;
            None
        } else {
            Some(decode_negotiated(d).map_err(|_| HeaderError::Malformed)?)
        }
    } else {
        None
    };
    let refuse_reason = if len >= 7 {
        if d.datatype().map_err(|_| HeaderError::Malformed)? == Type::Null {
            d.skip().map_err(|_| HeaderError::Malformed)?;
            None
        } else {
            Some(d.u8().map_err(|_| HeaderError::Malformed)?)
        }
    } else {
        None
    };
    let payload = if len >= 8 {
        if d.datatype().map_err(|_| HeaderError::Malformed)? == Type::Null {
            d.skip().map_err(|_| HeaderError::Malformed)?;
            None
        } else {
            Some(d.bytes().map_err(|_| HeaderError::Malformed)?.to_vec())
        }
    } else {
        None
    };
    if len > 8 {
        for _ in 8..len {
            d.skip().map_err(|_| HeaderError::Malformed)?;
        }
    }
    Ok(EnvelopeHeader {
        extension_id,
        kind,
        wire_version,
        subsession_id,
        envelope_generation,
        negotiated,
        refuse_reason,
        payload,
    })
}

/// Message direction of a decoded envelope variant.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MessageDirection {
    /// Host to controller message (`HostMsg`).
    Host,
    /// Controller to host message (`ControllerMsg`).
    Controller,
}

/// Decoded envelope variant wrapper.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EnvelopeMessage {
    /// Top-level message direction.
    pub direction: MessageDirection,
    /// Top-level variant number.
    pub variant: u16,
    /// Lane chosen by the variant number.
    pub lane: SessionLane,
    /// Envelope header payload.
    pub header: EnvelopeHeader,
}

/// Why an envelope message could not be parsed as a well-formed header.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EnvelopeParseError {
    /// Malformed wrapper or header CBOR (M-01).
    MalformedHeader(usize),
    /// Header kind outside 0..=4 (M-02).
    UnknownKind(u8),
    /// Header array shorter than five required elements (M-03).
    ShortHeader(usize),
    /// Top-level variant is not one of the four envelope variants.
    NotEnvelopeVariant(i64),
}

/// Parses a top-level `HostMsg` or `ControllerMsg` envelope variant.
///
/// The wrapper must be `[variant, [header]]`. Trailing header elements after
/// the eighth are skipped by the header decoder.
pub fn parse_envelope_message(payload: &[u8]) -> Result<EnvelopeMessage, EnvelopeParseError> {
    let mut d = Decoder::new(payload);
    let top = match d.array() {
        Ok(Some(2)) => 2,
        _ => return Err(EnvelopeParseError::MalformedHeader(0)),
    };
    let _ = top;
    let variant = match d.u16() {
        Ok(v) => v,
        Err(_) => return Err(EnvelopeParseError::MalformedHeader(d.position())),
    };
    let (direction, lane) = match variant {
        29 => (MessageDirection::Host, SessionLane::Control),
        30 => (MessageDirection::Host, SessionLane::Bulk),
        25 => (MessageDirection::Controller, SessionLane::Control),
        26 => (MessageDirection::Controller, SessionLane::Bulk),
        _ => return Err(EnvelopeParseError::NotEnvelopeVariant(i64::from(variant))),
    };
    let inner = match d.array() {
        Ok(Some(1)) => 1,
        _ => return Err(EnvelopeParseError::MalformedHeader(d.position())),
    };
    let _ = inner;
    let header = decode_header_fields(&mut d).map_err(|error| error.map_decode(d.position()))?;
    if d.position() != payload.len() {
        return Err(EnvelopeParseError::MalformedHeader(d.position()));
    }
    Ok(EnvelopeMessage {
        direction,
        variant,
        lane,
        header,
    })
}

/// Refusal reason code names from PRD-2 appendix G.
pub const REASON_NAMES: &[(u8, &str)] = &[
    (1, "not_included"),
    (2, "disabled_local"),
    (3, "dependency_unavailable"),
    (4, "policy_denied"),
    (5, "approval_denied"),
    (6, "entitlement_required"),
    (7, "entitlement_expired"),
    (8, "peer_unsupported"),
    (9, "platform_unavailable"),
    (10, "module_busy"),
    (11, "session_mode_forbidden"),
    (12, "quota_exceeded"),
    (13, "audit_unavailable"),
    (14, "temporarily_unavailable"),
];

/// Longest refusal reason code name (used for Close payload bounds).
pub const MAX_REASON_NAME_LEN: usize = 22;

/// Returns the appendix G name for a reason code.
pub fn reason_name(code: u8) -> Option<&'static str> {
    REASON_NAMES
        .iter()
        .find_map(|(value, name)| (*value == code).then_some(*name))
}

/// Resolves an appendix G reason code name.
pub fn reason_code_from_name(name: &str) -> Option<u8> {
    REASON_NAMES
        .iter()
        .find_map(|(value, candidate)| (*candidate == name).then_some(*value))
}

/// Normalizes a received Refuse reason code.
///
/// Unknown values and the reserved `quota_exceeded` (12) value map to
/// `temporarily_unavailable` (14).
pub const fn normalize_refuse_reason(code: u8) -> u8 {
    if code == 12 || code < 1 || code > 14 {
        14
    } else {
        code
    }
}

/// Parsed Close payload.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ClosePayload {
    /// Close had a null payload (plain close).
    Absent,
    /// Close carried a reason code name; unknown names are normalized to 14.
    Reason(u8),
}

/// Parses a Close payload according to appendix G.
///
/// Null is allowed. Non-null bytes must be one reason code name in UTF-8; any
/// other bytes (invalid UTF-8, unknown string, trailing data, overlong name)
/// normalize to `temporarily_unavailable` (14) while still closing.
pub fn parse_close_payload(payload: Option<&[u8]>) -> ClosePayload {
    let Some(bytes) = payload else {
        return ClosePayload::Absent;
    };
    if bytes.len() > MAX_REASON_NAME_LEN {
        return ClosePayload::Reason(14);
    }
    let Ok(text) = std::str::from_utf8(bytes) else {
        return ClosePayload::Reason(14);
    };
    ClosePayload::Reason(reason_code_from_name(text).unwrap_or(14))
}

/// Canonical CBOR key ordering for module Open parameters.
///
/// Keys are text strings sorted by encoded byte length, then bytewise. A second
/// key must be strictly greater than the first, so duplicates fail. Definite
/// lengths, shortest integer encodings and nested container depth of at most
/// four are required.
fn read_head(bytes: &[u8], pos: usize) -> Option<(u8, u8, u64, usize)> {
    let first = *bytes.get(pos)?;
    let major = first >> 5;
    let ai = first & 0x1f;
    match ai {
        0..=23 => Some((major, ai, u64::from(ai), 1)),
        24 => {
            let value = u64::from(*bytes.get(pos + 1)?);
            if value < 24 {
                return None;
            }
            Some((major, ai, value, 2))
        }
        25 => {
            let slice: [u8; 2] = bytes.get(pos + 1..pos + 3)?.try_into().ok()?;
            let value = u64::from(u16::from_be_bytes(slice));
            if value < 256 {
                return None;
            }
            Some((major, ai, value, 3))
        }
        26 => {
            let slice: [u8; 4] = bytes.get(pos + 1..pos + 5)?.try_into().ok()?;
            let value = u64::from(u32::from_be_bytes(slice));
            if value < 65_536 {
                return None;
            }
            Some((major, ai, value, 5))
        }
        27 => {
            let slice: [u8; 8] = bytes.get(pos + 1..pos + 9)?.try_into().ok()?;
            let value = u64::from_be_bytes(slice);
            if value < (1u64 << 32) {
                return None;
            }
            Some((major, ai, value, 9))
        }
        _ => None,
    }
}

const MAX_PARAM_DEPTH: usize = 4;

fn parse_cbor_item(bytes: &[u8], pos: &mut usize, container_depth: usize) -> bool {
    let Some((major, ai, value, head_len)) = read_head(bytes, *pos) else {
        return false;
    };
    *pos += head_len;
    match major {
        0 | 1 => true,
        2 => {
            let Ok(len) = usize::try_from(value) else {
                return false;
            };
            if bytes.len().saturating_sub(*pos) < len {
                return false;
            }
            *pos += len;
            true
        }
        3 => {
            let Ok(len) = usize::try_from(value) else {
                return false;
            };
            if bytes.len().saturating_sub(*pos) < len {
                return false;
            }
            if std::str::from_utf8(&bytes[*pos..*pos + len]).is_err() {
                return false;
            }
            *pos += len;
            true
        }
        4 => {
            if container_depth > MAX_PARAM_DEPTH {
                return false;
            }
            for _ in 0..value {
                if !parse_cbor_item(bytes, pos, container_depth + 1) {
                    return false;
                }
            }
            true
        }
        5 => {
            if container_depth > MAX_PARAM_DEPTH {
                return false;
            }
            parse_cbor_map_body(bytes, pos, value, container_depth)
        }
        6 => false,
        7 => match ai {
            0..=23 => true,
            24 => value >= 32,
            25..=27 => true,
            _ => false,
        },
        _ => false,
    }
}

fn parse_cbor_map_body(bytes: &[u8], pos: &mut usize, count: u64, depth: usize) -> bool {
    let mut previous: Option<&[u8]> = None;
    for _ in 0..count {
        let key_start = *pos;
        let Some((major, _ai, value, head_len)) = read_head(bytes, *pos) else {
            return false;
        };
        if major != 3 {
            return false;
        }
        let Ok(len) = usize::try_from(value) else {
            return false;
        };
        let key_end = match key_start
            .checked_add(head_len)
            .and_then(|start| start.checked_add(len))
        {
            Some(end) if end <= bytes.len() => end,
            _ => return false,
        };
        if std::str::from_utf8(&bytes[key_start + head_len..key_end]).is_err() {
            return false;
        }
        let key_bytes = &bytes[key_start..key_end];
        if let Some(prev) = previous {
            if key_bytes.len() < prev.len() || (key_bytes.len() == prev.len() && key_bytes <= prev)
            {
                return false;
            }
        }
        previous = Some(key_bytes);
        *pos = key_end;
        if !parse_cbor_item(bytes, pos, depth + 1) {
            return false;
        }
    }
    true
}

/// Returns true when `bytes` is one canonical CBOR map (Open parameters).
///
/// The map may be empty (`0xa0`). Keys must be text strings sorted by encoded
/// byte length and then bytewise, with no duplicates. Indefinite lengths,
/// non-minimal integer encodings, trailing bytes and container nesting deeper
/// than four are rejected.
pub fn is_canonical_cbor_map(bytes: &[u8]) -> bool {
    let Some((major, _ai, count, head_len)) = read_head(bytes, 0) else {
        return false;
    };
    if major != 5 {
        return false;
    }
    let mut pos = head_len;
    if !parse_cbor_map_body(bytes, &mut pos, count, 1) {
        return false;
    }
    pos == bytes.len()
}

/// Returns true when an encoded header payload has a canonical map shape for
/// an Open frame.
pub fn open_payload_is_valid(payload: Option<&[u8]>) -> bool {
    payload.is_some_and(is_canonical_cbor_map)
}

/// Returns true when the raw kind byte is one of the five known kinds.
pub fn is_known_kind(kind: u8) -> bool {
    EnvelopeKind::from_u8(kind).is_some()
}
