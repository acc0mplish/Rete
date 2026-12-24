//! Pending approval lifecycle state machine (PRD-1 section 6, PRD-2 section 8).
//!
//! This module is the pure, IO-free core for module approvals that require a
//! host or remote approval before a module may start. It owns:
//!
//! * Request identifier issuance validation. The deciding side assigns a
//!   128-bit random identifier per request through the
//!   [`RequestIdSource`] adapter port; the core rejects the all-zero
//!   broadcast-cancel sentinel and identifiers already used in the session.
//! * `approval_generation` (initial value 1, incremented on every state
//!   change, 0 invalid). Notices are ordered per `request_id`: stale notices
//!   are discarded and a finalized request discards every later notice.
//! * The 60-second timeout to `approval_denied`, with the timing origin taken
//!   from [`TimeoutOrigin`]: standalone sessions start at intermediate-state
//!   entry, desktop subsessions start at Pending creation. Grant expiry and
//!   the 60-second cap are combined by taking the earlier deadline.
//! * Per-peer limits: at most two concurrent Pending requests, ten approval
//!   requests per sliding hour, and a five-minute cooldown after approval
//!   denial or timeout.
//! * Confirm-after creation (P7): a [`PendingMachine`] starts before Confirm
//!   and rejects requests until [`PendingMachine::confirm`] is called.
//! * No-approver environments: policy deployment validation rejects
//!   `approval_required` actions when the environment has no registered
//!   approver for the request's [`Approver`].
//! * The deciding-side refusal channel split: envelope modules refuse through
//!   the envelope `Refuse` header, legacy variant and standalone modules use
//!   `ModuleRefusal`, and information-limited peers receive a masked envelope
//!   reason or a coarse close only.
//!
//! The wire codec for `ApprovalNotice`, `ApprovalCancel` and `ModuleRefusal`
//! belongs to M0-23. Remote approval registration, polling, admin certificates
//! and grant consumption persistence belong to M1.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fmt;

use crate::constraints::Timestamp;
use crate::decision::{ApprovalRequest, Approver, PeerKeyHash, PolicyAction};
use crate::identity::OrgId;
use crate::reason::ReasonCode;

/// Approval timeout from its origin (PRD-1 section 6, PRD-2 section 8).
pub const APPROVAL_TIMEOUT_SECS: u64 = 60;

/// Deadline for confirming an approved request (Accept or module start).
pub const APPROVAL_CONFIRM_WINDOW_SECS: u64 = 1;

/// Cooldown after an approval denial or timeout.
pub const DENY_COOLDOWN_SECS: u64 = 5 * 60;

/// Sliding window for per-peer approval request rate limiting.
pub const APPROVAL_REQUEST_WINDOW_SECS: u64 = 60 * 60;

/// Maximum approval requests per peer inside [`APPROVAL_REQUEST_WINDOW_SECS`].
pub const MAX_APPROVAL_REQUESTS_PER_HOUR: usize = 10;

/// Maximum simultaneous Pending requests for one peer.
pub const MAX_PENDING_PER_PEER: usize = 2;

/// Initial `approval_generation` value; state changes increment it by one.
pub const INITIAL_APPROVAL_GENERATION: u16 = 1;

/// Attempts allowed while drawing a fresh request identifier from a source.
pub const REQUEST_ID_DRAW_ATTEMPTS: usize = 4;

/// 128-bit request identifier assigned by the deciding side.
///
/// The all-zero value is the `ApprovalCancel` broadcast sentinel that cancels
/// every Pending request for an `extension_id`; it is never a valid new
/// request identifier.
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct RequestId([u8; 16]);

impl RequestId {
    /// Creates a request identifier from its raw 16 bytes.
    pub const fn from_bytes(bytes: [u8; 16]) -> Self {
        Self(bytes)
    }

    /// Returns the all-zero broadcast-cancel sentinel.
    pub const fn cancel_all() -> Self {
        Self([0; 16])
    }

    /// Returns the raw bytes.
    pub const fn as_bytes(&self) -> &[u8; 16] {
        &self.0
    }

    /// Consumes the identifier and returns its raw bytes.
    pub const fn into_bytes(self) -> [u8; 16] {
        self.0
    }

    /// Returns `true` for the all-zero broadcast-cancel sentinel.
    pub fn is_zero(&self) -> bool {
        self.0 == [0; 16]
    }
}

impl fmt::Debug for RequestId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "RequestId(0x")?;
        for byte in self.0 {
            write!(f, "{byte:02x}")?;
        }
        write!(f, ")")
    }
}

/// Adapter port supplying 128-bit random request identifiers.
///
/// Randomness and any OS entropy access stay outside the pure core. The
/// deciding side (the host for remote approval) implements this port and the
/// state machine validates freshness and session uniqueness.
pub trait RequestIdSource {
    /// Returns the next candidate 128-bit random identifier.
    fn next_request_id(&mut self) -> RequestId;
}

/// Result of advancing an `approval_generation` value.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum GenerationStep {
    /// Valid next generation value.
    Next(u16),
    /// The input was 0, which is invalid for `approval_generation`.
    InvalidZero,
    /// The current value is 65535: retire the request identifier in this
    /// session and reissue with a new request identifier and initial value 1.
    ReissueRequestId,
}

/// Advances `approval_generation` with the frozen rules.
///
/// Initial value is 1, every state change adds one, 0 is invalid, and after
/// 65535 the request identifier is retired instead of wrapping.
pub const fn next_approval_generation(current: u16) -> GenerationStep {
    if current == 0 {
        GenerationStep::InvalidZero
    } else if current == u16::MAX {
        GenerationStep::ReissueRequestId
    } else {
        GenerationStep::Next(current + 1)
    }
}

/// Returns `true` when `value` is a valid `approval_generation` value.
pub const fn is_valid_approval_generation(value: u16) -> bool {
    value != 0
}

/// `ApprovalNotice` state byte (PRD-2 section 8).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
#[repr(u8)]
pub enum NoticeState {
    /// State 0: request is waiting for approval.
    Waiting = 0,
    /// State 1: approval was granted.
    Approved = 1,
    /// State 2: approval was denied (including cancellation races).
    Denied = 2,
    /// State 3: Pending approval or its grant expired.
    Expired = 3,
}

