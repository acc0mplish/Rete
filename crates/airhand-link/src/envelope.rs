//! SESSION 2 envelope engine (M0-15): header enforcement, subsession state
//! machine, per-module queues, drop policies, priority slots and wire floor
//! negotiation.
//!
//! This is the pure core used by the transport layer in M5; it does not touch
//! sockets, encryption or task scheduling. Inputs are encoded SESSION 2
//! envelope messages (the CBOR payload of a `HostMsg`/`ControllerMsg`
//! envelope variant) and outputs are queued outbound frames.
//!
//! Rules come from PRD-2 section 8 (envelope, queue isolation, negotiation) and
//! appendices C, D and G. The E-04 malformed disposition table is implemented
//! one-to-one and each row has a named test in
//! `crates/airhand-link/tests/envelope_disposition.rs`.

use std::collections::{BTreeMap, VecDeque};
use std::fmt;

use airhand_proto::envelope::{
    ClosePayload, EnvelopeHeader, EnvelopeKind, EnvelopeParseError, MessageDirection, Negotiated,
    normalize_refuse_reason, open_payload_is_valid, parse_close_payload, parse_envelope_message,
    reason_name,
};
use airhand_proto::framing;
use airhand_proto::handshake::SEAL_OVERHEAD;
use airhand_proto::session::{ControllerMsg, HostMsg};
use airhand_proto::{MAX_BULK_MSG, MAX_CONTROL_MSG};

/// Wire module peer side.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum EnvelopeSide {
    /// Host endpoint.
    Host,
    /// Controller endpoint.
    Controller,
}

impl EnvelopeSide {
    /// Opposite endpoint side.
    pub const fn peer(self) -> Self {
        match self {
            Self::Host => Self::Controller,
            Self::Controller => Self::Host,
        }
    }
}

/// Envelope-capable lane (the file lane and datagrams are never envelope lanes).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum EnvelopeLane {
    /// Control lane: Open, Accept, Refuse, Close.
    Control,
    /// Bulk lane: Data.
    Bulk,
}

impl EnvelopeLane {
    /// Lane maximum wire frame size, including encryption overhead.
    pub const fn max_frame_size(self) -> usize {
        match self {
            Self::Control => MAX_CONTROL_MSG,
            Self::Bulk => MAX_BULK_MSG,
        }
    }
}

/// Queue overflow policy from the manifest protocol declaration.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum DropPolicy {
    /// Never drop queued data; fail new opens or close an active subsession.
    Never,
    /// Replace a queued bulk Data frame carrying the same manifest coalesce key.
    CoalesceLatest,
    /// Drop the oldest queued bulk Data frame from the same module.
    DropOldest,
}

/// Protocol declaration for one envelope module (appendix G numeric values).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ModuleProtocol {
    /// Module extension id (appendix C).
    pub extension_id: u16,
    /// Declared lanes; empty marks an existing-variant module.
    pub lanes: Vec<EnvelopeLane>,
    /// Maximum wire frame size, or 0 for the legacy zero sentinel.
    pub max_frame_bytes: u32,
    /// Per-module queue cap, or 0 for the legacy zero sentinel.
    pub queue_bytes: u32,
    /// Queue overflow policy.
    pub drop_policy: DropPolicy,
    /// Maximum concurrent subsessions, or 0 for the legacy zero sentinel.
    pub max_subsessions: u8,
    /// Minimum supported module wire version.
    pub wire_min: u16,
    /// Maximum supported module wire version.
    pub wire_max: u16,
    /// Minimum acceptable security wire version.
    pub wire_security_floor: u16,
    /// Manifest coalesce key (only synthetic 60002 declares one).
    pub coalesce_key: Option<String>,
}

impl ModuleProtocol {
    /// Builds an envelope module protocol with the initial wire range `[1,1]`.
    pub fn new(
        extension_id: u16,
        lanes: &[EnvelopeLane],
        max_frame_bytes: u32,
        queue_bytes: u32,
        drop_policy: DropPolicy,
        max_subsessions: u8,
    ) -> Self {
        Self {
            extension_id,
            lanes: lanes.to_vec(),
            max_frame_bytes,
            queue_bytes,
            drop_policy,
            max_subsessions,
            wire_min: 1,
            wire_max: 1,
            wire_security_floor: 1,
            coalesce_key: None,
        }
    }

    /// Overrides the module wire range and security floor.
    pub fn with_wire(mut self, wire_min: u16, wire_max: u16, wire_security_floor: u16) -> Self {
        self.wire_min = wire_min;
        self.wire_max = wire_max;
        self.wire_security_floor = wire_security_floor;
        self
    }

    /// Overrides the manifest coalesce key.
    pub fn with_coalesce_key(mut self, key: Option<&str>) -> Self {
        self.coalesce_key = key.map(str::to_owned);
        self
    }

    /// Legacy existing-variant declaration: empty lanes and zero envelope
    /// numbers are a sentinel meaning envelope limits and queue rules do not
    /// apply.
    pub fn zero_sentinel(extension_id: u16) -> Self {
        Self {
            extension_id,
            lanes: Vec::new(),
            max_frame_bytes: 0,
            queue_bytes: 0,
            drop_policy: DropPolicy::Never,
            max_subsessions: 0,
            wire_min: 1,
            wire_max: 1,
            wire_security_floor: 1,
            coalesce_key: None,
        }
    }

    /// Returns true for the legacy zero sentinel.
    pub fn is_zero_sentinel(&self) -> bool {
        self.lanes.is_empty()
            && self.max_frame_bytes == 0
            && self.queue_bytes == 0
            && self.max_subsessions == 0
    }

    /// Returns true when this module uses envelope framing.
    pub fn is_envelope(&self) -> bool {
        !self.lanes.is_empty()
    }

    /// Returns true when the module declares `lane`.
    pub fn supports_lane(&self, lane: EnvelopeLane) -> bool {
        self.lanes.contains(&lane)
    }

    /// Effective frame limit for `lane`: min(lane cap, manifest cap). The
    /// zero sentinel is not subject to envelope frame limits.
    pub fn frame_limit(&self, lane: EnvelopeLane) -> Option<usize> {
        if self.is_zero_sentinel() {
            return None;
        }
        Some(lane.max_frame_size().min(self.max_frame_bytes as usize))
    }

    /// Returns true when `wire_len` fits the effective frame limit.
    pub fn frame_fits(&self, lane: EnvelopeLane, wire_len: usize) -> bool {
        self.frame_limit(lane).is_none_or(|limit| wire_len <= limit)
    }

    /// Advertised minimum wire version after applying the security floor
    /// (E-04 host-only module floor delivery).
    pub fn advertised_wire_min(&self) -> u16 {
        self.wire_min.max(self.wire_security_floor)
    }

    /// Validates the envelope protocol numbers and drop-policy constraints.
    pub fn validate_envelope_numbers(&self) -> Result<(), ProtocolError> {
        if self.is_zero_sentinel() {
            return Ok(());
        }
        if !self.is_envelope() {
            return Err(ProtocolError::EmptyLanesWithEnvelopeNumbers);
        }
        if self.max_frame_bytes == 0 || self.queue_bytes == 0 || self.max_subsessions == 0 {
            return Err(ProtocolError::ZeroEnvelopeNumber);
        }
        if self.max_frame_bytes as usize
            > self
                .lanes
                .iter()
                .map(|lane| lane.max_frame_size())
                .max()
                .unwrap_or(0)
        {
            return Err(ProtocolError::FrameLimitAboveLaneCap);
        }
        if !self.supports_lane(EnvelopeLane::Control) {
            return Err(ProtocolError::MissingControlLane);
        }
        if !self.supports_lane(EnvelopeLane::Bulk) && self.drop_policy != DropPolicy::Never {
            return Err(ProtocolError::ControlOnlyPolicyNotNever);
        }
        Ok(())
    }
}

/// Protocol declaration validation failure.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProtocolError {
    /// Lanes are empty but envelope numbers are present.
    EmptyLanesWithEnvelopeNumbers,
    /// An envelope module declared a zero frame/queue/subsession number.
    ZeroEnvelopeNumber,
    /// The manifest frame limit exceeds every declared lane cap.
    FrameLimitAboveLaneCap,
    /// Envelope modules always need a control lane.
    MissingControlLane,
    /// A module without the bulk lane must declare drop_policy Never.
    ControlOnlyPolicyNotNever,
}

impl fmt::Display for ProtocolError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::EmptyLanesWithEnvelopeNumbers => f.write_str("envelope numbers require lanes"),
            Self::ZeroEnvelopeNumber => {
                f.write_str("envelope modules need positive protocol numbers")
            }
            Self::FrameLimitAboveLaneCap => f.write_str("max_frame_bytes exceeds the lane cap"),
            Self::MissingControlLane => f.write_str("envelope modules require the control lane"),
            Self::ControlOnlyPolicyNotNever => {
                f.write_str("control-only modules must declare drop_policy Never")
            }
        }
    }
}

impl std::error::Error for ProtocolError {}

/// Peer capability advertisement wire range for one module.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AdvertisedRange {
    /// Advertised minimum wire version (already raised by the security floor
    /// for host-only modules per E-04).
    pub wire_min: u16,
    /// Advertised maximum wire version.
    pub wire_max: u16,
}

impl AdvertisedRange {
    /// Constructs an advertised range.
    pub const fn new(wire_min: u16, wire_max: u16) -> Self {
        Self { wire_min, wire_max }
    }
}

/// Wire version negotiation failure.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NegotiationError {
    /// Module is not known locally.
    UnknownModule,
    /// The peer advertisement is structurally invalid.
    InvalidAdvertisement,
    /// The module security floor is above its maximum version or the
    /// intersection.
    FloorUnsupported,
    /// The advertised and local wire ranges do not intersect.
    NoIntersection,
}

impl NegotiationError {
    /// Refusal reason code to send for this failure.
    pub const fn reason(self) -> u8 {
        8
    }
}

/// Selects the highest wire version in the intersection of the local module
/// range and the peer advertisement, never below `wire_security_floor`.
///
/// The host-only floor delivery from E-04 arrives already folded into the
/// advertisement's `wire_min`.
pub fn negotiate_wire(
    local: &ModuleProtocol,
    peer: Option<AdvertisedRange>,
) -> Result<u16, NegotiationError> {
    let peer = peer.ok_or(NegotiationError::UnknownModule)?;
    if peer.wire_min == 0 || peer.wire_min > peer.wire_max {
        return Err(NegotiationError::InvalidAdvertisement);
    }
    if local.wire_security_floor > local.wire_max {
        return Err(NegotiationError::FloorUnsupported);
    }
    if local.wire_min == 0 || local.wire_min > local.wire_max {
        return Err(NegotiationError::InvalidAdvertisement);
    }
    let low = peer
        .wire_min
        .max(local.wire_min)
        .max(local.wire_security_floor);
    let high = peer.wire_max.min(local.wire_max);
    if low > high {
        if local.wire_security_floor > high {
            return Err(NegotiationError::FloorUnsupported);
        }
        return Err(NegotiationError::NoIntersection);
    }
    Ok(high)
}

