//! SESSION 2 capability-protocol wire codecs (PRD-2 section 8, appendices D and G).
//!
//! Approval and refusal messages are new top-level variants whose payload is a
//! single `#[n(0)]` field holding a nested array. A payload array with the
//! wrong element count or element types discards only that message: the
//! session stays open and the discard is reported with its audit event type.

use minicbor::decode::{Decoder, Error as DecodeError};
use minicbor::encode::{Encoder, Error as EncodeError, Write};
use minicbor::{Decode, Encode};

use crate::framing::{self, Decoded, FrameError};
use crate::session::{ControllerMsg, HostMsg};

/// Audit event type recorded when a malformed new-variant message is discarded.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DiscardAudit {
    /// Approval-related message discard (`approval` audit event type).
    Approval,
    /// Module refusal message discard (`module` audit event type).
    Module,
}

impl DiscardAudit {
    /// Lowercase PRD-1 audit event type name.
    pub const fn as_str(self) -> &'static str {
        match self {
            DiscardAudit::Approval => "approval",
            DiscardAudit::Module => "module",
        }
    }
}

/// A known message discarded because its nested payload array is malformed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Discarded {
    /// Top-level variant number from the wire.
    pub variant: i64,
    /// Message name used for diagnostics and audit records.
    pub message: &'static str,
    /// Audit event type to record for the discard.
    pub audit: DiscardAudit,
}

/// Result of decoding a session message with the new-variant discard rule.
#[derive(Debug)]
pub enum SessionDecoded<T> {
    /// A well-formed known message.
    Msg(T),
    /// A top-level variant this version does not know: skip it.
    Unknown(i64),
    /// A known new variant with a malformed payload array: discard only it.
    Discarded(Discarded),
}

/// Decodes session messages while keeping the session alive for malformed
/// payloads of new variants listed in PRD-2 appendix D.
pub trait SessionMessage: for<'b> Decode<'b, ()> + Sized {
    /// Decode one payload using the session discard rule.
    fn decode_session(payload: &[u8]) -> Result<SessionDecoded<Self>, FrameError>;
}

/// `ApprovalNotice` payload: `[request_id: bstr 16, extension_id: u16,
/// subsession_id: u32, approval_generation: u16, terminal_id: u32, state: u8]`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ApprovalNotice {
    /// Session-unique approval request identifier (16 bytes).
    pub request_id: [u8; 16],
    /// Owning module extension id (PRD-2 appendix C).
    pub extension_id: u16,
    /// Envelope subsession id, or 0 for standalone and existing variants.
    pub subsession_id: u32,
    /// Generation of this notice (1 is the first value; 0 is invalid).
    pub approval_generation: u16,
    /// Controller-allocated terminal id, or 0 for non-terminal requests.
    pub terminal_id: u32,
    /// 0 = pending, 1 = approved, 2 = denied, 3 = expired.
    pub state: u8,
}

impl<C> Encode<C> for ApprovalNotice {
    fn encode<W: Write>(&self, e: &mut Encoder<W>, _: &mut C) -> Result<(), EncodeError<W::Error>> {
        e.array(6)?;
        e.bytes(&self.request_id)?;
        e.u16(self.extension_id)?;
        e.u32(self.subsession_id)?;
        e.u16(self.approval_generation)?;
        e.u32(self.terminal_id)?;
        e.u8(self.state)?;
        Ok(())
    }
}

impl<'b, C> Decode<'b, C> for ApprovalNotice {
    fn decode(d: &mut Decoder<'b>, _: &mut C) -> Result<Self, DecodeError> {
        let p = d.position();
        if d.array()? != Some(6) {
            return Err(DecodeError::message(
                "ApprovalNotice payload must be a definite 6-element array",
            )
            .at(p));
        }
        let request_id: [u8; 16] = d
            .bytes()?
            .try_into()
            .map_err(|_| DecodeError::message("request_id must be 16 bytes").at(p))?;
        Ok(ApprovalNotice {
            request_id,
            extension_id: d.u16()?,
            subsession_id: d.u32()?,
            approval_generation: d.u16()?,
            terminal_id: d.u32()?,
            state: d.u8()?,
        })
    }
}

/// Reserved `request_id` for host-issued screen capture approval notices.
/// Capture approvals reuse the existing frozen `HostMsg::ApprovalNotice`
/// envelope; no module owns them (`CAPTURE_APPROVAL_EXTENSION_ID` is zero).
pub const CAPTURE_APPROVAL_REQUEST_ID: [u8; 16] = *b"RETE-CAP\0\0\0\0\0\0\0\0";
/// Extension id carried by capture approval notices (no module owns them).
pub const CAPTURE_APPROVAL_EXTENSION_ID: u16 = 0;
/// `ApprovalNotice.state` for an issued capture approval.
pub const CAPTURE_APPROVAL_STATE_APPROVED: u8 = 1;
/// `ApprovalNotice.state` for a withdrawn capture approval.
pub const CAPTURE_APPROVAL_STATE_REVOKED: u8 = 2;