impl NoticeState {
    /// Returns the wire state byte.
    pub const fn as_u8(self) -> u8 {
        self as u8
    }

    /// Decodes a wire state byte; values outside 0..=3 are invalid.
    pub const fn from_u8(value: u8) -> Option<Self> {
        match value {
            0 => Some(Self::Waiting),
            1 => Some(Self::Approved),
            2 => Some(Self::Denied),
            3 => Some(Self::Expired),
            _ => None,
        }
    }

    /// Returns `true` for the terminal states 1, 2 and 3.
    pub const fn is_terminal(self) -> bool {
        !matches!(self, Self::Waiting)
    }
}

/// Approval notice payload fields (PRD-1 section 6, PRD-2 section 8).
///
/// The wire codec is owned by M0-23; this type carries the lifecycle fields
/// without an encoding dependency.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ApprovalNotice {
    /// Request identifier assigned by the deciding side.
    pub request_id: RequestId,
    /// Module `extension_id`.
    pub extension_id: u16,
    /// Subsession identifier; 0 for standalone and legacy variant requests.
    pub subsession_id: u32,
    /// `approval_generation`; 0 is invalid.
    pub approval_generation: u16,
    /// Non-zero terminal identifier for terminal opens; 0 otherwise.
    pub terminal_id: u32,
    /// Lifecycle state carried by the notice.
    pub state: NoticeState,
}

impl ApprovalNotice {
    /// Returns `true` when `approval_generation` is non-zero.
    pub const fn has_valid_generation(&self) -> bool {
        is_valid_approval_generation(self.approval_generation)
    }
}

/// Module kind that selects the detailed refusal channel.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum RefusalModuleKind {
    /// New envelope module: refusal is the envelope header `refuse_reason`.
    Envelope,
    /// Existing variant module: refusal is `ModuleRefusal`.
    LegacyVariant,
    /// Standalone session module (terminal and standalone requests).
    Standalone,
}

/// Deciding-side refusal channel and reason to emit.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RefusalRoute {
    /// Envelope `Refuse` header carries `refuse_reason`.
    EnvelopeRefuse {
        /// Reason code placed in the envelope header.
        reason: ReasonCode,
    },
    /// Control-lane `ModuleRefusal` message carries the reason.
    ModuleRefusal {
        /// Reason code carried by the refusal message.
        reason: ReasonCode,
    },
    /// Information-limited peer: coarse termination only, no detailed refusal.
    CoarseOnly,
}

impl RefusalRoute {
    /// Returns the detailed reason carried by this route, if any.
    pub const fn reason(self) -> Option<ReasonCode> {
        match self {
            RefusalRoute::EnvelopeRefuse { reason } | RefusalRoute::ModuleRefusal { reason } => {
                Some(reason)
            }
            RefusalRoute::CoarseOnly => None,
        }
    }
}

/// Selects the detailed refusal channel for a module (PRD-1 section 6,
/// PRD-2 section 8).
///
/// Paired peers (after Confirm) receive the actual reason. Information-limited
/// peers mask an envelope reason to `temporarily_unavailable` and receive no
/// `ModuleRefusal`.
pub const fn refusal_route(
    module_kind: RefusalModuleKind,
    reason: ReasonCode,
    peer_informed: bool,
) -> RefusalRoute {
    match (module_kind, peer_informed) {
        (RefusalModuleKind::Envelope, true) => RefusalRoute::EnvelopeRefuse { reason },
        (RefusalModuleKind::Envelope, false) => RefusalRoute::EnvelopeRefuse {
            reason: ReasonCode::TemporarilyUnavailable,
        },
        (RefusalModuleKind::LegacyVariant | RefusalModuleKind::Standalone, true) => {
            RefusalRoute::ModuleRefusal { reason }
        }
        (RefusalModuleKind::LegacyVariant | RefusalModuleKind::Standalone, false) => {
            RefusalRoute::CoarseOnly
        }
    }
}

/// Registered approver availability in the host environment.
///
/// Environments without an interactive user, device owner or preregistered
/// remote organization administrator (agent/headless, SYSTEM service,
/// unattended host) reject `approval_required` policy deployment unless a
/// registered remote approver exists.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
pub struct ApproverEnvironment {
    /// An interactive host user can approve on the host.
    pub interactive_host_user: bool,
    /// A device owner is present and can approve on the device.
    pub device_owner_present: bool,
    /// Preregistered remote organization administrator organization.
    pub registered_org_admin: Option<OrgId>,
}

impl ApproverEnvironment {
    /// Returns an environment with no available approver.
    pub const fn unattended() -> Self {
        Self {
            interactive_host_user: false,
            device_owner_present: false,
            registered_org_admin: None,
        }
    }

    /// Returns an interactive desktop environment with a host user and device
    /// owner and no remote organization administrator.
    pub const fn interactive_desktop() -> Self {
        Self {
            interactive_host_user: true,
            device_owner_present: true,
            registered_org_admin: None,
        }
    }

    /// Returns this environment with a preregistered remote organization
    /// administrator for `org_id`.
    pub fn with_registered_org_admin(mut self, org_id: OrgId) -> Self {
        self.registered_org_admin = Some(org_id);
        self
    }

    /// Returns `true` when `approver` is available in this environment.
    pub fn allows_approver(&self, approver: Approver) -> bool {
        match approver {
            Approver::HostUser => self.interactive_host_user,
            Approver::DeviceOwner => self.device_owner_present,
            Approver::OrgAdmin { org_id } => self.registered_org_admin == Some(org_id),
        }
    }
}

/// Policy deployment validation error for approver availability.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum PolicyDeploymentError {
    /// `approval_required` names an approver that is unavailable in this
    /// environment and no registered remote organization administrator exists.
    ApprovalRequiresRegisteredApprover {
        /// Approver requested by the policy action.
        approver: Approver,
    },
}

