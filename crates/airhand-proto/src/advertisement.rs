//! SESSION 2 capability advertisement and `CapabilityUpdate` codec
//! (PRD-2 section 8, appendix F).
//!
//! The advertisement body carried in `ControllerIntro` n(11), `HostVerdict`
//! n(3) and `CapabilityUpdate` is a CBOR byte string. Its contents are one
//! definite-length CBOR array whose elements are six-element arrays:
//! `[extension_id, wire_min, wire_max, roles, actions_host, actions_controller]`.
//!
//! Canonicalization is enforced by a strict reader: definite lengths only,
//! shortest integer encodings, no nested byte strings, ascending unique
//! `extension_id`s, and no trailing bytes. A canonicalization failure, a
//! duplicate `extension_id`, or a budget overflow rejects the whole
//! advertisement. Callers map that rejection to `peer_unsupported` for every
//! module while keeping the handshake message itself.

use minicbor::decode::{Decoder, Error as DecodeError};
use minicbor::encode::{Encoder, Error as EncodeError, Write};
use minicbor::{Decode, Encode};

use crate::framing;
use crate::handshake::{ControllerIntro, HostVerdict, MAX_MSG, Pattern};

/// Maximum encoded capability advertisement size in bytes.
pub const MAX_ADVERTISEMENT_BYTES: usize = 4 * 1024;
/// Maximum number of entries in one capability advertisement.
pub const MAX_ADVERTISED_MODULES: usize = 64;
/// Maximum number of action bits per module and role (`u16` bitset).
pub const MAX_ACTIONS_PER_MODULE: usize = 16;

/// `roles` bit for the host advertiser.
pub const ROLE_HOST_BIT: u8 = 1;
/// `roles` bit for the controller advertiser.
pub const ROLE_CONTROLLER_BIT: u8 = 2;
const ROLES_MASK: u8 = ROLE_HOST_BIT | ROLE_CONTROLLER_BIT;

/// Role of the peer that produced an advertisement.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AdvertiseRole {
    /// Host advertisement (`HostVerdict` n(3) or host `CapabilityUpdate`).
    Host,
    /// Controller advertisement (`ControllerIntro` n(11) or controller
    /// `CapabilityUpdate`).
    Controller,
}

impl AdvertiseRole {
    /// Single `roles` bit required in every advertised item.
    pub const fn bits(self) -> u8 {
        match self {
            AdvertiseRole::Host => ROLE_HOST_BIT,
            AdvertiseRole::Controller => ROLE_CONTROLLER_BIT,
        }
    }
}

/// One advertisement item (PRD-2 appendix F, six elements).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct AdvertisedItem {
    /// Module extension id (PRD-2 appendix C).
    pub extension_id: u16,
    /// Minimum advertised wire version.
    pub wire_min: u16,
    /// Maximum advertised wire version.
    pub wire_max: u16,
    /// Advertiser role bits (must be exactly the advertiser's role bit).
    pub roles: u8,
    /// Host-accepted action bitset (PRD-2 appendix I positions).
    pub actions_host: u16,
    /// Controller-accepted action bitset (PRD-2 appendix I positions).
    pub actions_controller: u16,
}

/// A decoded capability advertisement.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Advertisement {
    /// Valid, canonical, ascending-ordered items retained for this advertiser
    /// role.
    pub items: Vec<AdvertisedItem>,
}

impl Advertisement {
    /// Returns an empty advertisement (wire body `0x80`).
    pub fn empty() -> Self {
        Self { items: Vec::new() }
    }

    /// Encodes this advertisement as the canonical CBOR advertisement body.
    ///
    /// Sender-side validation rejects duplicate or unsorted extension ids,
    /// more than 64 modules, and more than 4 KiB.
    pub fn encode(&self) -> Result<Vec<u8>, AdvertisementError> {
        if self.items.len() > MAX_ADVERTISED_MODULES {
            return Err(AdvertisementError::TooManyModules);
        }
        let mut previous: Option<u16> = None;
        for item in &self.items {
            if let Some(prev) = previous {
                if item.extension_id == prev {
                    return Err(AdvertisementError::DuplicateExtensionId(prev));
                }
                if item.extension_id < prev {
                    return Err(AdvertisementError::UnsortedExtensionIds);
                }
            }
            previous = Some(item.extension_id);
        }
        let bytes = encode_items(&self.items);
        if bytes.len() > MAX_ADVERTISEMENT_BYTES {
            return Err(AdvertisementError::TooLarge);
        }
        Ok(bytes)
    }