/// Non-envelope safety messages using the priority slot.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SafetyKind {
    /// Session Bye message.
    Bye,
    /// ModuleRefusal control message.
    ModuleRefusal,
    /// View-only downgrade notification.
    Downgrade,
    /// Emergency stop request.
    EmergencyStop,
}

/// Outbound module frame queued for sending.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ModuleFrame {
    /// Envelope header.
    pub header: EnvelopeHeader,
    /// Encoded variant CBOR payload (HostMsg/ControllerMsg).
    pub payload: Vec<u8>,
    /// Wire frame length including encryption overhead.
    pub frame_len: usize,
    /// Optional coalesce key carried by this bulk Data frame.
    pub coalesce_key: Option<String>,
}

impl ModuleFrame {
    /// Encodes `header` as the variant message for `sender`.
    pub fn new(sender: EnvelopeSide, header: EnvelopeHeader) -> Self {
        let payload = encode_outbound_message(sender, &header);
        let frame_len = payload.len() + SEAL_OVERHEAD;
        Self {
            header,
            payload,
            frame_len,
            coalesce_key: None,
        }
    }

    /// Sets the coalesce key on this frame.
    pub fn with_coalesce_key(mut self, key: Option<String>) -> Self {
        self.coalesce_key = key;
        self
    }

    /// Lane selected by the header kind.
    pub fn lane(&self) -> EnvelopeLane {
        if self.header.kind.is_bulk() {
            EnvelopeLane::Bulk
        } else {
            EnvelopeLane::Control
        }
    }

    /// Bulk Data frames are the only frames eligible for drop policies.
    pub fn is_drop_eligible(&self) -> bool {
        self.lane() == EnvelopeLane::Bulk && self.header.kind == EnvelopeKind::Data
    }
}

/// Encodes a single envelope header in the top-level variant used by `sender`.
pub fn encode_outbound_message(sender: EnvelopeSide, header: &EnvelopeHeader) -> Vec<u8> {
    let bulk = header.kind.is_bulk();
    match (sender, bulk) {
        (EnvelopeSide::Host, false) => framing::to_vec(&HostMsg::ModuleControl(header.clone())),
        (EnvelopeSide::Host, true) => framing::to_vec(&HostMsg::ModuleBulk(header.clone())),
        (EnvelopeSide::Controller, false) => {
            framing::to_vec(&ControllerMsg::ModuleControl(header.clone()))
        }
        (EnvelopeSide::Controller, true) => {
            framing::to_vec(&ControllerMsg::ModuleBulk(header.clone()))
        }
    }
}

/// Queued frame returned by the scheduler.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct QueuedFrame {
    /// Module extension id for module frames; None for safety frames.
    pub extension_id: Option<u16>,
    /// Lane to send on.
    pub lane: EnvelopeLane,
    /// Envelope header for module frames (including priority Close).
    pub header: Option<EnvelopeHeader>,
    /// Safety message kind for priority safety frames.
    pub safety: Option<SafetyKind>,
    /// Encoded payload bytes.
    pub payload: Vec<u8>,
    /// Wire frame length.
    pub frame_len: usize,
    /// Coalesce key, if any.
    pub coalesce_key: Option<String>,
}

impl QueuedFrame {
    /// Returns true when this is a priority slot frame (safety or Close).
    pub fn is_priority(&self) -> bool {
        self.safety.is_some()
            || self
                .header
                .as_ref()
                .is_some_and(|header| header.kind == EnvelopeKind::Close)
    }
}

/// Why a freshly enqueued frame was not queued.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EnqueueReject {
    /// Frame exceeds min(lane cap, manifest max_frame_bytes).
    FrameOversize,
    /// CoalesceLatest had no queued frame with the same coalesce key.
    CoalesceNoTarget,
    /// DropOldest had no queued bulk Data frame to evict.
    DropOldestNoTarget,
    /// Unknown module.
    UnknownModule,
    /// Module does not declare the frame lane.
    LaneNotSupported,
    /// Module uses the legacy zero sentinel; envelope queue rules do not apply.
    NotSubjectToEnvelopeRules,
}

/// Result of enqueueing a module frame.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EnqueueOutcome {
    /// Frame was queued.
    Enqueued,
    /// Frame replaced a queued frame with the same coalesce key.
    Coalesced { dropped_oldest: usize },
    /// Frame was queued after evicting oldest bulk Data frames.
    DroppedOldest { count: usize },
    /// Frame was not queued.
    DroppedNew(EnqueueReject),
    /// Queue full on a Never module with control traffic: refuse new open.
    RefuseRequired { reason: u8 },
    /// Queue full on a Never module with Active Data: close subsession.
    CloseRequired { reason: u8 },
}

#[derive(Debug, Default)]
struct ModuleQueue {
    control: VecDeque<ModuleFrame>,
    bulk: VecDeque<ModuleFrame>,
    bytes: usize,
}

impl ModuleQueue {
    fn is_empty(&self) -> bool {
        self.control.is_empty() && self.bulk.is_empty()
    }
}

/// Per-peer module queues, priority slots and fairness scheduler.
#[derive(Debug)]
pub struct PeerQueues {
    protocols: BTreeMap<u16, ModuleProtocol>,
    modules: BTreeMap<u16, ModuleQueue>,
    priority: VecDeque<QueuedFrame>,
    safety_streak: usize,
    rr_cursor: Option<u16>,
    single_module: Option<u16>,
    single_control_streak: usize,
}

impl PeerQueues {
    /// Creates queues for the given module protocols.
    pub fn new(protocols: Vec<ModuleProtocol>) -> Self {
        let mut map = BTreeMap::new();
        let mut modules = BTreeMap::new();
        for protocol in protocols {
            map.insert(protocol.extension_id, protocol.clone());
            modules.insert(protocol.extension_id, ModuleQueue::default());
        }
        Self {
            protocols: map,
            modules,
            priority: VecDeque::new(),
            safety_streak: 0,
            rr_cursor: None,
            single_module: None,
            single_control_streak: 0,
        }
    }

    /// Registers or replaces a module protocol.
    pub fn register(&mut self, protocol: ModuleProtocol) {
        let id = protocol.extension_id;
        self.protocols.insert(id, protocol);
        self.modules.entry(id).or_default();
    }

    /// Returns a registered protocol.
    pub fn protocol(&self, extension_id: u16) -> Option<&ModuleProtocol> {
        self.protocols.get(&extension_id)
    }

    /// Current queued bytes for a module (control + bulk; priority excluded).
    pub fn module_bytes(&self, extension_id: u16) -> usize {
        self.modules
            .get(&extension_id)
            .map_or(0, |queue| queue.bytes)
    }

    /// Returns true when the module queue is at or beyond its byte cap.
    pub fn is_full(&self, extension_id: u16) -> bool {
        let Some(protocol) = self.protocols.get(&extension_id) else {
            return false;
        };
        if protocol.is_zero_sentinel() || !protocol.is_envelope() {
            return false;
        }
        self.module_bytes(extension_id) >= protocol.queue_bytes as usize
    }

    /// Counts queued frames for one module (test helper / diagnostics).
    pub fn queued_frames(&self, extension_id: u16) -> usize {
        self.modules
            .get(&extension_id)
            .map_or(0, |queue| queue.control.len() + queue.bulk.len())
    }

    /// Counts queued bulk Data frames for one module.
    pub fn queued_bulk_frames(&self, extension_id: u16) -> usize {
        self.modules
            .get(&extension_id)
            .map_or(0, |queue| queue.bulk.len())
    }

    /// Counts queued control frames for one module.
    pub fn queued_control_frames(&self, extension_id: u16) -> usize {
        self.modules
            .get(&extension_id)
            .map_or(0, |queue| queue.control.len())
    }

    /// Counts priority slot frames.
    pub fn priority_len(&self) -> usize {
        self.priority.len()
    }

    /// Enqueues a module frame with manifest frame limit, queue cap and drop policy.
    pub fn enqueue_module(&mut self, frame: ModuleFrame) -> EnqueueOutcome {
        let ext = frame.header.extension_id;
        let Some(protocol) = self.protocols.get(&ext).cloned() else {
            return EnqueueOutcome::DroppedNew(EnqueueReject::UnknownModule);
        };
        if protocol.is_zero_sentinel() {
            return EnqueueOutcome::DroppedNew(EnqueueReject::NotSubjectToEnvelopeRules);
        }
        let lane = frame.lane();
        if !protocol.supports_lane(lane) {
            return EnqueueOutcome::DroppedNew(EnqueueReject::LaneNotSupported);
        }
        if !protocol.frame_fits(lane, frame.frame_len) {
            return EnqueueOutcome::DroppedNew(EnqueueReject::FrameOversize);
        }
        let cap = protocol.queue_bytes as usize;
        let over = self
            .modules
            .get(&ext)
            .is_some_and(|queue| queue.bytes + frame.frame_len > cap);
        if !over {
            let queue = self.modules.entry(ext).or_default();
            queue.bytes += frame.frame_len;
            match lane {
                EnvelopeLane::Control => queue.control.push_back(frame),
                EnvelopeLane::Bulk => queue.bulk.push_back(frame),
            }
            return EnqueueOutcome::Enqueued;
        }

        let is_data = frame.is_drop_eligible();
        match protocol.drop_policy {
            DropPolicy::Never => {
                if is_data {
                    EnqueueOutcome::CloseRequired { reason: 14 }
                } else {
                    EnqueueOutcome::RefuseRequired { reason: 14 }
                }
            }
            DropPolicy::CoalesceLatest => {
                if !is_data {
                    return EnqueueOutcome::RefuseRequired { reason: 14 };
                }
                let key = frame.coalesce_key.clone();
                let target = key.as_ref().and_then(|wanted| {
                    protocol
                        .coalesce_key
                        .as_ref()
                        .filter(|declared| *declared == wanted)
                        .and_then(|_| {
                            self.modules.get(&ext).and_then(|queue| {
                                queue
                                    .bulk
                                    .iter()
                                    .position(|queued| queued.coalesce_key == key)
                            })
                        })
                });
                let Some(index) = target else {
                    return EnqueueOutcome::DroppedNew(EnqueueReject::CoalesceNoTarget);
                };
                let queue = self.modules.get_mut(&ext).expect("module queue exists");
                let old = queue.bulk.get(index).expect("target exists");
                let new_total = queue.bytes - old.frame_len + frame.frame_len;
                if new_total > cap {
                    return EnqueueOutcome::DroppedNew(EnqueueReject::CoalesceNoTarget);
                }
                queue.bytes = new_total;
                queue.bulk[index] = frame;
                EnqueueOutcome::Coalesced { dropped_oldest: 0 }
            }
            DropPolicy::DropOldest => {
                if !is_data {
                    return EnqueueOutcome::RefuseRequired { reason: 14 };
                }
                let droppable: usize = self
                    .modules
                    .get(&ext)
                    .map_or(0, |queue| queue.bulk.iter().map(|old| old.frame_len).sum());
                let queue_bytes = self.module_bytes(ext);
                if queue_bytes
                    .saturating_sub(droppable)
                    .saturating_add(frame.frame_len)
                    > cap
                {
                    // Even dropping every queued bulk Data frame cannot fit the
                    // new frame (for example when control frames fill the cap).
                    // Do not evict existing data that would not make room.
                    return EnqueueOutcome::DroppedNew(EnqueueReject::DropOldestNoTarget);
                }
                let mut dropped = 0usize;
                loop {
                    let queue = self.modules.get_mut(&ext).expect("module queue exists");
                    if queue.bytes + frame.frame_len <= cap {
                        queue.bytes += frame.frame_len;
                        queue.bulk.push_back(frame);
                        return EnqueueOutcome::DroppedOldest { count: dropped };
                    }
                    let Some(old) = queue.bulk.pop_front() else {
                        return EnqueueOutcome::DroppedNew(EnqueueReject::DropOldestNoTarget);
                    };
                    queue.bytes -= old.frame_len;
                    dropped += 1;
                }
            }
        }
    }