impl fmt::Display for PolicyDeploymentError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            PolicyDeploymentError::ApprovalRequiresRegisteredApprover { approver } => write!(
                f,
                "approval_required policy names unavailable approver {approver:?}"
            ),
        }
    }
}

impl std::error::Error for PolicyDeploymentError {}

/// Validates a policy action at deployment time for the host environment.
///
/// Only `approval_required` depends on approver availability. In an
/// environment with no approver the deployment must fail unless the action's
/// approver is a preregistered remote organization administrator.
pub fn validate_policy_action_for_environment(
    environment: &ApproverEnvironment,
    action: PolicyAction,
) -> Result<(), PolicyDeploymentError> {
    match action {
        PolicyAction::ApprovalRequired { approver, .. }
            if !environment.allows_approver(approver) =>
        {
            Err(PolicyDeploymentError::ApprovalRequiresRegisteredApprover { approver })
        }
        _ => Ok(()),
    }
}

/// Validates every policy action in a deployment for the host environment.
pub fn validate_policy_for_environment(
    environment: &ApproverEnvironment,
    actions: &[PolicyAction],
) -> Result<(), PolicyDeploymentError> {
    for action in actions {
        validate_policy_action_for_environment(environment, *action)?;
    }
    Ok(())
}

/// Handshake phase controlling whether approval requests may be created (P7).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum HandshakePhase {
    /// Confirm has not completed; approval request creation is forbidden.
    BeforeConfirm,
    /// Confirm completed; detailed judgment and approval requests are allowed.
    Confirmed,
}

/// Origin of the 60-second Pending approval timeout.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TimeoutOrigin {
    /// Standalone sessions (terminal and `ModuleStandalone`) count from entry
    /// into the intermediate state after Confirm.
    IntermediateStateEntered {
        /// Instant the intermediate state was entered.
        at: Timestamp,
    },
    /// Desktop subsessions (envelope and legacy variant) count from Pending
    /// creation.
    PendingCreated,
}

impl TimeoutOrigin {
    /// Returns the timeout origin instant for a request created at `now`.
    pub const fn origin_at(self, now: Timestamp) -> Timestamp {
        match self {
            TimeoutOrigin::IntermediateStateEntered { at } => at,
            TimeoutOrigin::PendingCreated => now,
        }
    }
}

/// Input for creating one Pending approval request.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PendingRequestSpec {
    /// Approval binding (module, peer, parameter hash, approver, expiry).
    pub approval: ApprovalRequest,
    /// Module `extension_id` for the notice.
    pub extension_id: u16,
    /// Subsession identifier; 0 for standalone and legacy variant requests.
    pub subsession_id: u32,
    /// Terminal identifier for terminal opens; 0 for non-terminal requests.
    pub terminal_id: u32,
    /// Module kind selecting the refusal channel on denial or timeout.
    pub module_kind: RefusalModuleKind,
    /// Origin of the 60-second timeout.
    pub origin: TimeoutOrigin,
}

impl PendingRequestSpec {
    /// Creates a Pending request specification.
    pub fn new(
        approval: ApprovalRequest,
        extension_id: u16,
        subsession_id: u32,
        terminal_id: u32,
        module_kind: RefusalModuleKind,
        origin: TimeoutOrigin,
    ) -> Self {
        Self {
            approval,
            extension_id,
            subsession_id,
            terminal_id,
            module_kind,
            origin,
        }
    }
}

/// Lifecycle result carrying the notice to emit.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PendingTransition {
    /// Notice to send to the requester.
    pub notice: ApprovalNotice,
    /// Parallel refusal channel for denial or timeout; `None` for waiting,
    /// approval and requester-initiated cancellation/supersession.
    pub refusal: Option<RefusalRoute>,
    /// `approval_denied` reason for denial, timeout and cancellation outcomes.
    pub reason: Option<ReasonCode>,
    /// Approval binding the transition belongs to.
    pub approval: ApprovalRequest,
}

/// Why a late or unknown action was discarded.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum IgnoreReason {
    /// No request with this identifier was ever issued in the session.
    UnknownRequest,
    /// The request already reached a terminal state.
    AlreadyFinalized,
}

/// Result of a deciding-side action on one request.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum PendingOutcome {
    /// The action took effect and produced a state-change notice.
    Applied(PendingTransition),
    /// The request timed out before the action applied; the timeout notice is
    /// returned and the late action is discarded.
    TimedOut(PendingTransition),
    /// The action was discarded because the request was unknown or finalized.
    Ignored(IgnoreReason),
}

/// Result of re-requesting a Pending approval with a new request identifier.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ReRequestOutcome {
    /// The old request was superseded (state 2 notice) and the new request was
    /// created with initial generation 1.
    Replaced {
        /// Cancellation/supersession notice for the old request.
        superseded: PendingTransition,
        /// Waiting notice for the new request.
        created: PendingTransition,
    },
    /// The old request timed out before the re-request; no new request was
    /// created and the timeout notice is returned.
    TimedOut(PendingTransition),
    /// The old request was unknown or already finalized.
    Ignored(IgnoreReason),
}

/// Event emitted by [`PendingMachine::advance`] for elapsed time.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum PendingEvent {
    /// A Pending request reached its deadline and finalized as expired.
    TimedOut(PendingTransition),
    /// An approved request was not confirmed within the one-second window.
    ApprovalLapsed(ApprovalLapse),
}

/// Approved request whose confirmation window expired before consumption.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ApprovalLapse {
    /// Request identifier whose grant lapsed.
    pub request_id: RequestId,
    /// Approval binding that lapsed.
    pub approval: ApprovalRequest,
    /// Module `extension_id`.
    pub extension_id: u16,
    /// Subsession identifier.
    pub subsession_id: u32,
    /// Terminal identifier; 0 for non-terminal requests.
    pub terminal_id: u32,
    /// Module kind of the lapsed request.
    pub module_kind: RefusalModuleKind,
}