    /// Decodes a capability advertisement for `advertiser`.
    pub fn decode(bytes: &[u8], advertiser: AdvertiseRole) -> Result<Self, AdvertisementError> {
        decode_advertisement(bytes, advertiser)
    }
}

/// Advertisement decode or sender-side budget error.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum AdvertisementError {
    /// Encoded advertisement exceeds the 4 KiB budget.
    #[error("capability advertisement exceeds 4096 bytes")]
    TooLarge,
    /// Advertisement announces more than 64 modules.
    #[error("capability advertisement lists more than 64 modules")]
    TooManyModules,
    /// CBOR is indefinite-length, non-shortest, or uses a disallowed type.
    #[error("capability advertisement is not canonical CBOR")]
    NonCanonical,
    /// The same `extension_id` appears more than once.
    #[error("capability advertisement repeats extension_id {0}")]
    DuplicateExtensionId(u16),
    /// Items are not in ascending `extension_id` order.
    #[error("capability advertisement extension_id order is not ascending")]
    UnsortedExtensionIds,
    /// Bytes remain after the top-level array.
    #[error("capability advertisement has trailing bytes")]
    TrailingBytes,
    /// An item is not a six-element array.
    #[error("capability advertisement item must be a six-element array")]
    InvalidItemShape,
    /// A field is not an unsigned integer in its wire range.
    #[error("capability advertisement field has an invalid type or value")]
    InvalidField,
    /// The handshake message carrying the advertisement exceeds `MAX_MSG`.
    #[error("handshake message exceeds MAX_MSG")]
    HandshakeTooLarge,
}

impl AdvertisementError {
    /// Decoding or budget rejection maps every affected module to
    /// `peer_unsupported` (PRD-2 section 8 advertisement section).
    pub const fn maps_to_peer_unsupported(&self) -> bool {
        true
    }
}

/// Returns `true` for tombstone ids from PRD-2 appendix C.
pub const fn is_tombstone_extension_id(extension_id: u16) -> bool {
    matches!(
        extension_id,
        13 | 14 | 15 | 17 | 18 | 19 | 20 | 1000 | 1001 | 1002 | 1004 | 1005 | 1010 | 1011
    )
}

/// Returns `true` for advertised module ids from PRD-2 appendix C.
///
/// The three synthetic test-build ids (60000..=60002) are included so test
/// builds and their fixtures can round-trip; release builds never generate
/// them from the 61 catalog seeds.
pub const fn is_known_advertised_extension_id(extension_id: u16) -> bool {
    matches!(
        extension_id,
        1..=12 | 16 | 1003 | 1006..=1009 | 60000..=60002
    )
}

fn encode_header(buf: &mut Vec<u8>, major: u8, value: u64) {
    let prefix = major << 5;
    if value < 24 {
        buf.push(prefix | value as u8);
    } else if value <= u64::from(u8::MAX) {
        buf.push(prefix | 24);
        buf.push(value as u8);
    } else if value <= u64::from(u16::MAX) {
        buf.push(prefix | 25);
        buf.extend_from_slice(&(value as u16).to_be_bytes());
    } else if value <= u64::from(u32::MAX) {
        buf.push(prefix | 26);
        buf.extend_from_slice(&(value as u32).to_be_bytes());
    } else {
        buf.push(prefix | 27);
        buf.extend_from_slice(&value.to_be_bytes());
    }
}

fn encode_items(items: &[AdvertisedItem]) -> Vec<u8> {
    let mut out = Vec::with_capacity(1 + items.len() * 12);
    encode_header(&mut out, 4, items.len() as u64);
    for item in items {
        encode_header(&mut out, 4, 6);
        for value in [
            item.extension_id,
            item.wire_min,
            item.wire_max,
            u16::from(item.roles),
            item.actions_host,
            item.actions_controller,
        ] {
            encode_header(&mut out, 0, u64::from(value));
        }
    }
    out
}

struct Reader<'a> {
    bytes: &'a [u8],
    pos: usize,
}

impl<'a> Reader<'a> {
    fn new(bytes: &'a [u8]) -> Self {
        Self { bytes, pos: 0 }
    }