    /// Enqueues a core control response (Accept/Refuse) without letting a full
    /// module queue drop it. Control frames are never drop-policy targets.
    pub fn enqueue_control_forced(&mut self, frame: ModuleFrame) -> EnqueueOutcome {
        let ext = frame.header.extension_id;
        if let Some(protocol) = self.protocols.get(&ext).cloned() {
            if protocol.is_zero_sentinel() {
                return EnqueueOutcome::DroppedNew(EnqueueReject::NotSubjectToEnvelopeRules);
            }
            if !protocol.frame_fits(frame.lane(), frame.frame_len) {
                return EnqueueOutcome::DroppedNew(EnqueueReject::FrameOversize);
            }
        }
        let queue = self.modules.entry(ext).or_default();
        queue.bytes += frame.frame_len;
        queue.control.push_back(frame);
        EnqueueOutcome::Enqueued
    }

    /// Enqueues a Close frame on the priority slot; it bypasses the module queue cap.
    pub fn enqueue_close(
        &mut self,
        sender: EnvelopeSide,
        header: EnvelopeHeader,
    ) -> EnqueueOutcome {
        let ext = header.extension_id;
        let lane = if header.kind.is_bulk() {
            EnvelopeLane::Bulk
        } else {
            EnvelopeLane::Control
        };
        let frame = ModuleFrame::new(sender, header);
        let queued = QueuedFrame {
            extension_id: Some(ext),
            lane,
            header: Some(frame.header),
            safety: None,
            payload: frame.payload,
            frame_len: frame.frame_len,
            coalesce_key: None,
        };
        self.priority.push_back(queued);
        EnqueueOutcome::Enqueued
    }

    /// Enqueues a non-envelope safety message on the priority slot.
    pub fn enqueue_safety(&mut self, lane: EnvelopeLane, kind: SafetyKind, payload: Vec<u8>) {
        let frame_len = payload.len() + SEAL_OVERHEAD;
        self.priority.push_back(QueuedFrame {
            extension_id: None,
            lane,
            header: None,
            safety: Some(kind),
            payload,
            frame_len,
            coalesce_key: None,
        });
    }

    fn has_module_frames(&self) -> bool {
        self.modules.values().any(|queue| !queue.is_empty())
    }

    fn waiting_modules(&self) -> Vec<u16> {
        self.modules
            .iter()
            .filter_map(|(id, queue)| (!queue.is_empty()).then_some(*id))
            .collect()
    }

    fn pick_round_robin(&mut self, candidates: &[u16]) -> u16 {
        let picked = self
            .rr_cursor
            .and_then(|cursor| candidates.iter().copied().find(|id| *id > cursor))
            .unwrap_or(candidates[0]);
        self.rr_cursor = Some(picked);
        picked
    }

    fn pop_control(&mut self, extension_id: u16) -> Option<QueuedFrame> {
        let queue = self.modules.get_mut(&extension_id)?;
        let frame = queue.control.pop_front()?;
        queue.bytes -= frame.frame_len;
        Some(queued_from_module(extension_id, frame))
    }

    fn pop_bulk(&mut self, extension_id: u16) -> Option<QueuedFrame> {
        let queue = self.modules.get_mut(&extension_id)?;
        let frame = queue.bulk.pop_front()?;
        queue.bytes -= frame.frame_len;
        Some(queued_from_module(extension_id, frame))
    }

    fn next_module(&mut self) -> Option<QueuedFrame> {
        let waiting = self.waiting_modules();
        if waiting.is_empty() {
            self.single_module = None;
            self.single_control_streak = 0;
            return None;
        }
        if waiting.len() == 1 {
            let ext = waiting[0];
            let (has_control, has_bulk) = {
                let queue = self.modules.get(&ext)?;
                (!queue.control.is_empty(), !queue.bulk.is_empty())
            };
            if has_control && has_bulk {
                let continue_streak = self.single_module == Some(ext);
                if continue_streak && self.single_control_streak >= 4 {
                    self.single_control_streak = 0;
                    self.single_module = Some(ext);
                    return self.pop_bulk(ext);
                }
                if continue_streak {
                    self.single_control_streak += 1;
                } else {
                    self.single_module = Some(ext);
                    self.single_control_streak = 1;
                }
                self.pop_control(ext)
            } else if has_control {
                self.single_module = Some(ext);
                self.single_control_streak = 0;
                self.pop_control(ext)
            } else {
                self.single_module = Some(ext);
                self.single_control_streak = 0;
                self.pop_bulk(ext)
            }
        } else {
            self.single_module = None;
            self.single_control_streak = 0;
            // Multiple modules are waiting: round-robin across all of them,
            // regardless of lane, so a bulk-only module cannot starve behind
            // another module's control stream. Within the selected module,
            // control frames take priority over its own bulk frames.
            let picked = self.pick_round_robin(&waiting);
            let has_control = self
                .modules
                .get(&picked)
                .is_some_and(|queue| !queue.control.is_empty());
            if has_control {
                self.pop_control(picked)
            } else {
                self.pop_bulk(picked)
            }
        }
    }

    /// Returns the next frame to send according to priority slots, starvation
    /// prevention and lane fairness.
    pub fn next(&mut self) -> Option<QueuedFrame> {
        let has_modules = self.has_module_frames();
        if !self.priority.is_empty() {
            if !has_modules || self.safety_streak < 4 {
                let frame = self.priority.pop_front()?;
                if has_modules {
                    self.safety_streak += 1;
                } else {
                    self.safety_streak = 0;
                }
                return Some(frame);
            }
            self.safety_streak = 0;
            return self.next_module();
        }
        self.safety_streak = 0;
        self.next_module()
    }
}

fn queued_from_module(extension_id: u16, frame: ModuleFrame) -> QueuedFrame {
    let lane = frame.lane();
    QueuedFrame {
        extension_id: Some(extension_id),
        lane,
        header: Some(frame.header),
        safety: None,
        payload: frame.payload,
        frame_len: frame.frame_len,
        coalesce_key: frame.coalesce_key,
    }
}

/// Subsession state machine state.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SubsessionState {
    /// Open sent/received, waiting for Accept or Refuse.
    Opening,
    /// Waiting for approval; open timeout is paused.
    Pending,
    /// Accept received/sent, data flows.
    Active,
    /// Closed or refused.
    Closed,
}

/// Public snapshot of a subsession.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SubsessionInfo {
    /// Module extension id.
    pub extension_id: u16,
    /// Subsession id.
    pub subsession_id: u32,
    /// Envelope generation.
    pub generation: u16,
    /// Side that opened the subsession.
    pub opener: EnvelopeSide,
    /// Current state.
    pub state: SubsessionState,
    /// Selected wire version after Accept.
    pub selected_wire: Option<u16>,
    /// Negotiated constraints after Accept.
    pub negotiated: Option<Negotiated>,
    /// Held pre-Accept Data frames.
    pub held_frames: usize,
}

/// Why an incoming frame was discarded.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DiscardReason {
    /// M-01 header CBOR decode failed.
    MalformedHeader,
    /// M-02 unknown kind.
    UnknownKind,
    /// M-03 header array shorter than five required fields.
    ShortHeader,
    /// M-04 envelope_generation is zero.
    GenerationZero,
    /// Unknown message from a non-envelope variant or wrong direction.
    UnexpectedVariant,
    /// M-11 unknown subsession id for a non-Open frame.
    UnknownSubsession,
    /// M-12 Data arrived on the control lane.
    DataOnControlLane,
    /// M-13 control kind arrived on the bulk lane.
    ControlKindOnBulkLane,
    /// M-14 Data arrived for a control-only module.
    DataOnControlOnlyModule,
    /// Module not registered locally.
    UnknownModule,
    /// M-19 Refuse kind fields invalid.
    RefuseKindFieldInvalid,
    /// M-21 pre-selection Refuse wire_version is not opener max.
    RefuseWireVersionMismatch,
    /// M-22 Data/Close had negotiated or refuse_reason set.
    DataCloseForbiddenField,
    /// M-25 Data generation mismatch.
    DataGenerationMismatch,
    /// M-26 Close/Refuse generation mismatch.
    CloseGenerationMismatch,
    /// M-27 Active Data wire_version mismatch.
    DataWireVersionMismatch,
    /// M-28 Active Close wire_version mismatch.
    CloseWireVersionMismatch,
    /// M-30 Data/Accept after close.
    PostCloseDataAccept,
    /// Opener sent Data before Accept (discarded by responder).
    OpenerPreAcceptDataViolation,
    /// M-37 frame oversize.
    FrameOversize,
    /// Header extension_id does not match the subsession's module.
    ExtensionIdMismatch,
    /// Module does not declare the bulk lane.
    BulkLaneNotSupported,
    /// Module uses legacy zero sentinel; envelope rules do not apply.
    LegacyModule,
    /// A held frame could not fit any hold budget and was dropped.
    HoldOverflowDropped,
}

impl fmt::Display for DiscardReason {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{self:?}")
    }
}

/// Why a valid-looking Open was rejected with Refuse.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OpenRejectCause {
    /// M-05 Open generation is not 1 (fresh id) or not previous+1 (reuse).
    Generation,
    /// M-06 subsession id parity or zero violation.
    SubsessionId,
    /// M-07 Open wire_version is not the opener advertised max.
    WireVersion,
    /// M-08 Open carried negotiated or refuse_reason.
    ForbiddenField,
    /// M-09 Open payload null or not a canonical CBOR map.
    PayloadShape,
    /// M-10 module decoder rejected Open payload.
    ModuleDecode,
    /// M-31 duplicate Open for an existing subsession.
    Duplicate,
    /// M-32 max_subsessions limit reached.
    SubsessionLimit,
    /// M-33 module queue is full on a Never module.
    QueueFull,
    /// Module unknown or not advertised.
    PeerUnsupported,
    /// Queue frame limit.
    FrameOversize,
}

