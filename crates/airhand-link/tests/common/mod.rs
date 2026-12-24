//! Shared fixtures for M0-15 envelope integration tests.

#![allow(dead_code)]

use airhand_link::envelope::{
    AcceptConstraints, AdvertisedRange, DropPolicy, EnvelopeEndpoint, EnvelopeLane, EnvelopeSide,
    ModuleFrame, ModulePayloadDecoder, ModuleProtocol,
};
use airhand_module::manifest::catalog::{protocol_spec, synthetic_protocol_spec};
use airhand_module::manifest::{DropPolicy as ModuleDropPolicy, Lane, ProtocolSpec};
use airhand_proto::envelope::{EnvelopeHeader, EnvelopeKind, Negotiated};
use airhand_proto::handshake::SEAL_OVERHEAD;

/// Synthetic test module with Never drop policy (appendix C/G).
pub const EXT_NEVER: u16 = 60_000;
/// Synthetic test module with DropOldest drop policy.
pub const EXT_DROP: u16 = 60_001;
/// Synthetic test module with CoalesceLatest drop policy.
pub const EXT_COALESCE: u16 = 60_002;
/// Control-only module ops.wall (appendix C/G).
pub const EXT_OPS_WALL: u16 = 1008;
/// Control-only module ops.power.
pub const EXT_OPS_POWER: u16 = 1009;
/// Synthetic 60002 coalesce key.
pub const SYNTHETIC_COALESCE_KEY: &str = "synthetic-coalesce";

/// Converts one frozen airhand-module protocol spec into the link engine type.
pub fn from_spec(spec: ProtocolSpec, coalesce_key: Option<&str>) -> ModuleProtocol {
    ModuleProtocol {
        extension_id: spec.extension_id,
        lanes: spec
            .lanes
            .iter()
            .map(|lane| match lane {
                Lane::Control => EnvelopeLane::Control,
                Lane::Bulk => EnvelopeLane::Bulk,
            })
            .collect(),
        max_frame_bytes: spec.max_frame_bytes,
        queue_bytes: spec.queue_bytes,
        drop_policy: match spec.drop_policy {
            ModuleDropPolicy::Never => DropPolicy::Never,
            ModuleDropPolicy::CoalesceLatest => DropPolicy::CoalesceLatest,
            ModuleDropPolicy::DropOldest => DropPolicy::DropOldest,
        },
        max_subsessions: spec.max_subsessions,
        wire_min: spec.wire_min,
        wire_max: spec.wire_max,
        wire_security_floor: spec.wire_security_floor,
        coalesce_key: coalesce_key.map(str::to_owned),
    }
}

/// The three synthetic test modules from PRD-2 appendix C/G.
pub fn synthetic_protocols() -> Vec<ModuleProtocol> {
    [EXT_NEVER, EXT_DROP, EXT_COALESCE]
        .into_iter()
        .map(|ext| {
            let coalesce = (ext == EXT_COALESCE).then_some(SYNTHETIC_COALESCE_KEY);
            from_spec(
                synthetic_protocol_spec(ext).expect("synthetic spec exists"),
                coalesce,
            )
        })
        .collect()
}

/// One synthetic protocol by extension id.
pub fn synthetic_protocol(ext: u16) -> ModuleProtocol {
    synthetic_protocols()
        .into_iter()
        .find(|protocol| protocol.extension_id == ext)
        .expect("synthetic protocol exists")
}

/// The frozen control-only modules ops.wall and ops.power.
pub fn control_only_protocols() -> Vec<ModuleProtocol> {
    vec![
        from_spec(protocol_spec("ops.wall").unwrap(), None),
        from_spec(protocol_spec("ops.power").unwrap(), None),
    ]
}

/// All five envelope modules used by flows (three synthetic + two control-only).
pub fn all_protocols() -> Vec<ModuleProtocol> {
    let mut protocols = synthetic_protocols();
    protocols.extend(control_only_protocols());
    protocols
}

/// Host endpoint with the given protocols.
pub fn host_endpoint(protocols: Vec<ModuleProtocol>) -> EnvelopeEndpoint {
    EnvelopeEndpoint::new(EnvelopeSide::Host, protocols)
}

/// Controller endpoint with the given protocols.
pub fn controller_endpoint(protocols: Vec<ModuleProtocol>) -> EnvelopeEndpoint {
    EnvelopeEndpoint::new(EnvelopeSide::Controller, protocols)
}

/// Endpoint for a side with synthetic + control-only modules.
pub fn endpoint(side: EnvelopeSide) -> EnvelopeEndpoint {
    EnvelopeEndpoint::new(side, all_protocols())
}

/// Empty canonical CBOR map parameter payload.
pub fn empty_params() -> Vec<u8> {
    vec![0xa0]
}

/// Header with explicit absent option fields.
pub fn header(
    extension_id: u16,
    kind: EnvelopeKind,
    wire_version: u16,
    subsession_id: u32,
    generation: u16,
) -> EnvelopeHeader {
    EnvelopeHeader {
        extension_id,
        kind,
        wire_version,
        subsession_id,
        envelope_generation: generation,
        negotiated: None,
        refuse_reason: None,
        payload: None,
    }
}