    fn read_byte(&mut self) -> Result<u8, AdvertisementError> {
        let byte = *self
            .bytes
            .get(self.pos)
            .ok_or(AdvertisementError::NonCanonical)?;
        self.pos += 1;
        Ok(byte)
    }

    fn read_n(&mut self, n: usize) -> Result<&'a [u8], AdvertisementError> {
        let end = self
            .pos
            .checked_add(n)
            .ok_or(AdvertisementError::NonCanonical)?;
        let slice = self
            .bytes
            .get(self.pos..end)
            .ok_or(AdvertisementError::NonCanonical)?;
        self.pos = end;
        Ok(slice)
    }

    /// Reads a canonical CBOR head of `expected_major` and returns its value.
    fn read_head(&mut self, expected_major: u8) -> Result<u64, AdvertisementError> {
        let initial = self.read_byte()?;
        if initial >> 5 != expected_major {
            // Byte strings, text strings and other types are not valid inside
            // the advertisement body.
            return Err(if initial >> 5 == 2 {
                AdvertisementError::NonCanonical
            } else {
                AdvertisementError::InvalidField
            });
        }
        let additional = initial & 0x1f;
        match additional {
            0..=23 => Ok(u64::from(additional)),
            24 => {
                let value = u64::from(self.read_n(1)?[0]);
                if value < 24 {
                    return Err(AdvertisementError::NonCanonical);
                }
                Ok(value)
            }
            25 => {
                let bytes = self.read_n(2)?;
                let value = u64::from(u16::from_be_bytes([bytes[0], bytes[1]]));
                if value < 0x100 {
                    return Err(AdvertisementError::NonCanonical);
                }
                Ok(value)
            }
            26 => {
                let bytes = self.read_n(4)?;
                let value = u64::from(u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]));
                if value < 0x1_0000 {
                    return Err(AdvertisementError::NonCanonical);
                }
                Ok(value)
            }
            27 => {
                let bytes = self.read_n(8)?;
                let value = u64::from_be_bytes(bytes.try_into().unwrap());
                if value < 0x1_0000_0000 {
                    return Err(AdvertisementError::NonCanonical);
                }
                Ok(value)
            }
            _ => Err(AdvertisementError::NonCanonical),
        }
    }

    fn array_len(&mut self) -> Result<usize, AdvertisementError> {
        let value = self.read_head(4)?;
        usize::try_from(value).map_err(|_| AdvertisementError::InvalidField)
    }

    fn u16(&mut self) -> Result<u16, AdvertisementError> {
        let value = self.read_head(0)?;
        u16::try_from(value).map_err(|_| AdvertisementError::InvalidField)
    }

    fn u8(&mut self) -> Result<u8, AdvertisementError> {
        let value = self.read_head(0)?;
        u8::try_from(value).map_err(|_| AdvertisementError::InvalidField)
    }
}

/// Decodes one advertisement body for the given advertiser role.
///
/// Items that are unknown/tombstoned, have invalid roles or wire range, or do
/// not satisfy the advertiser role filter are ignored individually. Unknown
/// action bits are retained as a raw `u16` mask (the decision layer consults
/// only bits it knows); unknown bits never reject the advertisement.
pub fn decode_advertisement(
    bytes: &[u8],
    advertiser: AdvertiseRole,
) -> Result<Advertisement, AdvertisementError> {
    if bytes.len() > MAX_ADVERTISEMENT_BYTES {
        return Err(AdvertisementError::TooLarge);
    }
    let mut reader = Reader::new(bytes);
    let count = reader.array_len()?;
    if count > MAX_ADVERTISED_MODULES {
        return Err(AdvertisementError::TooManyModules);
    }
    let mut items = Vec::new();
    let mut previous: Option<u16> = None;
    for _ in 0..count {
        if reader.array_len()? != 6 {
            return Err(AdvertisementError::InvalidItemShape);
        }
        let item = AdvertisedItem {
            extension_id: reader.u16()?,
            wire_min: reader.u16()?,
            wire_max: reader.u16()?,
            roles: reader.u8()?,
            actions_host: reader.u16()?,
            actions_controller: reader.u16()?,
        };
        if let Some(prev) = previous {
            if item.extension_id == prev {
                return Err(AdvertisementError::DuplicateExtensionId(prev));
            }
            if item.extension_id < prev {
                return Err(AdvertisementError::UnsortedExtensionIds);
            }
        }
        previous = Some(item.extension_id);

        if is_tombstone_extension_id(item.extension_id)
            || !is_known_advertised_extension_id(item.extension_id)
        {
            continue;
        }
        if item.roles == 0 || item.roles & !ROLES_MASK != 0 {
            continue;
        }
        if item.wire_min == 0 || item.wire_min > item.wire_max {
            continue;
        }
        // Advertiser role filter: exactly the advertiser role bit, and the
        // opposite role's action bitset must be zero.
        if item.roles != advertiser.bits() {
            continue;
        }
        let opposite_actions = match advertiser {
            AdvertiseRole::Host => item.actions_controller,
            AdvertiseRole::Controller => item.actions_host,
        };
        if opposite_actions != 0 {
            continue;
        }
        items.push(item);
    }
    if reader.pos != bytes.len() {
        return Err(AdvertisementError::TrailingBytes);
    }
    Ok(Advertisement { items })
}