/// Audit event emitted for malformed/refused envelopes that require auditing.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EnvelopeAuditKind {
    /// M-08 Open forbidden field.
    OpenForbiddenField,
    /// M-09 Open payload shape invalid.
    OpenPayloadInvalid,
    /// M-10 Open payload module decode failed.
    OpenModuleDecode,
    /// M-24 Data payload module decode failed.
    DataModuleDecode,
}

/// Audit record for an envelope discard/refusal.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct EnvelopeAudit {
    /// Module extension id.
    pub extension_id: Option<u16>,
    /// Subsession id when known.
    pub subsession_id: Option<u32>,
    /// Audit kind.
    pub kind: EnvelopeAuditKind,
}

/// Outcome of receiving one envelope frame.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FrameOutcome {
    /// Frame discarded without state change or reply.
    Discarded(DiscardReason),
    /// Valid Open created a subsession (waiting for Accept).
    Opened { subsession_id: u32 },
    /// Valid Open rejected and Refuse sent.
    OpenRejected {
        subsession_id: u32,
        reason: u8,
        cause: OpenRejectCause,
    },
    /// Valid Accept activated the subsession.
    Accepted {
        subsession_id: u32,
        selected_wire: u16,
        delivered_held: usize,
        discarded_held: usize,
    },
    /// Invalid Accept discarded, Close sent, subsession terminated (M-15..18).
    InvalidAcceptClosed { subsession_id: u32, reason: u8 },
    /// Valid Refuse processed and subsession terminated.
    Refused { subsession_id: u32, reason: u8 },
    /// Data frame was delivered to the module.
    DataDelivered { subsession_id: u32 },
    /// Data frame was held before Accept.
    DataHeld {
        subsession_id: u32,
        held_frames: usize,
    },
    /// Data module decode failed; Close sent and subsession terminated (M-24).
    DataDecodeFailedClosed { subsession_id: u32, reason: u8 },
    /// Close processed; subsession terminated.
    Closed {
        subsession_id: u32,
        reason: Option<u8>,
    },
    /// Active Refuse received; Close sent and subsession terminated.
    ActiveRefuseClosed { subsession_id: u32, reason: u8 },
    /// Hold overflow on a Never module; Close sent and subsession terminated.
    HoldOverflowClosed { subsession_id: u32, reason: u8 },
    /// Hold expired on a Never module; Close sent and subsession terminated.
    HoldExpiredClosed { subsession_id: u32, reason: u8 },
}

/// Result of processing one incoming frame.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReceiveResult {
    /// Frame outcome.
    pub outcome: FrameOutcome,
    /// Audit events emitted.
    pub audits: Vec<EnvelopeAudit>,
}

/// Outbound send result.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SendOutcome {
    /// Frame was queued.
    Queued { header: EnvelopeHeader },
    /// Frame was dropped (frame oversize or queue drop policy).
    Dropped(EnqueueReject),
    /// Data overflow closed the subsession; Close is queued.
    ClosedForQueueFull { reason: u8 },
    /// Control frame coalesced/replaced.
    Coalesced { header: EnvelopeHeader },
    /// Control frame queued after dropping oldest frames.
    DroppedOldest {
        header: EnvelopeHeader,
        count: usize,
    },
}

/// Error opening a local subsession.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OpenError {
    /// Module unknown or not envelope capable.
    UnknownModule,
    /// Bad parameter payload (not a canonical CBOR map).
    InvalidParameters,
    /// max_subsessions reached.
    SubsessionLimit,
    /// Module queue is full.
    QueueFull,
    /// Subsession id space exhausted.
    NoSubsessionId,
}

/// Error for local accept/refuse/close/send operations.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EnvelopeError {
    /// Unknown module extension id.
    UnknownModule,
    /// Unknown subsession id.
    UnknownSubsession,
    /// Operation is invalid in the current state.
    InvalidState,
    /// Module or wire negotiation failed.
    Negotiation(NegotiationError),
    /// Module does not support the bulk lane.
    NoBulkLane,
    /// Frame limit or queue rejected the frame.
    Queue(SendOutcome),
    /// Zero limit or invalid constraint.
    InvalidConstraint,
}

/// Result of a local Open.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OpenSent {
    /// Allocated subsession id.
    pub subsession_id: u32,
    /// Generated Open header.
    pub header: EnvelopeHeader,
}

/// Accept constraints chosen by the responder.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AcceptConstraints {
    /// Read-only mode.
    pub read_only: bool,
    /// Optional lifetime in seconds; Some(0) is invalid.
    pub expires_in_secs: Option<u32>,
    /// Subsession limit; zero is invalid.
    pub subsession_limit: u8,
}

impl AcceptConstraints {
    /// Default constraints with no expiry and the module subsession limit.
    pub fn for_module(protocol: &ModuleProtocol) -> Self {
        Self {
            read_only: false,
            expires_in_secs: None,
            subsession_limit: protocol.max_subsessions.max(1),
        }
    }
}

/// Fine-grained module payload decoder hook (M-10 and M-24).
pub trait ModulePayloadDecoder {
    /// Validates a canonical Open parameter payload.
    fn decode_open(&mut self, extension_id: u16, payload: &[u8]) -> bool;
    /// Validates an Active Data payload.
    fn decode_data(&mut self, extension_id: u16, payload: Option<&[u8]>) -> bool;
}

/// Decoder that accepts every module payload (core envelope tests).
#[derive(Debug, Default)]
pub struct AcceptAllDecoder;

impl ModulePayloadDecoder for AcceptAllDecoder {
    fn decode_open(&mut self, _extension_id: u16, _payload: &[u8]) -> bool {
        true
    }

    fn decode_data(&mut self, _extension_id: u16, _payload: Option<&[u8]>) -> bool {
        true
    }
}

/// Tick-driven subsession event.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TickEvent {
    /// Open timed out without Accept (treated as peer_unsupported).
    OpenTimeout { subsession_id: u32, reason: u8 },
    /// Held pre-Accept Data expired (non-Never modules drop data only).
    HoldExpired { subsession_id: u32, dropped: usize },
    /// Held pre-Accept Data expired on a Never module; Close queued.
    HoldExpiredClosed { subsession_id: u32, reason: u8 },
    /// Granted lifetime expired; Close queued and subsession closed.
    SessionExpired { subsession_id: u32 },
}

/// Hold buffer limits (PRD-2 appendix G).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct HoldLimits {
    /// Maximum held frames per subsession.
    pub per_subsession_frames: usize,
    /// Maximum held bytes per subsession.
    pub per_subsession_bytes: usize,
    /// Maximum held bytes per peer.
    pub per_peer_bytes: usize,
    /// Maximum held bytes for the host across peers.
    pub host_bytes: usize,
}

impl Default for HoldLimits {
    fn default() -> Self {
        Self {
            per_subsession_frames: 16,
            per_subsession_bytes: 4 * 1024 * 1024,
            per_peer_bytes: 8 * 1024 * 1024,
            host_bytes: 16 * 1024 * 1024,
        }
    }
}

/// Open timeout in milliseconds.
pub const OPEN_TIMEOUT_MS: u64 = 10_000;
/// Pre-Accept hold expiry in milliseconds.
pub const HOLD_TTL_MS: u64 = 5_000;

#[derive(Debug, Clone)]
struct HeldFrame {
    header: EnvelopeHeader,
    payload: Option<Vec<u8>>,
    frame_len: usize,
}

#[derive(Debug, Clone)]
struct Subsession {
    extension_id: u16,
    subsession_id: u32,
    generation: u16,
    opener: EnvelopeSide,
    state: SubsessionState,
    open_wire_version: u16,
    selected_wire: Option<u16>,
    negotiated: Option<Negotiated>,
    open_deadline_ms: Option<u64>,
    expiry_ms: Option<u64>,
    held: VecDeque<HeldFrame>,
    hold_bytes: usize,
    hold_since_ms: Option<u64>,
    close_reason: Option<u8>,
}

impl Subsession {
    fn info(&self) -> SubsessionInfo {
        SubsessionInfo {
            extension_id: self.extension_id,
            subsession_id: self.subsession_id,
            generation: self.generation,
            opener: self.opener,
            state: self.state,
            selected_wire: self.selected_wire,
            negotiated: self.negotiated,
            held_frames: self.held.len(),
        }
    }
}

/// Pure SESSION 2 envelope endpoint for one peer.
pub struct EnvelopeEndpoint {
    side: EnvelopeSide,
    protocols: BTreeMap<u16, ModuleProtocol>,
    peer_advertised: BTreeMap<u16, AdvertisedRange>,
    subsessions: BTreeMap<u32, Subsession>,
    queues: PeerQueues,
    decoder: Box<dyn ModulePayloadDecoder>,
    now_ms: u64,
    next_subsession_id: u32,
    peer_held_bytes: usize,
    host_held_bytes: usize,
    hold_limits: HoldLimits,
}

impl EnvelopeEndpoint {
    /// Creates an endpoint for `side` with the local module protocols.
    pub fn new(side: EnvelopeSide, protocols: Vec<ModuleProtocol>) -> Self {
        let mut map = BTreeMap::new();
        let mut peer_advertised = BTreeMap::new();
        let mut queue_protocols = Vec::with_capacity(protocols.len());
        for protocol in protocols {
            map.insert(protocol.extension_id, protocol.clone());
            peer_advertised.insert(
                protocol.extension_id,
                AdvertisedRange::new(protocol.wire_min, protocol.wire_max),
            );
            queue_protocols.push(protocol);
        }
        Self {
            side,
            protocols: map,
            peer_advertised,
            subsessions: BTreeMap::new(),
            queues: PeerQueues::new(queue_protocols),
            decoder: Box::new(AcceptAllDecoder),
            now_ms: 0,
            next_subsession_id: match side {
                EnvelopeSide::Controller => 1,
                EnvelopeSide::Host => 2,
            },
            peer_held_bytes: 0,
            host_held_bytes: 0,
            hold_limits: HoldLimits::default(),
        }
    }

    /// Local endpoint side.
    pub fn side(&self) -> EnvelopeSide {
        self.side
    }

    /// Current virtual time in milliseconds.
    pub fn now_ms(&self) -> u64 {
        self.now_ms
    }

    /// Sets the virtual clock used by timeouts and expiry.
    pub fn set_time_ms(&mut self, now_ms: u64) {
        self.now_ms = now_ms;
    }

    /// Advances the virtual clock by `delta_ms`.
    pub fn advance_ms(&mut self, delta_ms: u64) {
        self.now_ms = self.now_ms.saturating_add(delta_ms);
    }

    /// Replaces the module payload decoder hook.
    pub fn set_decoder(&mut self, decoder: Box<dyn ModulePayloadDecoder>) {
        self.decoder = decoder;
    }