/// Open header with payload `Some(bytes)`.
pub fn open_header(
    extension_id: u16,
    wire_version: u16,
    subsession_id: u32,
    generation: u16,
) -> EnvelopeHeader {
    let mut h = header(
        extension_id,
        EnvelopeKind::Open,
        wire_version,
        subsession_id,
        generation,
    );
    h.payload = Some(empty_params());
    h
}

/// Data header with optional payload bytes.
pub fn data_header(
    extension_id: u16,
    subsession_id: u32,
    generation: u16,
    wire_version: u16,
    payload: Option<Vec<u8>>,
) -> EnvelopeHeader {
    let mut h = header(
        extension_id,
        EnvelopeKind::Data,
        wire_version,
        subsession_id,
        generation,
    );
    h.payload = payload;
    h
}

/// Refuse header with reason.
pub fn refuse_header(
    extension_id: u16,
    subsession_id: u32,
    generation: u16,
    wire_version: u16,
    reason: u8,
) -> EnvelopeHeader {
    let mut h = header(
        extension_id,
        EnvelopeKind::Refuse,
        wire_version,
        subsession_id,
        generation,
    );
    h.refuse_reason = Some(reason);
    h
}

/// Accept header with full negotiated constraints.
pub fn accept_header(
    extension_id: u16,
    subsession_id: u32,
    generation: u16,
    selected_wire: u16,
    read_only: bool,
    expires_in_secs: Option<u32>,
    subsession_limit: u8,
) -> EnvelopeHeader {
    let mut h = header(
        extension_id,
        EnvelopeKind::Accept,
        selected_wire,
        subsession_id,
        generation,
    );
    h.negotiated = Some(Negotiated {
        selected_wire,
        read_only,
        expires_in_secs,
        subsession_limit,
    });
    h
}

/// Close header with optional reason payload bytes.
pub fn close_header(
    extension_id: u16,
    subsession_id: u32,
    generation: u16,
    wire_version: u16,
    payload: Option<Vec<u8>>,
) -> EnvelopeHeader {
    let mut h = header(
        extension_id,
        EnvelopeKind::Close,
        wire_version,
        subsession_id,
        generation,
    );
    h.payload = payload;
    h
}

/// Encodes a header as the message the peer of `local_side` sends.
pub fn incoming(local_side: EnvelopeSide, header: &EnvelopeHeader) -> Vec<u8> {
    airhand_link::envelope::encode_outbound_message(local_side.peer(), header)
}

/// Default accept constraints for a protocol.
pub fn accept_for(protocol: &ModuleProtocol) -> AcceptConstraints {
    AcceptConstraints::for_module(protocol)
}

/// Builds a module frame whose declared wire length is `frame_len` exactly.
pub fn sized_frame(sender: EnvelopeSide, header: EnvelopeHeader, frame_len: usize) -> ModuleFrame {
    let mut frame = ModuleFrame::new(sender, header);
    frame.frame_len = frame_len;
    frame
}

/// Builds a frame with a small payload; its real wire length is computed.
pub fn frame(sender: EnvelopeSide, header: EnvelopeHeader) -> ModuleFrame {
    ModuleFrame::new(sender, header)
}

/// Wire frame length for a header encoded from `sender`.
pub fn wire_len(sender: EnvelopeSide, header: &EnvelopeHeader) -> usize {
    airhand_link::envelope::encode_outbound_message(sender, header).len() + SEAL_OVERHEAD
}

/// Sets up an opening subsession on an opener endpoint (sends Open and drains it).
pub fn opened(ext: u16, opener_side: EnvelopeSide) -> EnvelopeEndpoint {
    let mut ep = endpoint(opener_side);
    let sent = ep.send_open(ext, &empty_params()).expect("open queued");
    let _ = ep.drain_outbound();
    assert!(ep.subsession(sent.subsession_id).is_some());
    ep
}

/// Decoder rejecting every module Open payload (M-10).
pub struct RejectOpen;

impl ModulePayloadDecoder for RejectOpen {
    fn decode_open(&mut self, _extension_id: u16, _payload: &[u8]) -> bool {
        false
    }
    fn decode_data(&mut self, _extension_id: u16, _payload: Option<&[u8]>) -> bool {
        true
    }
}

/// Decoder rejecting every module Data payload (M-24).
pub struct RejectData;

impl ModulePayloadDecoder for RejectData {
    fn decode_open(&mut self, _extension_id: u16, _payload: &[u8]) -> bool {
        true
    }
    fn decode_data(&mut self, _extension_id: u16, _payload: Option<&[u8]>) -> bool {
        false
    }
}

/// Returns an advertised range using the same wire max as a synthetic module.
pub fn range(min: u16, max: u16) -> AdvertisedRange {
    AdvertisedRange::new(min, max)
}