/// Convenience wrapper for controller advertisements (`ControllerIntro`).
pub fn decode_controller_advertisement(bytes: &[u8]) -> Result<Advertisement, AdvertisementError> {
    decode_advertisement(bytes, AdvertiseRole::Controller)
}

/// Convenience wrapper for host advertisements (`HostVerdict`).
pub fn decode_host_advertisement(bytes: &[u8]) -> Result<Advertisement, AdvertisementError> {
    decode_advertisement(bytes, AdvertiseRole::Host)
}

/// `CapabilityUpdate` payload: `[capability_generation: u32, capabilities: bstr]`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CapabilityUpdate {
    /// Capability generation: initial advertisement is 0 and the first update
    /// is 1. Monotonically increasing within one session.
    pub capability_generation: u32,
    /// Canonical capability advertisement body (frame format from appendix F).
    pub capabilities: Vec<u8>,
}

impl<C> Encode<C> for CapabilityUpdate {
    fn encode<W: Write>(&self, e: &mut Encoder<W>, _: &mut C) -> Result<(), EncodeError<W::Error>> {
        e.array(2)?;
        e.u32(self.capability_generation)?;
        e.bytes(&self.capabilities)?;
        Ok(())
    }
}

impl<'b, C> Decode<'b, C> for CapabilityUpdate {
    fn decode(d: &mut Decoder<'b>, _: &mut C) -> Result<Self, DecodeError> {
        let p = d.position();
        if d.array()? != Some(2) {
            return Err(DecodeError::message(
                "CapabilityUpdate payload must be a definite 2-element array",
            )
            .at(p));
        }
        Ok(CapabilityUpdate {
            capability_generation: d.u32()?,
            capabilities: d.bytes()?.to_vec(),
        })
    }
}

/// Checks the handshake message byte budget (`MAX_MSG` = 16 KiB).
pub fn validate_handshake_payload(payload: &[u8]) -> Result<(), AdvertisementError> {
    if payload.len() > MAX_MSG {
        Err(AdvertisementError::HandshakeTooLarge)
    } else {
        Ok(())
    }
}

impl ControllerIntro {
    /// Returns the decoded controller advertisement carried in n(11), or
    /// `None` when the field is absent.
    pub fn capability_advertisement(&self) -> Result<Option<Advertisement>, AdvertisementError> {
        match &self.capabilities {
            Some(bytes) => Ok(Some(decode_controller_advertisement(bytes)?)),
            None => Ok(None),
        }
    }

    /// Stores a canonical controller advertisement in n(11).
    pub fn set_capability_advertisement(
        &mut self,
        advertisement: &Advertisement,
    ) -> Result<(), AdvertisementError> {
        self.capabilities = Some(advertisement.encode()?);
        Ok(())
    }

    /// Validates the 4 KiB advertisement budget and the 16 KiB handshake
    /// `MAX_MSG` budget for this intro.
    pub fn validate_handshake_budget(&self) -> Result<(), AdvertisementError> {
        if let Some(bytes) = &self.capabilities {
            if bytes.len() > MAX_ADVERTISEMENT_BYTES {
                return Err(AdvertisementError::TooLarge);
            }
        }
        validate_handshake_payload(&framing::to_vec(self))
    }
}