    /// Overrides the peer capability advertisement wire range for one module.
    pub fn set_peer_advertised(&mut self, extension_id: u16, range: AdvertisedRange) {
        self.peer_advertised.insert(extension_id, range);
    }

    /// Returns the configured peer advertisement range for one module.
    pub fn peer_advertised(&self, extension_id: u16) -> Option<AdvertisedRange> {
        self.peer_advertised.get(&extension_id).copied()
    }

    /// Returns a local module protocol.
    pub fn module(&self, extension_id: u16) -> Option<&ModuleProtocol> {
        self.protocols.get(&extension_id)
    }

    /// Replaces queue hold limits (tests for hold budgets).
    pub fn set_hold_limits(&mut self, limits: HoldLimits) {
        self.hold_limits = limits;
    }

    /// Returns the per-peer outbound queues.
    pub fn queues(&self) -> &PeerQueues {
        &self.queues
    }

    /// Returns mutable per-peer outbound queues.
    pub fn queues_mut(&mut self) -> &mut PeerQueues {
        &mut self.queues
    }

    /// Returns a subsession snapshot.
    pub fn subsession(&self, subsession_id: u32) -> Option<SubsessionInfo> {
        self.subsessions.get(&subsession_id).map(Subsession::info)
    }

    /// Returns a subsession state.
    pub fn subsession_state(&self, subsession_id: u32) -> Option<SubsessionState> {
        self.subsessions
            .get(&subsession_id)
            .map(|subsession| subsession.state)
    }

    /// Returns the held frame count for a subsession.
    pub fn held_frames(&self, subsession_id: u32) -> usize {
        self.subsessions
            .get(&subsession_id)
            .map_or(0, |subsession| subsession.held.len())
    }

    /// Counts non-closed subsessions for one module.
    pub fn live_subsessions(&self, extension_id: u16) -> usize {
        self.subsessions
            .values()
            .filter(|subsession| {
                subsession.extension_id == extension_id
                    && subsession.state != SubsessionState::Closed
            })
            .count()
    }

    /// Drains the next outbound frame from the priority/module scheduler.
    pub fn pop_outbound(&mut self) -> Option<QueuedFrame> {
        self.queues.next()
    }

    /// Drains all currently schedulable outbound frames.
    pub fn drain_outbound(&mut self) -> Vec<QueuedFrame> {
        let mut out = Vec::new();
        while let Some(frame) = self.pop_outbound() {
            out.push(frame);
        }
        out
    }

    /// Processes one encoded SESSION 2 envelope variant message from the peer.
    pub fn receive_cbor(&mut self, payload: &[u8]) -> ReceiveResult {
        let message = match parse_envelope_message(payload) {
            Ok(message) => message,
            Err(error) => {
                let reason = match error {
                    EnvelopeParseError::MalformedHeader(_) => DiscardReason::MalformedHeader,
                    EnvelopeParseError::UnknownKind(_) => DiscardReason::UnknownKind,
                    EnvelopeParseError::ShortHeader(_) => DiscardReason::ShortHeader,
                    EnvelopeParseError::NotEnvelopeVariant(_) => DiscardReason::UnexpectedVariant,
                };
                return discard(reason);
            }
        };
        let expected_direction = match self.side {
            EnvelopeSide::Host => MessageDirection::Controller,
            EnvelopeSide::Controller => MessageDirection::Host,
        };
        if message.direction != expected_direction {
            return discard(DiscardReason::UnexpectedVariant);
        }
        let header = message.header;
        if header.envelope_generation == 0 {
            return discard(DiscardReason::GenerationZero);
        }
        if message.lane == airhand_proto::SessionLane::Control && header.kind.is_bulk() {
            return discard(DiscardReason::DataOnControlLane);
        }
        if message.lane == airhand_proto::SessionLane::Bulk && header.kind.is_control() {
            return discard(DiscardReason::ControlKindOnBulkLane);
        }
        let lane = if header.kind.is_bulk() {
            EnvelopeLane::Bulk
        } else {
            EnvelopeLane::Control
        };
        let Some(protocol) = self.protocols.get(&header.extension_id).cloned() else {
            if header.kind == EnvelopeKind::Open {
                let reason = 8;
                let generation = header.envelope_generation.max(1);
                let wire_version = header.wire_version;
                self.queue_refuse(
                    header.extension_id,
                    header.subsession_id,
                    generation,
                    wire_version,
                    reason,
                );
                return ReceiveResult {
                    outcome: FrameOutcome::OpenRejected {
                        subsession_id: header.subsession_id,
                        reason,
                        cause: OpenRejectCause::PeerUnsupported,
                    },
                    audits: Vec::new(),
                };
            }
            return discard(DiscardReason::UnknownModule);
        };
        if protocol.is_zero_sentinel() {
            return discard(DiscardReason::LegacyModule);
        }
        if !protocol.supports_lane(lane) {
            if lane == EnvelopeLane::Bulk {
                if protocol.supports_lane(EnvelopeLane::Control) {
                    return discard(DiscardReason::DataOnControlOnlyModule);
                }
                return discard(DiscardReason::BulkLaneNotSupported);
            }
            return discard(DiscardReason::UnknownModule);
        }
        let wire_len = payload.len() + SEAL_OVERHEAD;
        if !protocol.frame_fits(lane, wire_len) {
            return discard(DiscardReason::FrameOversize);
        }

        match header.kind {
            EnvelopeKind::Open => self.handle_open(header, &protocol, wire_len),
            EnvelopeKind::Accept => self.handle_accept(header),
            EnvelopeKind::Refuse => self.handle_refuse(header),
            EnvelopeKind::Data => self.handle_data(header, &protocol, wire_len),
            EnvelopeKind::Close => self.handle_close(header, &protocol),
        }
    }

    fn queue_refuse(
        &mut self,
        extension_id: u16,
        subsession_id: u32,
        generation: u16,
        wire_version: u16,
        reason: u8,
    ) {
        let header = EnvelopeHeader {
            extension_id,
            kind: EnvelopeKind::Refuse,
            wire_version,
            subsession_id,
            envelope_generation: generation.max(1),
            negotiated: None,
            refuse_reason: Some(reason),
            payload: None,
        };
        let frame = ModuleFrame::new(self.side, header);
        self.queues.enqueue_control_forced(frame);
    }

    fn queue_close(
        &mut self,
        extension_id: u16,
        subsession_id: u32,
        generation: u16,
        wire_version: u16,
        reason: Option<&str>,
    ) {
        let header = EnvelopeHeader {
            extension_id,
            kind: EnvelopeKind::Close,
            wire_version,
            subsession_id,
            envelope_generation: generation.max(1),
            negotiated: None,
            refuse_reason: None,
            payload: reason.map(|name| name.as_bytes().to_vec()),
        };
        self.queues.enqueue_close(self.side, header);
    }

    fn clear_hold(&mut self, subsession_id: u32) -> usize {
        let Some(subsession) = self.subsessions.get_mut(&subsession_id) else {
            return 0;
        };
        let dropped = subsession.held.len();
        let bytes = subsession.hold_bytes;
        subsession.held.clear();
        subsession.hold_bytes = 0;
        subsession.hold_since_ms = None;
        self.peer_held_bytes = self.peer_held_bytes.saturating_sub(bytes);
        self.host_held_bytes = self.host_held_bytes.saturating_sub(bytes);
        dropped
    }

    fn close_subsession(&mut self, subsession_id: u32, reason: Option<u8>) {
        self.clear_hold(subsession_id);
        if let Some(subsession) = self.subsessions.get_mut(&subsession_id) {
            subsession.state = SubsessionState::Closed;
            subsession.open_deadline_ms = None;
            subsession.expiry_ms = None;
            subsession.close_reason = reason;
        }
    }

    fn reject_open(
        &mut self,
        header: &EnvelopeHeader,
        protocol: &ModuleProtocol,
        reason: u8,
        cause: OpenRejectCause,
        audit: Option<EnvelopeAuditKind>,
    ) -> ReceiveResult {
        let peer_max = self
            .peer_advertised
            .get(&header.extension_id)
            .map(|range| range.wire_max)
            .unwrap_or(protocol.wire_max);
        let generation = header.envelope_generation.max(1);
        self.queue_refuse(
            header.extension_id,
            header.subsession_id,
            generation,
            peer_max,
            reason,
        );
        let audits = audit
            .map(|kind| {
                vec![EnvelopeAudit {
                    extension_id: Some(header.extension_id),
                    subsession_id: Some(header.subsession_id),
                    kind,
                }]
            })
            .unwrap_or_default();
        ReceiveResult {
            outcome: FrameOutcome::OpenRejected {
                subsession_id: header.subsession_id,
                reason,
                cause,
            },
            audits,
        }
    }

    fn handle_open(
        &mut self,
        header: EnvelopeHeader,
        protocol: &ModuleProtocol,
        _wire_len: usize,
    ) -> ReceiveResult {
        let opener = self.side.peer();
        if !valid_subsession_id(opener, header.subsession_id) {
            return self.reject_open(&header, protocol, 14, OpenRejectCause::SubsessionId, None);
        }
        if let Some(existing) = self.subsessions.get(&header.subsession_id) {
            if existing.state != SubsessionState::Closed {
                return self.reject_open(&header, protocol, 14, OpenRejectCause::Duplicate, None);
            }
            let expected = existing.generation.checked_add(1);
            if expected != Some(header.envelope_generation) {
                return self.reject_open(&header, protocol, 14, OpenRejectCause::Generation, None);
            }
        } else if header.envelope_generation != 1 {
            return self.reject_open(&header, protocol, 14, OpenRejectCause::Generation, None);
        }
        let peer_max = self
            .peer_advertised
            .get(&header.extension_id)
            .map(|range| range.wire_max)
            .unwrap_or(protocol.wire_max);
        if header.wire_version != peer_max {
            return self.reject_open(&header, protocol, 14, OpenRejectCause::WireVersion, None);
        }
        if header.negotiated.is_some() || header.refuse_reason.is_some() {
            return self.reject_open(
                &header,
                protocol,
                14,
                OpenRejectCause::ForbiddenField,
                Some(EnvelopeAuditKind::OpenForbiddenField),
            );
        }
        if !open_payload_is_valid(header.payload.as_deref()) {
            return self.reject_open(
                &header,
                protocol,
                14,
                OpenRejectCause::PayloadShape,
                Some(EnvelopeAuditKind::OpenPayloadInvalid),
            );
        }
        let module_payload = header.payload.as_deref().unwrap_or_default();
        if !self
            .decoder
            .decode_open(header.extension_id, module_payload)
        {
            return self.reject_open(
                &header,
                protocol,
                14,
                OpenRejectCause::ModuleDecode,
                Some(EnvelopeAuditKind::OpenModuleDecode),
            );
        }
        let live = self.live_subsessions(header.extension_id);
        if live >= protocol.max_subsessions as usize {
            return self.reject_open(
                &header,
                protocol,
                14,
                OpenRejectCause::SubsessionLimit,
                None,
            );
        }
        if self.queues.is_full(header.extension_id) {
            return self.reject_open(&header, protocol, 14, OpenRejectCause::QueueFull, None);
        }
        let subsession_id = header.subsession_id;
        if let Some(existing) = self.subsessions.get(&subsession_id) {
            if existing.state == SubsessionState::Closed {
                self.subsessions.remove(&subsession_id);
            }
        }
        let deadline = self.now_ms + OPEN_TIMEOUT_MS;
        self.subsessions.insert(
            subsession_id,
            Subsession {
                extension_id: header.extension_id,
                subsession_id,
                generation: header.envelope_generation,
                opener,
                state: SubsessionState::Opening,
                open_wire_version: header.wire_version,
                selected_wire: None,
                negotiated: None,
                open_deadline_ms: Some(deadline),
                expiry_ms: None,
                held: VecDeque::new(),
                hold_bytes: 0,
                hold_since_ms: None,
                close_reason: None,
            },
        );
        ReceiveResult {
            outcome: FrameOutcome::Opened { subsession_id },
            audits: Vec::new(),
        }
    }