/// Host-issued capture approval for one display surface on this connection.
///
/// Encoding on the existing [`ApprovalNotice`] payload:
/// - `subsession_id`: display index (`0..=255`)
/// - `terminal_id`: surface serial chosen by the host
/// - `approval_generation`: non-zero grant generation
/// - `state`: `1` approved; `0`/`2`/`3` withdrawn
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CaptureApprovalNotice {
    pub display: u8,
    pub surface: u32,
    pub grant: u16,
    pub approved: bool,
}

impl CaptureApprovalNotice {
    pub const fn new(display: u8, surface: u32, grant: u16, approved: bool) -> Self {
        Self {
            display,
            surface,
            grant,
            approved,
        }
    }

    /// Encodes this capture approval into the existing approval-notice wire payload.
    pub const fn into_approval_notice(self) -> ApprovalNotice {
        ApprovalNotice {
            request_id: CAPTURE_APPROVAL_REQUEST_ID,
            extension_id: CAPTURE_APPROVAL_EXTENSION_ID,
            subsession_id: self.display as u32,
            approval_generation: self.grant,
            terminal_id: self.surface,
            state: if self.approved {
                CAPTURE_APPROVAL_STATE_APPROVED
            } else {
                CAPTURE_APPROVAL_STATE_REVOKED
            },
        }
    }

    /// Decodes a capture approval notice; returns `None` for other approvals
    /// and malformed capture payloads so they stay ignored.
    pub const fn from_approval_notice(notice: &ApprovalNotice) -> Option<Self> {
        if !matches_request_id(&notice.request_id)
            || notice.extension_id != CAPTURE_APPROVAL_EXTENSION_ID
            || notice.approval_generation == 0
            || notice.subsession_id > u8::MAX as u32
        {
            return None;
        }
        let approved = match notice.state {
            CAPTURE_APPROVAL_STATE_APPROVED => true,
            0 | CAPTURE_APPROVAL_STATE_REVOKED | 3 => false,
            _ => return None,
        };
        Some(Self {
            display: notice.subsession_id as u8,
            surface: notice.terminal_id,
            grant: notice.approval_generation,
            approved,
        })
    }
}

const fn matches_request_id(request_id: &[u8; 16]) -> bool {
    let mut i = 0;
    while i < 16 {
        if request_id[i] != CAPTURE_APPROVAL_REQUEST_ID[i] {
            return false;
        }
        i += 1;
    }
    true
}

/// `ApprovalCancel` payload: `[request_id: bstr 16, extension_id: u16]`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ApprovalCancel {
    /// Request to cancel; all-zero cancels every pending request of the module.
    pub request_id: [u8; 16],
    /// Owning module extension id (PRD-2 appendix C).
    pub extension_id: u16,
}

impl<C> Encode<C> for ApprovalCancel {
    fn encode<W: Write>(&self, e: &mut Encoder<W>, _: &mut C) -> Result<(), EncodeError<W::Error>> {
        e.array(2)?;
        e.bytes(&self.request_id)?;
        e.u16(self.extension_id)?;
        Ok(())
    }
}

impl<'b, C> Decode<'b, C> for ApprovalCancel {
    fn decode(d: &mut Decoder<'b>, _: &mut C) -> Result<Self, DecodeError> {
        let p = d.position();
        if d.array()? != Some(2) {
            return Err(DecodeError::message(
                "ApprovalCancel payload must be a definite 2-element array",
            )
            .at(p));
        }
        let request_id: [u8; 16] = d
            .bytes()?
            .try_into()
            .map_err(|_| DecodeError::message("request_id must be 16 bytes").at(p))?;
        Ok(ApprovalCancel {
            request_id,
            extension_id: d.u16()?,
        })
    }
}

/// `ModuleRefusal` payload: `[extension_id: u16, subsession_id: u32,
/// terminal_id: u32, reason: u8]`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ModuleRefusal {
    /// Owning module extension id (PRD-2 appendix C).
    pub extension_id: u16,
    /// Envelope subsession id, or 0 for standalone and existing variants.
    pub subsession_id: u32,
    /// Controller-allocated terminal id, or 0 for non-terminal requests.
    pub terminal_id: u32,
    /// Reason code value from PRD-2 appendix G.
    pub reason: u8,
}