/// Result of consuming an approved grant within the confirmation window.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum GrantOutcome {
    /// The grant was consumed once and the module may start.
    Consumed {
        /// Request identifier of the consumed grant.
        request_id: RequestId,
        /// Approval binding that was consumed.
        approval: ApprovalRequest,
    },
    /// The confirmation window elapsed or the grant had already lapsed; a new
    /// approval is required.
    Lapsed {
        /// Request identifier whose grant lapsed.
        request_id: RequestId,
    },
    /// The grant was already consumed earlier; grants are single-use.
    AlreadyConsumed {
        /// Request identifier already consumed.
        request_id: RequestId,
    },
    /// No approved grant exists for this request identifier.
    NotAvailable {
        /// Request identifier that has no available grant.
        request_id: RequestId,
    },
}

/// Error returned when a Pending request cannot be created or re-requested.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum PendingError {
    /// The handshake has not completed Confirm; approval request creation is
    /// forbidden before Confirm (P7).
    NotConfirmed,
    /// The all-zero broadcast-cancel sentinel cannot be a request identifier.
    ZeroRequestId,
    /// The request identifier was already issued in this session.
    RequestIdReused {
        /// Reused identifier.
        request_id: RequestId,
    },
    /// The identifier source did not yield a fresh usable identifier within
    /// [`REQUEST_ID_DRAW_ATTEMPTS`] draws.
    RequestIdUnavailable,
    /// The requested approver is unavailable in the host environment.
    ApproverUnavailable {
        /// Approver that is not available.
        approver: Approver,
    },
    /// A terminal request must have `subsession_id == 0` and a non-zero
    /// `terminal_id` (PRD-1 section 6).
    InvalidTerminalTarget,
    /// A non-terminal request must use `terminal_id == 0` (PRD-1 section 6).
    InvalidNonTerminalTarget,
    /// The approval grant is already expired at `now`.
    GrantExpired {
        /// Absolute grant expiry instant.
        expires_at: Timestamp,
    },
    /// The standalone intermediate-state entry instant is in the future.
    OriginInFuture {
        /// Entry instant supplied as the timeout origin.
        entered_at: Timestamp,
        /// Evaluation instant.
        now: Timestamp,
    },
    /// The timeout deadline had already elapsed when Pending creation was
    /// attempted; a late Pending does not extend a standalone origin.
    TimeoutAlreadyElapsed {
        /// Absolute timeout deadline.
        deadline: Timestamp,
        /// Evaluation instant.
        now: Timestamp,
    },
    /// The peer is inside the post-denial cooldown.
    CooldownActive {
        /// Peer inside cooldown.
        peer: PeerKeyHash,
        /// Instant the cooldown ends.
        until: Timestamp,
    },
    /// The peer already has the maximum number of concurrent Pending requests.
    TooManyPending {
        /// Peer at the concurrent limit.
        peer: PeerKeyHash,
        /// Concurrent Pending limit.
        limit: usize,
    },
    /// The peer exceeded the sliding hourly approval request limit.
    RateLimited {
        /// Peer over the hourly limit.
        peer: PeerKeyHash,
        /// Earliest instant the oldest request leaves the window.
        retry_at: Timestamp,
    },
}

impl fmt::Display for PendingError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            PendingError::NotConfirmed => f.write_str("approval request before Confirm"),
            PendingError::ZeroRequestId => f.write_str("request_id must not be all zero"),
            PendingError::RequestIdReused { request_id } => {
                write!(f, "request_id {request_id:?} was already issued")
            }
            PendingError::RequestIdUnavailable => {
                f.write_str("request_id source did not yield a fresh identifier")
            }
            PendingError::ApproverUnavailable { approver } => {
                write!(
                    f,
                    "approver {approver:?} is unavailable in this environment"
                )
            }
            PendingError::InvalidTerminalTarget => {
                f.write_str("terminal request requires subsession_id 0 and non-zero terminal_id")
            }
            PendingError::InvalidNonTerminalTarget => {
                f.write_str("non-terminal request requires terminal_id 0")
            }
            PendingError::GrantExpired { expires_at } => {
                write!(f, "approval grant expired at {expires_at}")
            }
            PendingError::OriginInFuture { entered_at, now } => {
                write!(f, "timeout origin {entered_at} is after now {now}")
            }
            PendingError::TimeoutAlreadyElapsed { deadline, now } => {
                write!(f, "approval timeout {deadline} already elapsed at {now}")
            }
            PendingError::CooldownActive { until, .. } => {
                write!(f, "peer cooldown active until {until}")
            }
            PendingError::TooManyPending { limit, .. } => {
                write!(f, "peer already has {limit} concurrent pending requests")
            }
            PendingError::RateLimited { retry_at, .. } => {
                write!(
                    f,
                    "hourly approval request limit reached; retry at {retry_at}"
                )
            }
        }
    }
}

impl std::error::Error for PendingError {}

/// Error returned when a notice carries an invalid generation.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum NoticeError {
    /// `approval_generation` was 0, which is invalid.
    InvalidGenerationZero,
}

impl fmt::Display for NoticeError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            NoticeError::InvalidGenerationZero => f.write_str("approval_generation 0 is invalid"),
        }
    }
}

impl std::error::Error for NoticeError {}

/// Why a notice was discarded by [`NoticeTracker`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum NoticeDiscard {
    /// Generation was less than or equal to the last generation seen for this
    /// `request_id`.
    StaleGeneration,
    /// The request already reached a terminal state; all later notices are
    /// discarded regardless of generation.
    AlreadyFinalized,
    /// The request identifier was retired (for example by broadcast cancel).
    Retired,
}

/// Effect of observing a notice on the requesting side.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum NoticeEffect {
    /// A waiting notice was accepted.
    Waiting {
        /// Request identifier of the notice.
        request_id: RequestId,
        /// Accepted generation.
        approval_generation: u16,
    },
    /// A terminal notice was accepted and finalized the request.
    Finalized {
        /// Request identifier of the notice.
        request_id: RequestId,
        /// Terminal state accepted.
        state: NoticeState,
        /// Accepted generation.
        approval_generation: u16,
    },
    /// The notice was discarded without changing state.
    Discarded(NoticeDiscard),
}