    fn invalid_accept_close(&mut self, subsession_id: u32, reason: u8) -> ReceiveResult {
        let (extension_id, generation, wire_version) = match self.subsessions.get(&subsession_id) {
            Some(subsession) => (
                subsession.extension_id,
                subsession.generation,
                subsession.open_wire_version,
            ),
            None => return discard(DiscardReason::UnknownSubsession),
        };
        self.queue_close(
            extension_id,
            subsession_id,
            generation,
            wire_version,
            reason_name(reason),
        );
        self.close_subsession(subsession_id, Some(reason));
        ReceiveResult {
            outcome: FrameOutcome::InvalidAcceptClosed {
                subsession_id,
                reason,
            },
            audits: Vec::new(),
        }
    }

    fn handle_accept(&mut self, header: EnvelopeHeader) -> ReceiveResult {
        let subsession_id = header.subsession_id;
        let Some(subsession) = self.subsessions.get(&subsession_id).cloned() else {
            return discard(DiscardReason::UnknownSubsession);
        };
        if subsession.state == SubsessionState::Closed {
            return discard(DiscardReason::PostCloseDataAccept);
        }
        if subsession.state != SubsessionState::Opening
            && subsession.state != SubsessionState::Pending
        {
            return discard(DiscardReason::PostCloseDataAccept);
        }
        if self.side != subsession.opener {
            return discard(DiscardReason::UnexpectedVariant);
        }
        if header.extension_id != subsession.extension_id {
            return discard(DiscardReason::UnknownModule);
        }
        if header.envelope_generation != subsession.generation {
            return discard(DiscardReason::CloseGenerationMismatch);
        }
        let Some(negotiated) = header.negotiated else {
            return self.invalid_accept_close(subsession_id, 14);
        };
        if header.payload.is_some() || header.refuse_reason.is_some() {
            return self.invalid_accept_close(subsession_id, 14);
        }
        if header.wire_version != negotiated.selected_wire {
            return self.invalid_accept_close(subsession_id, 14);
        }
        let Some(protocol) = self.protocols.get(&subsession.extension_id).cloned() else {
            return self.invalid_accept_close(subsession_id, 14);
        };
        let low = protocol.wire_min.max(protocol.wire_security_floor);
        if negotiated.selected_wire < low || negotiated.selected_wire > protocol.wire_max {
            return self.invalid_accept_close(subsession_id, 14);
        }
        if negotiated.expires_in_secs == Some(0)
            || negotiated.subsession_limit == 0
            || negotiated.subsession_limit > protocol.max_subsessions
        {
            return self.invalid_accept_close(subsession_id, 14);
        }
        let selected = negotiated.selected_wire;
        let expiry_ms = negotiated
            .expires_in_secs
            .map(|secs| self.now_ms + u64::from(secs) * 1000);
        let held_frames: Vec<HeldFrame> = {
            let subsession = self
                .subsessions
                .get_mut(&subsession_id)
                .expect("subsession exists");
            subsession.state = SubsessionState::Active;
            subsession.selected_wire = Some(selected);
            subsession.negotiated = Some(negotiated);
            subsession.open_deadline_ms = None;
            subsession.expiry_ms = expiry_ms;
            let old_bytes = subsession.hold_bytes;
            let held = subsession.held.drain(..).collect();
            subsession.hold_bytes = 0;
            subsession.hold_since_ms = None;
            self.peer_held_bytes = self.peer_held_bytes.saturating_sub(old_bytes);
            self.host_held_bytes = self.host_held_bytes.saturating_sub(old_bytes);
            held
        };
        let mut delivered = 0usize;
        let mut discarded = 0usize;
        let mut failed_decode = false;
        for frame in held_frames {
            if frame.header.envelope_generation != subsession.generation
                || frame.header.wire_version != selected
            {
                discarded += 1;
                continue;
            }
            if !self
                .decoder
                .decode_data(subsession.extension_id, frame.payload.as_deref())
            {
                failed_decode = true;
                break;
            }
            delivered += 1;
        }
        if failed_decode {
            self.queue_close(
                subsession.extension_id,
                subsession_id,
                subsession.generation,
                selected,
                reason_name(14),
            );
            self.close_subsession(subsession_id, Some(14));
            return ReceiveResult {
                outcome: FrameOutcome::DataDecodeFailedClosed {
                    subsession_id,
                    reason: 14,
                },
                audits: vec![EnvelopeAudit {
                    extension_id: Some(subsession.extension_id),
                    subsession_id: Some(subsession_id),
                    kind: EnvelopeAuditKind::DataModuleDecode,
                }],
            };
        }
        ReceiveResult {
            outcome: FrameOutcome::Accepted {
                subsession_id,
                selected_wire: selected,
                delivered_held: delivered,
                discarded_held: discarded,
            },
            audits: Vec::new(),
        }
    }

    fn opener_advertised_max(&self, subsession: &Subsession, protocol: &ModuleProtocol) -> u16 {
        if subsession.opener == self.side {
            protocol.wire_max
        } else {
            self.peer_advertised
                .get(&subsession.extension_id)
                .map(|range| range.wire_max)
                .unwrap_or(subsession.open_wire_version)
        }
    }

    fn handle_refuse(&mut self, header: EnvelopeHeader) -> ReceiveResult {
        let subsession_id = header.subsession_id;
        let Some(subsession) = self.subsessions.get(&subsession_id).cloned() else {
            return discard(DiscardReason::UnknownSubsession);
        };
        if subsession.state == SubsessionState::Closed {
            return discard(DiscardReason::PostCloseDataAccept);
        }
        if header.extension_id != subsession.extension_id {
            return discard(DiscardReason::ExtensionIdMismatch);
        }
        if header.negotiated.is_some() || header.payload.is_some() || header.refuse_reason.is_none()
        {
            return discard(DiscardReason::RefuseKindFieldInvalid);
        }
        if header.envelope_generation != subsession.generation {
            return discard(DiscardReason::CloseGenerationMismatch);
        }
        let reason = normalize_refuse_reason(header.refuse_reason.unwrap_or(14));
        if subsession.state == SubsessionState::Opening
            || subsession.state == SubsessionState::Pending
        {
            let Some(protocol) = self.protocols.get(&subsession.extension_id).cloned() else {
                return discard(DiscardReason::UnknownModule);
            };
            let expected = self.opener_advertised_max(&subsession, &protocol);
            if header.wire_version != expected {
                return discard(DiscardReason::RefuseWireVersionMismatch);
            }
            self.close_subsession(subsession_id, Some(reason));
            ReceiveResult {
                outcome: FrameOutcome::Refused {
                    subsession_id,
                    reason,
                },
                audits: Vec::new(),
            }
        } else if subsession.state == SubsessionState::Active {
            let wire_version = subsession
                .selected_wire
                .unwrap_or(subsession.open_wire_version);
            self.queue_close(
                subsession.extension_id,
                subsession_id,
                subsession.generation,
                wire_version,
                reason_name(reason),
            );
            self.close_subsession(subsession_id, Some(reason));
            ReceiveResult {
                outcome: FrameOutcome::ActiveRefuseClosed {
                    subsession_id,
                    reason,
                },
                audits: Vec::new(),
            }
        } else {
            discard(DiscardReason::PostCloseDataAccept)
        }
    }

    fn handle_data(
        &mut self,
        header: EnvelopeHeader,
        protocol: &ModuleProtocol,
        wire_len: usize,
    ) -> ReceiveResult {
        let subsession_id = header.subsession_id;
        let Some(subsession) = self.subsessions.get(&subsession_id).cloned() else {
            return discard(DiscardReason::UnknownSubsession);
        };
        if subsession.state == SubsessionState::Closed {
            return discard(DiscardReason::PostCloseDataAccept);
        }
        if header.negotiated.is_some() || header.refuse_reason.is_some() {
            return discard(DiscardReason::DataCloseForbiddenField);
        }
        if header.envelope_generation != subsession.generation {
            return discard(DiscardReason::DataGenerationMismatch);
        }
        if header.extension_id != subsession.extension_id {
            return discard(DiscardReason::UnknownModule);
        }

        if subsession.state == SubsessionState::Opening
            || subsession.state == SubsessionState::Pending
        {
            if self.side.peer() == subsession.opener {
                return discard(DiscardReason::OpenerPreAcceptDataViolation);
            }
            return self.hold_data(header, protocol, wire_len);
        }
        let selected = subsession.selected_wire.unwrap_or(0);
        if header.wire_version != selected {
            return discard(DiscardReason::DataWireVersionMismatch);
        }
        if !self
            .decoder
            .decode_data(subsession.extension_id, header.payload.as_deref())
        {
            self.queue_close(
                subsession.extension_id,
                subsession_id,
                subsession.generation,
                selected,
                reason_name(14),
            );
            self.close_subsession(subsession_id, Some(14));
            return ReceiveResult {
                outcome: FrameOutcome::DataDecodeFailedClosed {
                    subsession_id,
                    reason: 14,
                },
                audits: vec![EnvelopeAudit {
                    extension_id: Some(subsession.extension_id),
                    subsession_id: Some(subsession_id),
                    kind: EnvelopeAuditKind::DataModuleDecode,
                }],
            };
        }
        ReceiveResult {
            outcome: FrameOutcome::DataDelivered { subsession_id },
            audits: Vec::new(),
        }
    }