impl HostVerdict {
    /// Returns the decoded host advertisement carried in n(3), or `None` when
    /// the field is absent or the verdict refused the session.
    pub fn capability_advertisement(&self) -> Result<Option<Advertisement>, AdvertisementError> {
        if self.refused.is_some() {
            return Ok(None);
        }
        match &self.capabilities {
            Some(bytes) => Ok(Some(decode_host_advertisement(bytes)?)),
            None => Ok(None),
        }
    }

    /// Stores a canonical host advertisement in n(3). A refused verdict never
    /// carries one (M0-23 append contract).
    pub fn set_capability_advertisement(
        &mut self,
        advertisement: &Advertisement,
    ) -> Result<(), AdvertisementError> {
        if self.refused.is_some() {
            self.capabilities = None;
            return Ok(());
        }
        self.capabilities = Some(advertisement.encode()?);
        Ok(())
    }

    /// Validates the 4 KiB advertisement budget and the 16 KiB handshake
    /// `MAX_MSG` budget for this verdict.
    pub fn validate_handshake_budget(&self) -> Result<(), AdvertisementError> {
        if let Some(bytes) = &self.capabilities {
            if bytes.len() > MAX_ADVERTISEMENT_BYTES {
                return Err(AdvertisementError::TooLarge);
            }
        }
        validate_handshake_payload(&framing::to_vec(self))
    }
}

/// Sender-side capability generation and First safety-code send gate.
///
/// The initial advertisement (generation 0) travels inside `ControllerIntro`
/// or `HostVerdict` as part of the authenticated handshake. In `Pattern::First`
/// the gate keeps capability updates, capability-based decisions, and module
/// data sends closed until the user confirms the safety code (PRD-2 section 8
/// authentication level). `Known` and `Pairing` sessions start confirmed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CapabilitySender {
    role: AdvertiseRole,
    pattern: Pattern,
    safety_confirmed: bool,
    generation: u32,
}

impl CapabilitySender {
    /// Creates a sender with initial generation 0.
    pub fn new(role: AdvertiseRole, pattern: Pattern) -> Self {
        Self {
            role,
            pattern,
            safety_confirmed: pattern != Pattern::First,
            generation: 0,
        }
    }

    /// Advertiser role.
    pub const fn role(&self) -> AdvertiseRole {
        self.role
    }

    /// Initial handshake advertisement generation (always 0).
    pub const fn initial_generation(&self) -> u32 {
        0
    }

    /// Current generation after the last emitted update.
    pub const fn generation(&self) -> u32 {
        self.generation
    }

    /// Marks the First-pattern safety code as user-confirmed.
    pub fn confirm_safety_code(&mut self) {
        self.safety_confirmed = true;
    }

    /// Returns `true` while the First safety-code gate is still closed.
    pub const fn safety_gate_closed(&self) -> bool {
        matches!(self.pattern, Pattern::First) && !self.safety_confirmed
    }

    /// May this side send a `CapabilityUpdate` advertisement?
    pub const fn may_send_capability_update(&self) -> bool {
        !self.safety_gate_closed()
    }

    /// Alias for [`Self::may_send_capability_update`]: capability
    /// advertisements are not transmitted while the First gate is closed.
    pub const fn may_send_advertisement(&self) -> bool {
        self.may_send_capability_update()
    }

    /// May this side send module data (for example clipboard payloads)?
    pub const fn may_send_module_data(&self) -> bool {
        !self.safety_gate_closed()
    }

    /// May the peer's advertisement be used as a decision basis?
    pub const fn may_use_peer_advertisement(&self) -> bool {
        !self.safety_gate_closed()
    }

    /// Builds the next capability update and increments the generation.
    ///
    /// Fails with [`UpdateError::SafetyCodeUnconfirmed`] while the First
    /// safety-code gate is closed, and with [`UpdateError::GenerationExhausted`]
    /// after `u32::MAX` (the session must re-handshake; wrapping is forbidden).
    pub fn next_update(&mut self, capabilities: Vec<u8>) -> Result<CapabilityUpdate, UpdateError> {
        if self.safety_gate_closed() {
            return Err(UpdateError::SafetyCodeUnconfirmed);
        }
        if self.generation == u32::MAX {
            return Err(UpdateError::GenerationExhausted);
        }
        decode_advertisement(&capabilities, self.role)?;
        self.generation += 1;
        Ok(CapabilityUpdate {
            capability_generation: self.generation,
            capabilities,
        })
    }
}