/// Requesting-side notice tracker for generation ordering and finalization.
///
/// Stale comparison is per `request_id`: a new request starts at generation 1
/// independently of other requests. Once a terminal state (approved, denied or
/// expired) is accepted, every later notice for that `request_id` is discarded
/// regardless of generation.
#[derive(Clone, Debug, Default)]
pub struct NoticeTracker {
    last_generation: BTreeMap<RequestId, u16>,
    finalized: BTreeMap<RequestId, NoticeState>,
    retired: HashSet<RequestId>,
}

impl NoticeTracker {
    /// Creates an empty tracker.
    pub fn new() -> Self {
        Self::default()
    }

    /// Retires a request identifier so late waiting notices are discarded.
    ///
    /// The deciding side records request identifiers canceled by a broadcast
    /// `ApprovalCancel` in this list.
    pub fn retire(&mut self, request_id: RequestId) {
        self.retired.insert(request_id);
    }

    /// Observes one notice and returns its effect.
    ///
    /// Generation 0 is rejected with [`NoticeError::InvalidGenerationZero`].
    /// Notices for an already finalized request are discarded before the stale
    /// comparison, matching the rule that no notice is accepted after a final
    /// state regardless of generation.
    pub fn observe(&mut self, notice: &ApprovalNotice) -> Result<NoticeEffect, NoticeError> {
        if !is_valid_approval_generation(notice.approval_generation) {
            return Err(NoticeError::InvalidGenerationZero);
        }
        let request_id = notice.request_id;
        if self.finalized.contains_key(&request_id) {
            return Ok(NoticeEffect::Discarded(NoticeDiscard::AlreadyFinalized));
        }
        if self.retired.contains(&request_id) {
            return Ok(NoticeEffect::Discarded(NoticeDiscard::Retired));
        }
        if let Some(last) = self.last_generation.get(&request_id) {
            if notice.approval_generation <= *last {
                return Ok(NoticeEffect::Discarded(NoticeDiscard::StaleGeneration));
            }
        }
        self.last_generation
            .insert(request_id, notice.approval_generation);
        if notice.state.is_terminal() {
            self.finalized.insert(request_id, notice.state);
            Ok(NoticeEffect::Finalized {
                request_id,
                state: notice.state,
                approval_generation: notice.approval_generation,
            })
        } else {
            Ok(NoticeEffect::Waiting {
                request_id,
                approval_generation: notice.approval_generation,
            })
        }
    }

    /// Returns the last accepted generation for a request, if any.
    pub fn last_generation(&self, request_id: RequestId) -> Option<u16> {
        self.last_generation.get(&request_id).copied()
    }

    /// Returns the terminal state accepted for a request, if any.
    pub fn finalized_state(&self, request_id: RequestId) -> Option<NoticeState> {
        self.finalized.get(&request_id).copied()
    }

    /// Returns `true` when the request identifier was retired.
    pub fn is_retired(&self, request_id: RequestId) -> bool {
        self.retired.contains(&request_id)
    }
}

#[derive(Clone, Debug)]
struct PendingEntry {
    request_id: RequestId,
    approval: ApprovalRequest,
    extension_id: u16,
    subsession_id: u32,
    terminal_id: u32,
    module_kind: RefusalModuleKind,
    generation: u16,
    deadline: Timestamp,
}

impl PendingEntry {
    fn notice(&self, state: NoticeState, generation: u16) -> ApprovalNotice {
        ApprovalNotice {
            request_id: self.request_id,
            extension_id: self.extension_id,
            subsession_id: self.subsession_id,
            approval_generation: generation,
            terminal_id: self.terminal_id,
            state,
        }
    }
}

#[derive(Clone, Debug)]
struct ApprovedGrant {
    entry: PendingEntry,
    confirm_deadline: Timestamp,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum FinalStatus {
    Approved,
    Consumed,
    Lapsed,
    Denied,
    TimedOut,
    Canceled,
    Superseded,
}

#[derive(Clone, Debug, Default)]
struct PeerHistory {
    request_times: Vec<Timestamp>,
    cooldown_until: Option<Timestamp>,
}

struct ValidatedPending {
    approval: ApprovalRequest,
    extension_id: u16,
    subsession_id: u32,
    terminal_id: u32,
    module_kind: RefusalModuleKind,
    deadline: Timestamp,
}

/// Session-scoped deciding-side Pending approval state machine.
///
/// One machine tracks all Pending approval requests the deciding side (host)
/// manages in a session: request identifiers, generations, deadlines,
/// approved grants awaiting confirmation, per-peer limits and cooldowns.
#[derive(Clone, Debug)]
pub struct PendingMachine {
    phase: HandshakePhase,
    environment: ApproverEnvironment,
    pendings: BTreeMap<RequestId, PendingEntry>,
    grants: BTreeMap<RequestId, ApprovedGrant>,
    used_request_ids: HashSet<RequestId>,
    final_status: HashMap<RequestId, FinalStatus>,
    peer_history: HashMap<PeerKeyHash, PeerHistory>,
}

impl PendingMachine {
    /// Creates a session machine before Confirm.
    ///
    /// Requests are rejected until [`PendingMachine::confirm`] is called.
    pub fn new(environment: ApproverEnvironment) -> Self {
        Self {
            phase: HandshakePhase::BeforeConfirm,
            environment,
            pendings: BTreeMap::new(),
            grants: BTreeMap::new(),
            used_request_ids: HashSet::new(),
            final_status: HashMap::new(),
            peer_history: HashMap::new(),
        }
    }

    /// Marks Confirm as completed, enabling approval request creation (P7).
    pub fn confirm(&mut self) {
        self.phase = HandshakePhase::Confirmed;
    }

    /// Returns the current handshake phase.
    pub fn phase(&self) -> HandshakePhase {
        self.phase
    }

    /// Returns the approver environment used by this machine.
    pub fn environment(&self) -> &ApproverEnvironment {
        &self.environment
    }