    fn hold_data(
        &mut self,
        header: EnvelopeHeader,
        protocol: &ModuleProtocol,
        wire_len: usize,
    ) -> ReceiveResult {
        let subsession_id = header.subsession_id;
        let held = HeldFrame {
            header: header.clone(),
            payload: header.payload.clone(),
            frame_len: wire_len,
        };
        let (held_len, held_bytes) = match self.subsessions.get(&subsession_id) {
            Some(subsession) => (subsession.held.len(), subsession.hold_bytes),
            None => return discard(DiscardReason::UnknownSubsession),
        };
        let overflow = held_len + 1 > self.hold_limits.per_subsession_frames
            || held_bytes + wire_len > self.hold_limits.per_subsession_bytes
            || self.peer_held_bytes + wire_len > self.hold_limits.per_peer_bytes
            || self.host_held_bytes + wire_len > self.hold_limits.host_bytes;
        if overflow {
            if protocol.drop_policy == DropPolicy::Never {
                let drop_all = self.clear_hold(subsession_id);
                let _ = drop_all;
                let wire_version = self
                    .subsessions
                    .get(&subsession_id)
                    .map(|sub| sub.open_wire_version)
                    .unwrap_or(header.wire_version);
                self.queue_close(
                    header.extension_id,
                    subsession_id,
                    header.envelope_generation,
                    wire_version,
                    reason_name(14),
                );
                self.close_subsession(subsession_id, Some(14));
                return ReceiveResult {
                    outcome: FrameOutcome::HoldOverflowClosed {
                        subsession_id,
                        reason: 14,
                    },
                    audits: Vec::new(),
                };
            }
            if wire_len > self.hold_limits.per_subsession_bytes
                || self.hold_limits.per_subsession_frames == 0
                || wire_len > self.hold_limits.per_peer_bytes
                || wire_len > self.hold_limits.host_bytes
            {
                return ReceiveResult {
                    outcome: FrameOutcome::Discarded(DiscardReason::HoldOverflowDropped),
                    audits: Vec::new(),
                };
            }
            loop {
                let needs_evict = match self.subsessions.get(&subsession_id) {
                    Some(subsession) => {
                        subsession.held.len() + 1 > self.hold_limits.per_subsession_frames
                            || subsession.hold_bytes + wire_len
                                > self.hold_limits.per_subsession_bytes
                            || self.peer_held_bytes + wire_len > self.hold_limits.per_peer_bytes
                            || self.host_held_bytes + wire_len > self.hold_limits.host_bytes
                    }
                    None => false,
                };
                if !needs_evict {
                    break;
                }
                let Some(subsession) = self.subsessions.get_mut(&subsession_id) else {
                    break;
                };
                let Some(old) = subsession.held.pop_front() else {
                    break;
                };
                subsession.hold_bytes -= old.frame_len;
                self.peer_held_bytes = self.peer_held_bytes.saturating_sub(old.frame_len);
                self.host_held_bytes = self.host_held_bytes.saturating_sub(old.frame_len);
            }
        }
        // Overflow is checked before expiry.
        let expired = self
            .subsessions
            .get(&subsession_id)
            .and_then(|subsession| subsession.hold_since_ms)
            .is_some_and(|since| self.now_ms >= since + HOLD_TTL_MS);
        if expired {
            let had_held = self
                .subsessions
                .get(&subsession_id)
                .is_some_and(|subsession| !subsession.held.is_empty());
            if had_held && protocol.drop_policy == DropPolicy::Never {
                // The opener sends the Close promotion on hold expiry.
                let is_opener = self
                    .subsessions
                    .get(&subsession_id)
                    .is_some_and(|subsession| subsession.opener == self.side);
                if is_opener {
                    self.clear_hold(subsession_id);
                    let wire_version = self
                        .subsessions
                        .get(&subsession_id)
                        .map(|sub| sub.open_wire_version)
                        .unwrap_or(header.wire_version);
                    self.queue_close(
                        header.extension_id,
                        subsession_id,
                        header.envelope_generation,
                        wire_version,
                        reason_name(14),
                    );
                    self.close_subsession(subsession_id, Some(14));
                    return ReceiveResult {
                        outcome: FrameOutcome::HoldExpiredClosed {
                            subsession_id,
                            reason: 14,
                        },
                        audits: Vec::new(),
                    };
                }
            }
            self.clear_hold(subsession_id);
        }
        let Some(subsession) = self.subsessions.get_mut(&subsession_id) else {
            return discard(DiscardReason::UnknownSubsession);
        };
        if subsession.hold_since_ms.is_none() {
            subsession.hold_since_ms = Some(self.now_ms);
        }
        subsession.hold_bytes += wire_len;
        subsession.held.push_back(held);
        self.peer_held_bytes += wire_len;
        self.host_held_bytes += wire_len;
        let held_frames = subsession.held.len();
        ReceiveResult {
            outcome: FrameOutcome::DataHeld {
                subsession_id,
                held_frames,
            },
            audits: Vec::new(),
        }
    }

    fn handle_close(&mut self, header: EnvelopeHeader, protocol: &ModuleProtocol) -> ReceiveResult {
        let _ = protocol;
        let subsession_id = header.subsession_id;
        let Some(subsession) = self.subsessions.get(&subsession_id).cloned() else {
            return discard(DiscardReason::UnknownSubsession);
        };
        if subsession.state == SubsessionState::Closed {
            return discard(DiscardReason::PostCloseDataAccept);
        }
        if header.extension_id != subsession.extension_id {
            return discard(DiscardReason::ExtensionIdMismatch);
        }
        if header.negotiated.is_some() || header.refuse_reason.is_some() {
            return discard(DiscardReason::DataCloseForbiddenField);
        }
        if header.envelope_generation != subsession.generation {
            return discard(DiscardReason::CloseGenerationMismatch);
        }
        if subsession.state == SubsessionState::Active {
            let selected = subsession.selected_wire.unwrap_or(0);
            if header.wire_version != selected {
                return discard(DiscardReason::CloseWireVersionMismatch);
            }
        }
        let reason = match parse_close_payload(header.payload.as_deref()) {
            ClosePayload::Absent => None,
            ClosePayload::Reason(code) => Some(code),
        };
        self.close_subsession(subsession_id, reason);
        ReceiveResult {
            outcome: FrameOutcome::Closed {
                subsession_id,
                reason,
            },
            audits: Vec::new(),
        }
    }

    fn next_id(&mut self) -> Option<u32> {
        let start = self.next_subsession_id;
        let mut candidate = start;
        loop {
            if candidate == 0 {
                return None;
            }
            if candidate % 2 == 0 {
                if candidate < 2 {
                    candidate = 2;
                }
            }
            let parity_ok = match self.side {
                EnvelopeSide::Controller => candidate % 2 == 1,
                EnvelopeSide::Host => candidate % 2 == 0 && candidate != 0,
            };
            if parity_ok && !self.subsessions.contains_key(&candidate) {
                self.next_subsession_id = candidate.checked_add(2).unwrap_or(0);
                return Some(candidate);
            }
            candidate = candidate.checked_add(2)?;
            if candidate < start {
                return None;
            }
        }
    }

    /// Opens a subsession as the local side.
    pub fn send_open(
        &mut self,
        extension_id: u16,
        parameters: &[u8],
    ) -> Result<OpenSent, OpenError> {
        let Some(protocol) = self.protocols.get(&extension_id).cloned() else {
            return Err(OpenError::UnknownModule);
        };
        if !protocol.is_envelope() || protocol.is_zero_sentinel() {
            return Err(OpenError::UnknownModule);
        }
        if !open_payload_is_valid(Some(parameters)) {
            return Err(OpenError::InvalidParameters);
        }
        if self.live_subsessions(extension_id) >= protocol.max_subsessions as usize {
            return Err(OpenError::SubsessionLimit);
        }
        if self.queues.is_full(extension_id) {
            return Err(OpenError::QueueFull);
        }
        let Some(subsession_id) = self.next_id() else {
            return Err(OpenError::NoSubsessionId);
        };
        let header = EnvelopeHeader {
            extension_id,
            kind: EnvelopeKind::Open,
            wire_version: protocol.wire_max,
            subsession_id,
            envelope_generation: 1,
            negotiated: None,
            refuse_reason: None,
            payload: Some(parameters.to_vec()),
        };
        let frame = ModuleFrame::new(self.side, header.clone());
        match self.queues.enqueue_module(frame) {
            EnqueueOutcome::Enqueued => {}
            EnqueueOutcome::RefuseRequired { .. } => return Err(OpenError::QueueFull),
            EnqueueOutcome::DroppedNew(EnqueueReject::FrameOversize) => {
                return Err(OpenError::QueueFull);
            }
            EnqueueOutcome::DroppedNew(_) => return Err(OpenError::QueueFull),
            EnqueueOutcome::CloseRequired { .. }
            | EnqueueOutcome::Coalesced { .. }
            | EnqueueOutcome::DroppedOldest { .. } => {
                return Err(OpenError::QueueFull);
            }
        }
        self.subsessions.insert(
            subsession_id,
            Subsession {
                extension_id,
                subsession_id,
                generation: 1,
                opener: self.side,
                state: SubsessionState::Opening,
                open_wire_version: protocol.wire_max,
                selected_wire: None,
                negotiated: None,
                open_deadline_ms: Some(self.now_ms + OPEN_TIMEOUT_MS),
                expiry_ms: None,
                held: VecDeque::new(),
                hold_bytes: 0,
                hold_since_ms: None,
                close_reason: None,
            },
        );
        Ok(OpenSent {
            subsession_id,
            header,
        })
    }

    /// Sends Accept as the responder.
    pub fn send_accept(
        &mut self,
        subsession_id: u32,
        constraints: AcceptConstraints,
    ) -> Result<EnvelopeHeader, EnvelopeError> {
        let Some(subsession) = self.subsessions.get(&subsession_id).cloned() else {
            return Err(EnvelopeError::UnknownSubsession);
        };
        if subsession.state != SubsessionState::Opening
            && subsession.state != SubsessionState::Pending
        {
            return Err(EnvelopeError::InvalidState);
        }
        if self.side == subsession.opener {
            return Err(EnvelopeError::InvalidState);
        }
        let Some(protocol) = self.protocols.get(&subsession.extension_id).cloned() else {
            return Err(EnvelopeError::UnknownModule);
        };
        if constraints.expires_in_secs == Some(0)
            || constraints.subsession_limit == 0
            || constraints.subsession_limit > protocol.max_subsessions
        {
            return Err(EnvelopeError::InvalidConstraint);
        }
        let peer_range = self.peer_advertised.get(&subsession.extension_id).copied();
        let selected = match negotiate_wire(&protocol, peer_range) {
            Ok(selected) => selected,
            Err(error) => {
                let _ = self.send_refuse(subsession_id, error.reason());
                return Err(EnvelopeError::Negotiation(error));
            }
        };
        let negotiated = Negotiated {
            selected_wire: selected,
            read_only: constraints.read_only,
            expires_in_secs: constraints.expires_in_secs,
            subsession_limit: constraints.subsession_limit,
        };
        let header = EnvelopeHeader {
            extension_id: subsession.extension_id,
            kind: EnvelopeKind::Accept,
            wire_version: selected,
            subsession_id,
            envelope_generation: subsession.generation,
            negotiated: Some(negotiated),
            refuse_reason: None,
            payload: None,
        };
        let frame = ModuleFrame::new(self.side, header.clone());
        self.queues.enqueue_control_forced(frame);
        let expiry_ms = constraints
            .expires_in_secs
            .map(|secs| self.now_ms + u64::from(secs) * 1000);
        if let Some(subsession) = self.subsessions.get_mut(&subsession_id) {
            subsession.state = SubsessionState::Active;
            subsession.selected_wire = Some(selected);
            subsession.negotiated = Some(negotiated);
            subsession.open_deadline_ms = None;
            subsession.expiry_ms = expiry_ms;
        }
        Ok(header)
    }