impl<C> Encode<C> for ModuleRefusal {
    fn encode<W: Write>(&self, e: &mut Encoder<W>, _: &mut C) -> Result<(), EncodeError<W::Error>> {
        e.array(4)?;
        e.u16(self.extension_id)?;
        e.u32(self.subsession_id)?;
        e.u32(self.terminal_id)?;
        e.u8(self.reason)?;
        Ok(())
    }
}

impl<'b, C> Decode<'b, C> for ModuleRefusal {
    fn decode(d: &mut Decoder<'b>, _: &mut C) -> Result<Self, DecodeError> {
        let p = d.position();
        if d.array()? != Some(4) {
            return Err(DecodeError::message(
                "ModuleRefusal payload must be a definite 4-element array",
            )
            .at(p));
        }
        Ok(ModuleRefusal {
            extension_id: d.u16()?,
            subsession_id: d.u32()?,
            terminal_id: d.u32()?,
            reason: d.u8()?,
        })
    }
}

fn host_discard(variant: i64) -> Option<(&'static str, DiscardAudit)> {
    match variant {
        29 => Some(("ModuleControl", DiscardAudit::Module)),
        30 => Some(("ModuleBulk", DiscardAudit::Module)),
        31 => Some(("CapabilityUpdate", DiscardAudit::Module)),
        32 => Some(("ApprovalNotice", DiscardAudit::Approval)),
        33 => Some(("ModuleRefusal", DiscardAudit::Module)),
        34 => Some(("ApprovalCancel", DiscardAudit::Approval)),
        _ => None,
    }
}

fn controller_discard(variant: i64) -> Option<(&'static str, DiscardAudit)> {
    match variant {
        25 => Some(("ModuleControl", DiscardAudit::Module)),
        26 => Some(("ModuleBulk", DiscardAudit::Module)),
        27 => Some(("CapabilityUpdate", DiscardAudit::Module)),
        28 => Some(("ApprovalCancel", DiscardAudit::Approval)),
        29 => Some(("ApprovalNotice", DiscardAudit::Approval)),
        30 => Some(("ModuleRefusal", DiscardAudit::Module)),
        _ => None,
    }
}

fn discard_for(
    payload: &[u8],
    table: fn(i64) -> Option<(&'static str, DiscardAudit)>,
) -> Option<Discarded> {
    let variant = crate::cbor::variant_of(payload)?;
    let (message, audit) = table(variant)?;
    Some(Discarded {
        variant,
        message,
        audit,
    })
}

/// New variants have exactly one `#[n(0)]` field, so the wire form is
/// `[variant, [payload]]` with no extra wrapper elements.
fn exact_single_field_wrapper(payload: &[u8]) -> bool {
    let mut d = Decoder::new(payload);
    if d.array().ok().flatten() != Some(2) || d.i64().is_err() {
        return false;
    }
    d.array().ok().flatten() == Some(1)
}

fn decode_tolerant<'b, T: Decode<'b, ()>>(
    payload: &'b [u8],
    table: fn(i64) -> Option<(&'static str, DiscardAudit)>,
) -> Result<SessionDecoded<T>, FrameError> {
    match framing::decode(payload) {
        Ok(Decoded::Msg(m)) => {
            if let Some(discarded) = discard_for(payload, table)
                && !exact_single_field_wrapper(payload)
            {
                Ok(SessionDecoded::Discarded(discarded))
            } else {
                Ok(SessionDecoded::Msg(m))
            }
        }
        Ok(Decoded::Unknown(variant)) => Ok(SessionDecoded::Unknown(variant)),
        Err(err) => match discard_for(payload, table) {
            Some(discarded) => Ok(SessionDecoded::Discarded(discarded)),
            None => Err(err),
        },
    }
}

impl HostMsg {
    /// Decode one payload using the session discard rule.
    pub fn decode_session(payload: &[u8]) -> Result<SessionDecoded<Self>, FrameError> {
        decode_tolerant(payload, host_discard)
    }
}

impl ControllerMsg {
    /// Decode one payload using the session discard rule.
    pub fn decode_session(payload: &[u8]) -> Result<SessionDecoded<Self>, FrameError> {
        decode_tolerant(payload, controller_discard)
    }
}

impl SessionMessage for HostMsg {
    fn decode_session(payload: &[u8]) -> Result<SessionDecoded<Self>, FrameError> {
        HostMsg::decode_session(payload)
    }
}

impl SessionMessage for ControllerMsg {
    fn decode_session(payload: &[u8]) -> Result<SessionDecoded<Self>, FrameError> {
        ControllerMsg::decode_session(payload)
    }
}