    /// Issues a fresh session-unique request identifier from `source` and
    /// creates a Pending request.
    ///
    /// Draws up to [`REQUEST_ID_DRAW_ATTEMPTS`] candidates, skipping the
    /// all-zero sentinel and identifiers already used in this session.
    pub fn request_from_source(
        &mut self,
        source: &mut impl RequestIdSource,
        spec: PendingRequestSpec,
        now: Timestamp,
    ) -> Result<PendingTransition, PendingError> {
        if self.phase != HandshakePhase::Confirmed {
            return Err(PendingError::NotConfirmed);
        }
        let request_id = self.draw_fresh_request_id(source)?;
        self.request(request_id, spec, now)
    }

    /// Creates a Pending request with a caller-supplied random identifier.
    ///
    /// The identifier must be non-zero and unused in this session. The
    /// returned transition carries the initial `ApprovalNotice` with state 0
    /// and `approval_generation` 1.
    pub fn request(
        &mut self,
        request_id: RequestId,
        spec: PendingRequestSpec,
        now: Timestamp,
    ) -> Result<PendingTransition, PendingError> {
        let validated = self.validate_new_request(request_id, &spec, now, None)?;
        Ok(self.commit_request(request_id, validated, now))
    }

    /// Approves a Pending request, emitting state 1 at the next generation.
    ///
    /// If the deadline already elapsed, the timeout wins and the returned
    /// outcome is [`PendingOutcome::TimedOut`]. An approved request can be
    /// consumed once within [`APPROVAL_CONFIRM_WINDOW_SECS`].
    pub fn approve(&mut self, request_id: RequestId, now: Timestamp) -> PendingOutcome {
        let Some(entry) = self.pendings.get(&request_id).cloned() else {
            return PendingOutcome::Ignored(self.ignore_reason(request_id));
        };
        if now >= entry.deadline {
            return PendingOutcome::TimedOut(self.timeout_entry(entry));
        }
        let generation = advance_generation(entry.generation);
        self.pendings.remove(&request_id);
        let transition = PendingTransition {
            notice: entry.notice(NoticeState::Approved, generation),
            refusal: None,
            reason: None,
            approval: entry.approval.clone(),
        };
        self.final_status.insert(request_id, FinalStatus::Approved);
        let confirm_deadline = now
            .saturating_add(APPROVAL_CONFIRM_WINDOW_SECS)
            .min(entry.approval.expires_at);
        self.grants.insert(
            request_id,
            ApprovedGrant {
                entry,
                confirm_deadline,
            },
        );
        PendingOutcome::Applied(transition)
    }

    /// Denies a Pending request, emitting state 2 and the parallel refusal
    /// channel with `approval_denied` and starting the peer cooldown.
    pub fn deny(&mut self, request_id: RequestId, now: Timestamp) -> PendingOutcome {
        let Some(entry) = self.pendings.get(&request_id).cloned() else {
            return PendingOutcome::Ignored(self.ignore_reason(request_id));
        };
        if now >= entry.deadline {
            return PendingOutcome::TimedOut(self.timeout_entry(entry));
        }
        let generation = advance_generation(entry.generation);
        self.pendings.remove(&request_id);
        let transition = denial_transition(
            &entry,
            NoticeState::Denied,
            generation,
            Some(ReasonCode::ApprovalDenied),
            true,
        );
        self.final_status.insert(request_id, FinalStatus::Denied);
        self.start_cooldown(entry.approval.peer, now);
        PendingOutcome::Applied(transition)
    }

    /// Cancels a Pending request (state 2 notice without a parallel refusal).
    ///
    /// Cancellation is requester withdrawal: it emits the `approval_denied`
    /// reason in the notice, does not start cooldown, and loses to a timeout at
    /// or after the deadline. After approval the cancel is ignored.
    pub fn cancel(&mut self, request_id: RequestId, now: Timestamp) -> PendingOutcome {
        let Some(entry) = self.pendings.get(&request_id).cloned() else {
            return PendingOutcome::Ignored(self.ignore_reason(request_id));
        };
        if now >= entry.deadline {
            return PendingOutcome::TimedOut(self.timeout_entry(entry));
        }
        let generation = advance_generation(entry.generation);
        self.pendings.remove(&request_id);
        let transition = denial_transition(
            &entry,
            NoticeState::Denied,
            generation,
            Some(ReasonCode::ApprovalDenied),
            false,
        );
        self.final_status.insert(request_id, FinalStatus::Canceled);
        PendingOutcome::Applied(transition)
    }

    /// Handles `ApprovalCancel` whose `request_id` is the all-zero sentinel:
    /// cancels every Pending request for `extension_id` at `now`.
    ///
    /// Returns one transition per matching request. Requests already at their
    /// deadline finalize as expired instead of canceled.
    pub fn cancel_all(&mut self, extension_id: u16, now: Timestamp) -> Vec<PendingTransition> {
        let ids: Vec<RequestId> = self
            .pendings
            .iter()
            .filter(|(_, entry)| entry.extension_id == extension_id)
            .map(|(request_id, _)| *request_id)
            .collect();
        let mut transitions = Vec::new();
        for request_id in ids {
            let Some(entry) = self.pendings.get(&request_id).cloned() else {
                continue;
            };
            if now >= entry.deadline {
                transitions.push(self.timeout_entry(entry));
                continue;
            }
            let generation = advance_generation(entry.generation);
            self.pendings.remove(&request_id);
            let transition = denial_transition(
                &entry,
                NoticeState::Denied,
                generation,
                Some(ReasonCode::ApprovalDenied),
                false,
            );
            self.final_status.insert(request_id, FinalStatus::Canceled);
            transitions.push(transition);
        }
        transitions
    }