    /// Sends Refuse as the responder (or an opener refusing before Accept).
    pub fn send_refuse(
        &mut self,
        subsession_id: u32,
        reason: u8,
    ) -> Result<EnvelopeHeader, EnvelopeError> {
        let Some(subsession) = self.subsessions.get(&subsession_id).cloned() else {
            return Err(EnvelopeError::UnknownSubsession);
        };
        if subsession.state == SubsessionState::Closed {
            return Err(EnvelopeError::InvalidState);
        }
        let Some(protocol) = self.protocols.get(&subsession.extension_id).cloned() else {
            return Err(EnvelopeError::UnknownModule);
        };
        let wire_version = subsession
            .selected_wire
            .unwrap_or_else(|| self.opener_advertised_max(&subsession, &protocol));
        let reason = normalize_refuse_reason(reason);
        let header = EnvelopeHeader {
            extension_id: subsession.extension_id,
            kind: EnvelopeKind::Refuse,
            wire_version,
            subsession_id,
            envelope_generation: subsession.generation,
            negotiated: None,
            refuse_reason: Some(reason),
            payload: None,
        };
        let frame = ModuleFrame::new(self.side, header.clone());
        self.queues.enqueue_control_forced(frame);
        self.close_subsession(subsession_id, Some(reason));
        Ok(header)
    }

    /// Marks an opening subsession as Pending approval; open timeout pauses.
    pub fn enter_pending(&mut self, subsession_id: u32) -> Result<(), EnvelopeError> {
        let Some(subsession) = self.subsessions.get_mut(&subsession_id) else {
            return Err(EnvelopeError::UnknownSubsession);
        };
        if subsession.state != SubsessionState::Opening {
            return Err(EnvelopeError::InvalidState);
        }
        subsession.state = SubsessionState::Pending;
        subsession.open_deadline_ms = None;
        Ok(())
    }

    /// Resolves a Pending subsession with approval: sends Accept and becomes Active.
    pub fn approve_pending(
        &mut self,
        subsession_id: u32,
        constraints: AcceptConstraints,
    ) -> Result<EnvelopeHeader, EnvelopeError> {
        let Some(subsession) = self.subsessions.get(&subsession_id) else {
            return Err(EnvelopeError::UnknownSubsession);
        };
        if subsession.state != SubsessionState::Pending {
            return Err(EnvelopeError::InvalidState);
        }
        if let Some(subsession) = self.subsessions.get_mut(&subsession_id) {
            subsession.state = SubsessionState::Opening;
            subsession.open_deadline_ms = Some(self.now_ms + OPEN_TIMEOUT_MS);
        }
        self.send_accept(subsession_id, constraints)
    }

    /// Resolves a Pending subsession with denial: sends Refuse and closes.
    pub fn deny_pending(
        &mut self,
        subsession_id: u32,
        reason: u8,
    ) -> Result<EnvelopeHeader, EnvelopeError> {
        let Some(subsession) = self.subsessions.get(&subsession_id) else {
            return Err(EnvelopeError::UnknownSubsession);
        };
        if subsession.state != SubsessionState::Pending {
            return Err(EnvelopeError::InvalidState);
        }
        self.send_refuse(subsession_id, reason)
    }

    /// Sends a Data frame on the bulk lane.
    pub fn send_data(
        &mut self,
        subsession_id: u32,
        payload: Option<Vec<u8>>,
        coalesce_key: Option<String>,
    ) -> Result<SendOutcome, EnvelopeError> {
        let Some(subsession) = self.subsessions.get(&subsession_id).cloned() else {
            return Err(EnvelopeError::UnknownSubsession);
        };
        let Some(protocol) = self.protocols.get(&subsession.extension_id).cloned() else {
            return Err(EnvelopeError::UnknownModule);
        };
        if !protocol.supports_lane(EnvelopeLane::Bulk) {
            return Err(EnvelopeError::NoBulkLane);
        }
        let wire_version = match subsession.state {
            SubsessionState::Active => subsession.selected_wire.unwrap_or(0),
            SubsessionState::Opening => {
                if self.side == subsession.opener {
                    return Err(EnvelopeError::InvalidState);
                }
                subsession
                    .selected_wire
                    .unwrap_or(subsession.open_wire_version)
            }
            SubsessionState::Pending | SubsessionState::Closed => {
                return Err(EnvelopeError::InvalidState);
            }
        };
        let header = EnvelopeHeader {
            extension_id: subsession.extension_id,
            kind: EnvelopeKind::Data,
            wire_version,
            subsession_id,
            envelope_generation: subsession.generation,
            negotiated: None,
            refuse_reason: None,
            payload,
        };
        let key = coalesce_key.or_else(|| protocol.coalesce_key.clone());
        let mut frame = ModuleFrame::new(self.side, header.clone());
        frame.coalesce_key = key;
        match self.queues.enqueue_module(frame) {
            EnqueueOutcome::Enqueued => Ok(SendOutcome::Queued { header }),
            EnqueueOutcome::Coalesced { .. } => Ok(SendOutcome::Coalesced { header }),
            EnqueueOutcome::DroppedOldest { count } => {
                Ok(SendOutcome::DroppedOldest { header, count })
            }
            EnqueueOutcome::DroppedNew(reason) => Ok(SendOutcome::Dropped(reason)),
            EnqueueOutcome::CloseRequired { reason } => {
                self.queue_close(
                    subsession.extension_id,
                    subsession_id,
                    subsession.generation,
                    wire_version,
                    reason_name(reason),
                );
                self.close_subsession(subsession_id, Some(reason));
                Ok(SendOutcome::ClosedForQueueFull { reason })
            }
            EnqueueOutcome::RefuseRequired { .. } => {
                Ok(SendOutcome::Dropped(EnqueueReject::LaneNotSupported))
            }
        }
    }

    /// Sends a Close frame on the priority slot and terminates the subsession.
    pub fn send_close(
        &mut self,
        subsession_id: u32,
        reason: Option<&str>,
    ) -> Result<EnvelopeHeader, EnvelopeError> {
        let Some(subsession) = self.subsessions.get(&subsession_id).cloned() else {
            return Err(EnvelopeError::UnknownSubsession);
        };
        if subsession.state == SubsessionState::Closed {
            return Err(EnvelopeError::InvalidState);
        }
        let wire_version = subsession
            .selected_wire
            .unwrap_or(subsession.open_wire_version);
        let (payload, close_reason) = match reason {
            None => (None, None),
            Some(name) => {
                let code = parse_close_payload(Some(name.as_bytes()));
                let code = match code {
                    ClosePayload::Absent => 14,
                    ClosePayload::Reason(code) => normalize_refuse_reason(code),
                };
                let canonical = reason_name(code).unwrap_or("temporarily_unavailable");
                (Some(canonical.as_bytes().to_vec()), Some(code))
            }
        };
        let header = EnvelopeHeader {
            extension_id: subsession.extension_id,
            kind: EnvelopeKind::Close,
            wire_version,
            subsession_id,
            envelope_generation: subsession.generation,
            negotiated: None,
            refuse_reason: None,
            payload,
        };
        self.queues.enqueue_close(self.side, header.clone());
        self.close_subsession(subsession_id, close_reason);
        Ok(header)
    }

    /// Enqueues a non-envelope safety message.
    pub fn send_safety(&mut self, lane: EnvelopeLane, kind: SafetyKind, payload: Vec<u8>) {
        self.queues.enqueue_safety(lane, kind, payload);
    }

    /// Advances time-driven transitions (hold expiry, open timeout, session expiry).
    pub fn tick(&mut self) -> Vec<TickEvent> {
        let ids: Vec<u32> = self.subsessions.keys().copied().collect();
        let mut events = Vec::new();
        for id in ids {
            let Some(subsession) = self.subsessions.get(&id).cloned() else {
                continue;
            };
            if subsession.state == SubsessionState::Opening {
                let protocol = self
                    .protocols
                    .get(&subsession.extension_id)
                    .cloned()
                    .unwrap_or_else(|| ModuleProtocol::zero_sentinel(subsession.extension_id));
                let hold_due = subsession
                    .hold_since_ms
                    .is_some_and(|since| self.now_ms >= since + HOLD_TTL_MS)
                    && !subsession.held.is_empty();
                if hold_due {
                    if protocol.drop_policy == DropPolicy::Never && subsession.opener == self.side {
                        self.queue_close(
                            subsession.extension_id,
                            id,
                            subsession.generation,
                            subsession.open_wire_version,
                            reason_name(14),
                        );
                        self.close_subsession(id, Some(14));
                        events.push(TickEvent::HoldExpiredClosed {
                            subsession_id: id,
                            reason: 14,
                        });
                        continue;
                    }
                    let dropped = self.clear_hold(id);
                    events.push(TickEvent::HoldExpired {
                        subsession_id: id,
                        dropped,
                    });
                }
                let Some(updated) = self.subsessions.get(&id).cloned() else {
                    continue;
                };
                if updated.state == SubsessionState::Opening
                    && updated
                        .open_deadline_ms
                        .is_some_and(|deadline| self.now_ms >= deadline)
                {
                    self.close_subsession(id, Some(8));
                    events.push(TickEvent::OpenTimeout {
                        subsession_id: id,
                        reason: 8,
                    });
                }
            } else if subsession.state == SubsessionState::Active
                && subsession
                    .expiry_ms
                    .is_some_and(|expiry| self.now_ms >= expiry)
            {
                let wire_version = subsession
                    .selected_wire
                    .unwrap_or(subsession.open_wire_version);
                self.queue_close(
                    subsession.extension_id,
                    id,
                    subsession.generation,
                    wire_version,
                    reason_name(14),
                );
                self.close_subsession(id, Some(14));
                events.push(TickEvent::SessionExpired { subsession_id: id });
            }
        }
        events
    }
}

fn discard(reason: DiscardReason) -> ReceiveResult {
    ReceiveResult {
        outcome: FrameOutcome::Discarded(reason),
        audits: Vec::new(),
    }
}

fn valid_subsession_id(opener: EnvelopeSide, subsession_id: u32) -> bool {
    if subsession_id == 0 {
        return false;
    }
    match opener {
        EnvelopeSide::Controller => subsession_id % 2 == 1,
        EnvelopeSide::Host => subsession_id % 2 == 0,
    }
}