/// Why a capability update could not be sent or accepted.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum UpdateError {
    /// `Pattern::First` safety code has not been confirmed yet.
    #[error("First safety code is not confirmed")]
    SafetyCodeUnconfirmed,
    /// `capability_generation` reached `u32::MAX`; re-handshake is required.
    #[error("capability_generation is exhausted; re-handshake required")]
    GenerationExhausted,
    /// The advertisement body is invalid or over budget.
    #[error(transparent)]
    Advertisement(#[from] AdvertisementError),
}

/// Receiver-side advertisement state and monotonic generation tracking.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AdvertisementTracker {
    role: AdvertiseRole,
    generation: u32,
    advertisement: Advertisement,
}

/// Outcome of applying a `CapabilityUpdate`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UpdateOutcome {
    /// Generation was newer and the canonical advertisement was accepted.
    Applied {
        /// Previous generation.
        previous_generation: u32,
        /// New generation.
        new_generation: u32,
    },
    /// Generation was equal to or lower than the current generation: discard.
    StaleGeneration {
        /// Current generation kept by the tracker.
        current_generation: u32,
        /// Generation received in the update.
        received_generation: u32,
    },
    /// Advertisement was invalid or over budget: discard the update only and
    /// keep the previous advertisement.
    Rejected(AdvertisementError),
}

impl AdvertisementTracker {
    /// Starts from the initial handshake advertisement (generation 0).
    pub fn new(role: AdvertiseRole, advertisement: Advertisement) -> Self {
        Self {
            role,
            generation: 0,
            advertisement,
        }
    }

    /// Starts from raw generation-0 advertisement bytes.
    pub fn from_initial_bytes(
        role: AdvertiseRole,
        bytes: &[u8],
    ) -> Result<Self, AdvertisementError> {
        Ok(Self::new(role, decode_advertisement(bytes, role)?))
    }

    /// Current capability generation (0 initially).
    pub const fn generation(&self) -> u32 {
        self.generation
    }

    /// Current retained advertisement.
    pub const fn advertisement(&self) -> &Advertisement {
        &self.advertisement
    }

    /// Applies a `CapabilityUpdate`.
    ///
    /// Same or lower generations are discarded without decoding. A newer
    /// generation is decoded with the advertiser role; malformed or
    /// over-budget advertisements are discarded while the previous
    /// advertisement and generation stay in place.
    pub fn apply_update(&mut self, update: &CapabilityUpdate) -> UpdateOutcome {
        if update.capability_generation <= self.generation {
            return UpdateOutcome::StaleGeneration {
                current_generation: self.generation,
                received_generation: update.capability_generation,
            };
        }
        match decode_advertisement(&update.capabilities, self.role) {
            Ok(advertisement) => {
                let previous_generation = self.generation;
                self.generation = update.capability_generation;
                self.advertisement = advertisement;
                UpdateOutcome::Applied {
                    previous_generation,
                    new_generation: self.generation,
                }
            }
            Err(error) => UpdateOutcome::Rejected(error),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn generation_exhaustion_does_not_wrap() {
        let mut sender = CapabilitySender::new(AdvertiseRole::Host, Pattern::Known);
        sender.generation = u32::MAX - 1;
        let bytes = Advertisement::empty().encode().unwrap();
        let update = sender.next_update(bytes.clone()).unwrap();
        assert_eq!(update.capability_generation, u32::MAX);
        assert_eq!(
            sender.next_update(bytes),
            Err(UpdateError::GenerationExhausted)
        );
        assert_eq!(sender.generation(), u32::MAX);
    }

    #[test]
    fn tracker_rejects_greater_generation_wrap_impossible() {
        let mut tracker = AdvertisementTracker::new(AdvertiseRole::Host, Advertisement::empty());
        tracker.generation = u32::MAX;
        let outcome = tracker.apply_update(&CapabilityUpdate {
            capability_generation: u32::MAX,
            capabilities: vec![0x80],
        });
        assert!(matches!(
            outcome,
            UpdateOutcome::StaleGeneration {
                current_generation: u32::MAX,
                received_generation: u32::MAX
            }
        ));
    }
}