    /// Re-requests approval with a new request identifier, superseding the
    /// previous Pending request.
    ///
    /// The old request emits a state 2 notice without a parallel refusal and
    /// does not start cooldown. The new request starts at generation 1. The
    /// superseded request is excluded from the concurrent Pending count but
    /// still counts toward the hourly request limit.
    pub fn rerequest(
        &mut self,
        old_request_id: RequestId,
        new_request_id: RequestId,
        spec: PendingRequestSpec,
        now: Timestamp,
    ) -> Result<ReRequestOutcome, PendingError> {
        if self.phase != HandshakePhase::Confirmed {
            return Err(PendingError::NotConfirmed);
        }
        let Some(entry) = self.pendings.get(&old_request_id).cloned() else {
            return Ok(ReRequestOutcome::Ignored(
                self.ignore_reason(old_request_id),
            ));
        };
        if now >= entry.deadline {
            return Ok(ReRequestOutcome::TimedOut(self.timeout_entry(entry)));
        }
        let validated =
            self.validate_new_request(new_request_id, &spec, now, Some(old_request_id))?;
        let generation = advance_generation(entry.generation);
        self.pendings.remove(&old_request_id);
        let superseded = denial_transition(
            &entry,
            NoticeState::Denied,
            generation,
            Some(ReasonCode::ApprovalDenied),
            false,
        );
        self.final_status
            .insert(old_request_id, FinalStatus::Superseded);
        let created = self.commit_request(new_request_id, validated, now);
        Ok(ReRequestOutcome::Replaced {
            superseded,
            created,
        })
    }

    /// Consumes an approved grant once within its confirmation window.
    ///
    /// A grant not consumed within [`APPROVAL_CONFIRM_WINDOW_SECS`] (or before
    /// the grant expiry, whichever is earlier) lapses and requires a new
    /// approval. Later consumption reports [`GrantOutcome::AlreadyConsumed`]
    /// for consumed grants and [`GrantOutcome::Lapsed`] for lapsed grants.
    pub fn consume_grant(&mut self, request_id: RequestId, now: Timestamp) -> GrantOutcome {
        if let Some(grant) = self.grants.get(&request_id).cloned() {
            if now >= grant.confirm_deadline {
                self.grants.remove(&request_id);
                self.final_status.insert(request_id, FinalStatus::Lapsed);
                return GrantOutcome::Lapsed { request_id };
            }
            self.grants.remove(&request_id);
            self.final_status.insert(request_id, FinalStatus::Consumed);
            return GrantOutcome::Consumed {
                request_id,
                approval: grant.entry.approval,
            };
        }
        match self.final_status.get(&request_id) {
            Some(FinalStatus::Consumed) => GrantOutcome::AlreadyConsumed { request_id },
            Some(FinalStatus::Lapsed) => GrantOutcome::Lapsed { request_id },
            _ => GrantOutcome::NotAvailable { request_id },
        }
    }

    /// Advances time to `now`, finalizing expired Pending requests and lapsed
    /// approved grants.
    ///
    /// Events are ordered deterministically: timeouts in request identifier
    /// order, then lapsed grants in request identifier order.
    pub fn advance(&mut self, now: Timestamp) -> Vec<PendingEvent> {
        let due: Vec<PendingEntry> = self
            .pendings
            .values()
            .filter(|entry| now >= entry.deadline)
            .cloned()
            .collect();
        let mut events = Vec::new();
        for entry in due {
            let transition = self.timeout_entry(entry);
            events.push(PendingEvent::TimedOut(transition));
        }
        let lapsed_ids: Vec<RequestId> = self
            .grants
            .iter()
            .filter(|(_, grant)| now >= grant.confirm_deadline)
            .map(|(request_id, _)| *request_id)
            .collect();
        for request_id in lapsed_ids {
            if let Some(grant) = self.grants.remove(&request_id) {
                self.final_status.insert(request_id, FinalStatus::Lapsed);
                let entry = grant.entry;
                events.push(PendingEvent::ApprovalLapsed(ApprovalLapse {
                    request_id,
                    approval: entry.approval,
                    extension_id: entry.extension_id,
                    subsession_id: entry.subsession_id,
                    terminal_id: entry.terminal_id,
                    module_kind: entry.module_kind,
                }));
            }
        }
        events
    }

    /// Returns the absolute timeout deadline for an active Pending request.
    pub fn pending_deadline(&self, request_id: RequestId) -> Option<Timestamp> {
        self.pendings.get(&request_id).map(|entry| entry.deadline)
    }

    /// Returns the last emitted `approval_generation` for an active request.
    pub fn pending_generation(&self, request_id: RequestId) -> Option<u16> {
        self.pendings.get(&request_id).map(|entry| entry.generation)
    }

    /// Returns the confirmation deadline for an approved grant awaiting
    /// consumption.
    pub fn grant_confirm_deadline(&self, request_id: RequestId) -> Option<Timestamp> {
        self.grants
            .get(&request_id)
            .map(|grant| grant.confirm_deadline)
    }

    /// Returns the number of active Pending requests in the session.
    pub fn pending_count(&self) -> usize {
        self.pendings.len()
    }

    /// Returns the number of active Pending requests for one peer.
    pub fn pending_count_for_peer(&self, peer: PeerKeyHash) -> usize {
        self.pendings
            .values()
            .filter(|entry| entry.approval.peer == peer)
            .count()
    }

    /// Returns the active cooldown end for one peer, if any.
    pub fn cooldown_until(&self, peer: PeerKeyHash) -> Option<Timestamp> {
        self.peer_history
            .get(&peer)
            .and_then(|history| history.cooldown_until)
    }

    /// Returns `true` when the request identifier reached any final state.
    pub fn is_finalized(&self, request_id: RequestId) -> bool {
        self.final_status.contains_key(&request_id)
    }

    fn draw_fresh_request_id(
        &self,
        source: &mut impl RequestIdSource,
    ) -> Result<RequestId, PendingError> {
        for _ in 0..REQUEST_ID_DRAW_ATTEMPTS {
            let candidate = source.next_request_id();
            if !candidate.is_zero() && !self.used_request_ids.contains(&candidate) {
                return Ok(candidate);
            }
        }
        Err(PendingError::RequestIdUnavailable)
    }

    fn validate_new_request(
        &self,
        request_id: RequestId,
        spec: &PendingRequestSpec,
        now: Timestamp,
        exclude: Option<RequestId>,
    ) -> Result<ValidatedPending, PendingError> {
        if self.phase != HandshakePhase::Confirmed {
            return Err(PendingError::NotConfirmed);
        }
        if request_id.is_zero() {
            return Err(PendingError::ZeroRequestId);
        }
        if self.used_request_ids.contains(&request_id) {
            return Err(PendingError::RequestIdReused { request_id });
        }
        if !self.environment.allows_approver(spec.approval.approver) {
            return Err(PendingError::ApproverUnavailable {
                approver: spec.approval.approver,
            });
        }
        validate_target(spec)?;
        if now >= spec.approval.expires_at {
            return Err(PendingError::GrantExpired {
                expires_at: spec.approval.expires_at,
            });
        }
        let origin_at = spec.origin.origin_at(now);
        if origin_at > now {
            return Err(PendingError::OriginInFuture {
                entered_at: origin_at,
                now,
            });
        }
        let deadline = origin_at
            .saturating_add(APPROVAL_TIMEOUT_SECS)
            .min(spec.approval.expires_at);
        if now >= deadline {
            return Err(PendingError::TimeoutAlreadyElapsed { deadline, now });
        }
        let peer = spec.approval.peer;
        if let Some(history) = self.peer_history.get(&peer) {
            if let Some(until) = history.cooldown_until {
                if now < until {
                    return Err(PendingError::CooldownActive { peer, until });
                }
            }
        }
        let active_for_peer = self
            .pendings
            .iter()
            .filter(|(id, entry)| entry.approval.peer == peer && exclude != Some(**id))
            .count();
        if active_for_peer >= MAX_PENDING_PER_PEER {
            return Err(PendingError::TooManyPending {
                peer,
                limit: MAX_PENDING_PER_PEER,
            });
        }
        if let Some(history) = self.peer_history.get(&peer) {
            let mut recent_count = 0usize;
            let mut oldest: Option<Timestamp> = None;
            for timestamp in &history.request_times {
                if now.saturating_sub(*timestamp) < APPROVAL_REQUEST_WINDOW_SECS {
                    recent_count += 1;
                    oldest = Some(match oldest {
                        Some(current) => current.min(*timestamp),
                        None => *timestamp,
                    });
                }
            }
            if recent_count >= MAX_APPROVAL_REQUESTS_PER_HOUR {
                let retry_at = oldest
                    .unwrap_or(now)
                    .saturating_add(APPROVAL_REQUEST_WINDOW_SECS);
                return Err(PendingError::RateLimited { peer, retry_at });
            }
        }
        Ok(ValidatedPending {
            approval: spec.approval.clone(),
            extension_id: spec.extension_id,
            subsession_id: spec.subsession_id,
            terminal_id: spec.terminal_id,
            module_kind: spec.module_kind,
            deadline,
        })
    }

    fn commit_request(
        &mut self,
        request_id: RequestId,
        validated: ValidatedPending,
        now: Timestamp,
    ) -> PendingTransition {
        let history = self
            .peer_history
            .entry(validated.approval.peer)
            .or_default();
        history
            .request_times
            .retain(|timestamp| now.saturating_sub(*timestamp) < APPROVAL_REQUEST_WINDOW_SECS);
        history.request_times.push(now);
        self.used_request_ids.insert(request_id);
        let entry = PendingEntry {
            request_id,
            approval: validated.approval,
            extension_id: validated.extension_id,
            subsession_id: validated.subsession_id,
            terminal_id: validated.terminal_id,
            module_kind: validated.module_kind,
            generation: INITIAL_APPROVAL_GENERATION,
            deadline: validated.deadline,
        };
        let transition = PendingTransition {
            notice: entry.notice(NoticeState::Waiting, INITIAL_APPROVAL_GENERATION),
            refusal: None,
            reason: None,
            approval: entry.approval.clone(),
        };
        self.pendings.insert(request_id, entry);
        transition
    }

    fn timeout_entry(&mut self, entry: PendingEntry) -> PendingTransition {
        self.pendings.remove(&entry.request_id);
        let generation = advance_generation(entry.generation);
        let transition = denial_transition(
            &entry,
            NoticeState::Expired,
            generation,
            Some(ReasonCode::ApprovalDenied),
            true,
        );
        self.final_status
            .insert(entry.request_id, FinalStatus::TimedOut);
        // Cooldown starts at the deadline instant, independent of how late the
        // timeout is observed.
        self.start_cooldown(entry.approval.peer, entry.deadline);
        transition
    }

    fn start_cooldown(&mut self, peer: PeerKeyHash, now: Timestamp) {
        let until = now.saturating_add(DENY_COOLDOWN_SECS);
        let history = self.peer_history.entry(peer).or_default();
        history.cooldown_until = Some(match history.cooldown_until {
            Some(existing) if existing > until => existing,
            _ => until,
        });
    }

    fn ignore_reason(&self, request_id: RequestId) -> IgnoreReason {
        if self.final_status.contains_key(&request_id)
            || self.used_request_ids.contains(&request_id)
        {
            IgnoreReason::AlreadyFinalized
        } else {
            IgnoreReason::UnknownRequest
        }
    }
}

fn validate_target(spec: &PendingRequestSpec) -> Result<(), PendingError> {
    let module = &spec.approval.module;
    if module.as_str() == "terminal" {
        if spec.subsession_id != 0 || spec.terminal_id == 0 {
            return Err(PendingError::InvalidTerminalTarget);
        }
    } else if spec.terminal_id != 0 {
        return Err(PendingError::InvalidNonTerminalTarget);
    }
    Ok(())
}

fn advance_generation(current: u16) -> u16 {
    match next_approval_generation(current) {
        GenerationStep::Next(value) => value,
        // A request is created at generation 1 and finalized at most once, so
        // the 65535 boundary is unreachable through PendingMachine. Callers
        // that reissue after `next_approval_generation` returns
        // `ReissueRequestId` allocate a new request identifier.
        GenerationStep::ReissueRequestId | GenerationStep::InvalidZero => u16::MAX,
    }
}

fn denial_transition(
    entry: &PendingEntry,
    state: NoticeState,
    generation: u16,
    reason: Option<ReasonCode>,
    emit_refusal: bool,
) -> PendingTransition {
    let refusal = if emit_refusal {
        reason.map(|reason| refusal_route(entry.module_kind, reason, true))
    } else {
        None
    };
    PendingTransition {
        notice: entry.notice(state, generation),
        refusal,
        reason,
        approval: entry.approval.clone(),
    }
}
