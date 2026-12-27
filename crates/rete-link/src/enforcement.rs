//! M1 session-path enforcement interfaces for view-only downgrade, Desktop
//! terminal ban (N7) and snapshot exception execution ownership.
//!
//! The pure judgment lives in `rete-module`: M0-24 provides
//! [`rete_module::assembly::PureSessionModeGate`] and M0-07 provides
//! [`rete_module::decision::Snapshot`]. This module is the link-side M1
//! owner that turns those judgments into decisions the host and controller
//! session paths use:
//!
//! * [`SessionModeEnforcer`] maps wire session modes into the pure gate so
//!   handshake admission, view-only downgrade and per-module checks (including
//!   the N7 Desktop terminal ban) share one execution path.
//! * [`SnapshotSupervisor`] tracks captured module decisions for one session
//!   and evaluates the five snapshot exceptions through the pure M0-07
//!   `Snapshot::evaluate_exception` contract.
//! * [`EnforcementHub`] is the producer-side interface policy verification
//!   (M1 #32), remote approval polling (M1 #35) and local runtime toggles use
//!   to deliver live signals to host sessions. Durable audit storage (M1 #34)
//!   receives [`SnapshotAuditRecord`] values through [`SnapshotAuditSink`].
//!
//! Interface versus full execution:
//!
//! * Executed here and wired into the real host session path: view-only
//!   admission/downgrade and request filtering, the Desktop terminal ban and
//!   its view-only refusal, deadline/signal evaluation for all five snapshot
//!   exceptions, termination notices for active pilot modules (`terminal` and
//!   `media.mic`), and audit record emission.
//! * Interface boundary only: signature/bundle verification and remote
//!   approval polling are supplied by other M1 issues through
//!   [`EnforcementSignal`]; durable audit persistence is supplied through
//!   [`SnapshotAuditSink`]. Envelope/ModuleStandalone subsession wiring uses
//!   the same supervisor API and remains owned by its M1/M5 integration.
//!
//! The pure core never gains IO, timers, channels or cryptography from this
//! module.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use sha2::{Digest, Sha256};

use rete_module::assembly::{
    ModeSupport, ModuleModeDecision, ModuleModeInput, PureSessionModeGate, SessionAdmission,
    SessionAdmissionInput, SessionModeEnforcement, SessionRefusal,
};
use rete_module::audit::{AuditEventKind, AuditEventValue, classify_audit_event};
use rete_module::constraints::{Constraints, Timestamp};
use rete_module::decision::{
    Decision, Snapshot, SnapshotExceptionKind, SnapshotExceptionOutcome, SnapshotSignals,
    StalePolicyState,
};
use rete_module::manifest::{
    ModuleId as ManifestModuleId, ModuleKind, Role, SessionMode as ModuleSessionMode, catalog,
};
use rete_module::reason::ReasonCode;
use rete_proto::handshake::SessionMode as WireSessionMode;
use rete_proto::session::{InputEvent, MicState};
use tokio::sync::{broadcast, watch};

/// Maps a microphone state reported by the platform to the module refusal
/// reason used by the host refusal path.
///
/// The existing `HostMsg::Mic` state notification (for example
/// [`MicState::Busy`]) remains the platform status stream; an Exclusive
/// occupancy conflict additionally surfaces as `module_busy`.
pub const fn mic_state_refusal_reason(state: MicState) -> Option<ReasonCode> {
    match state {
        MicState::Busy => Some(ReasonCode::ModuleBusy),
        _ => None,
    }
}

/// Current host-side owner of an Exclusive module.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ExclusiveHolder {
    /// Session that owns the module lease.
    pub session_id: u64,
    /// Monotonic host arrival sequence assigned at the receive-queue
    /// serialization point.
    pub arrival_seq: u64,
}

#[derive(Debug)]
struct ExclusiveSlot {
    holder: ExclusiveHolder,
    count: usize,
}

#[derive(Debug)]
struct PendingArrival {
    module: String,
    session_id: u64,
}

#[derive(Debug, Default)]
struct ExclusiveState {
    next_arrival_seq: u64,
    slots: HashMap<String, ExclusiveSlot>,
    pending: HashMap<u64, PendingArrival>,
}

/// Host-wide arbiter for modules whose manifest `sharing` rule is
/// `Exclusive` (for example `media.mic`).
///
/// The wire protocol carries no sequence number on `ControllerMsg::Mic`. The
/// host receive/dispatch point (`streams::read_all`) assigns each incoming
/// exclusive request a monotonic host receive sequence via [`Self::note_arrival`]
/// before the per-session control mailbox or session task is scheduled. The
/// earlier arrival wins: a later-received request waits for any earlier
/// pending arrival to resolve (`wait_turn`) before attempting acquisition, so
/// per-session task scheduling cannot reorder competing requests. A conflicting
/// request is refused with [`ReasonCode::ModuleBusy`] without preempting the
/// holder; dropping the returned lease releases the occupancy.
///
/// Remaining limit: the relay protocol does not carry a cross-session sequence
/// number, so "receive order" is the order in which the per-session reader
/// tasks decode and register requests with this host-wide arbiter. That is the
/// earliest observable point without a wire change.
#[derive(Debug)]
pub struct ExclusiveModuleArbiter {
    state: Mutex<ExclusiveState>,
    changed: watch::Sender<u64>,
}

impl Default for ExclusiveModuleArbiter {
    fn default() -> Self {
        Self::new()
    }
}

/// Granted occupancy of an Exclusive module. Dropping it releases the lease
/// (unless the module uses a non-Exclusive sharing rule).
#[derive(Debug)]
pub struct ExclusiveLease {
    arbiter: Option<Arc<ExclusiveModuleArbiter>>,
    module: Option<String>,
    holder: ExclusiveHolder,
}

impl ExclusiveLease {
    /// Monotonic host arrival sequence assigned to this grant.
    pub fn arrival_seq(&self) -> u64 {
        self.holder.arrival_seq
    }

    /// Session that owns this grant.
    pub fn session_id(&self) -> u64 {
        self.holder.session_id
    }
}

impl Drop for ExclusiveLease {
    fn drop(&mut self) {
        if let (Some(arbiter), Some(module)) = (self.arbiter.take(), self.module.take()) {
            arbiter.release(&module, self.holder.session_id);
        }
    }
}

impl ExclusiveModuleArbiter {
    /// Creates an empty host-wide arbiter.
    pub fn new() -> Self {
        let (changed, _) = watch::channel(0u64);
        Self {
            state: Mutex::new(ExclusiveState::default()),
            changed,
        }
    }

    /// Registers one incoming Exclusive-module request at the host receive
    /// point and returns its monotonic arrival sequence.
    ///
    /// The caller must later call [`Self::resolve_arrival`] once the request
    /// has either been granted, refused or ignored, or dropping the request
    /// guard must do the same, so later arrivals can proceed.
    pub fn note_arrival(&self, module: &str, session_id: u64) -> u64 {
        let mut state = self.state.lock().unwrap();
        state.next_arrival_seq = state.next_arrival_seq.saturating_add(1);
        let arrival_seq = state.next_arrival_seq;
        state.pending.insert(
            arrival_seq,
            PendingArrival {
                module: module.to_owned(),
                session_id,
            },
        );
        arrival_seq
    }

    /// Resolves a previously noted arrival sequence and wakes waiting requests.
    pub fn resolve_arrival(&self, arrival_seq: u64) {
        let removed = {
            let mut state = self.state.lock().unwrap();
            state.pending.remove(&arrival_seq).is_some()
        };
        if removed {
            self.changed
                .send_modify(|generation| *generation = generation.wrapping_add(1));
        }
    }

    fn has_earlier_pending(&self, module: &str, session_id: u64, arrival_seq: u64) -> bool {
        self.state
            .lock()
            .unwrap()
            .pending
            .iter()
            .any(|(seq, pending)| {
                *seq < arrival_seq && pending.module == module && pending.session_id != session_id
            })
    }

    /// Waits until no earlier-received request for `module` from another
    /// session is still unresolved.
    ///
    /// Cancellation-safe: the watch receiver is subscribed before the pending
    /// check, so a resolution racing with the check cannot be lost.
    pub async fn wait_turn(&self, module: &str, session_id: u64, arrival_seq: u64) {
        loop {
            let mut changed = self.changed.subscribe();
            if !self.has_earlier_pending(module, session_id, arrival_seq) {
                return;
            }
            if changed.changed().await.is_err() {
                return;
            }
        }
    }

    /// Attempts to acquire `module` for `session_id` at the host receive queue.
    ///
    /// Each attempt consumes the next monotonic arrival sequence. An Exclusive
    /// module is granted to the first session and refuses later sessions with
    /// [`ReasonCode::ModuleBusy`] until the lease is dropped. Re-acquiring for
    /// the same session is counted as another reference to the same grant.
    pub fn acquire(
        self: &Arc<Self>,
        module: &str,
        session_id: u64,
    ) -> Result<ExclusiveLease, ReasonCode> {
        let mut state = self.state.lock().unwrap();
        state.next_arrival_seq = state.next_arrival_seq.saturating_add(1);
        let arrival_seq = state.next_arrival_seq;
        self.acquire_locked(&mut state, module, session_id, arrival_seq)
    }

    /// Attempts to acquire `module` using the host receive sequence assigned
    /// by [`Self::note_arrival`].
    ///
    /// Callers should await [`Self::wait_turn`] first so an earlier-received
    /// request is not passed over by session task scheduling.
    pub fn acquire_at(
        self: &Arc<Self>,
        module: &str,
        session_id: u64,
        arrival_seq: u64,
    ) -> Result<ExclusiveLease, ReasonCode> {
        let mut state = self.state.lock().unwrap();
        state.next_arrival_seq = state.next_arrival_seq.max(arrival_seq);
        self.acquire_locked(&mut state, module, session_id, arrival_seq)
    }

    fn acquire_locked(
        self: &Arc<Self>,
        state: &mut ExclusiveState,
        module: &str,
        session_id: u64,
        arrival_seq: u64,
    ) -> Result<ExclusiveLease, ReasonCode> {
        let exclusive = catalog::sharing(module) == Some(rete_module::manifest::Sharing::Exclusive);
        if !exclusive {
            return Ok(ExclusiveLease {
                arbiter: None,
                module: None,
                holder: ExclusiveHolder {
                    session_id,
                    arrival_seq,
                },
            });
        }
        if let Some(slot) = state.slots.get_mut(module) {
            if slot.holder.session_id == session_id {
                slot.count += 1;
                return Ok(ExclusiveLease {
                    arbiter: Some(self.clone()),
                    module: Some(module.to_owned()),
                    holder: ExclusiveHolder {
                        session_id,
                        arrival_seq,
                    },
                });
            }
            return Err(ReasonCode::ModuleBusy);
        }
        state.slots.insert(
            module.to_owned(),
            ExclusiveSlot {
                holder: ExclusiveHolder {
                    session_id,
                    arrival_seq,
                },
                count: 1,
            },
        );
        Ok(ExclusiveLease {
            arbiter: Some(self.clone()),
            module: Some(module.to_owned()),
            holder: ExclusiveHolder {
                session_id,
                arrival_seq,
            },
        })
    }

    /// Releases one reference held by `session_id` for `module`.
    pub fn release(&self, module: &str, session_id: u64) {
        let mut state = self.state.lock().unwrap();
        let remove = match state.slots.get_mut(module) {
            Some(slot) if slot.holder.session_id == session_id => {
                slot.count = slot.count.saturating_sub(1);
                slot.count == 0
            }
            _ => false,
        };
        if remove {
            state.slots.remove(module);
        }
    }

    /// Returns the current holder of `module`, if it is occupied.
    pub fn holder(&self, module: &str) -> Option<ExclusiveHolder> {
        self.state
            .lock()
            .unwrap()
            .slots
            .get(module)
            .map(|slot| slot.holder)
    }

    /// Last monotonic arrival sequence assigned by this arbiter.
    pub fn last_arrival_seq(&self) -> u64 {
        self.state.lock().unwrap().next_arrival_seq
    }
}

/// Maps a controller public key to the frozen 16-byte audit `peer_device`
/// field: the first 16 bytes of SHA-256(public key).
///
/// Remaining limit: approval-binding `peer_key_hash` values are not yet
/// threaded through [`EnforcementSignal`]; the host session supplies this
/// controller identity key hash prefix for decision and approval-expiry
/// records alike (the approval binding normally hashes the same controller
/// key). Local events stay all-zero per the frozen audit contract.
pub fn peer_device_from_public_key(key: &[u8; 32]) -> [u8; 16] {
    let digest = Sha256::digest(key);
    let mut prefix = [0u8; 16];
    prefix.copy_from_slice(&digest[..16]);
    prefix
}

/// Mapping from a wire session mode to the pure manifest session mode.
pub fn module_session_mode(mode: WireSessionMode) -> ModuleSessionMode {
    match mode {
        WireSessionMode::Desktop => ModuleSessionMode::Desktop,
        WireSessionMode::Terminal => ModuleSessionMode::Terminal,
        WireSessionMode::Application => ModuleSessionMode::Application,
        WireSessionMode::ViewOnly => ModuleSessionMode::ViewOnly,
        WireSessionMode::Extension(_) => ModuleSessionMode::Extension,
        WireSessionMode::DeviceAction(_) => ModuleSessionMode::DeviceAction,
        WireSessionMode::ModuleStandalone => ModuleSessionMode::ModuleStandalone,
    }
}

/// Effective wire session mode for controller-side command gates.
///
/// A host view-only downgrade overrides the initially requested mode for the
/// rest of the session.
pub const fn effective_wire_mode(initial: WireSessionMode, view_only: bool) -> WireSessionMode {
    if view_only {
        WireSessionMode::ViewOnly
    } else {
        initial
    }
}

/// Builds pure mode support from the host gate capabilities.
///
/// Device actions have no per-platform support flag; pairing and host policy
/// are checked by the handshake and the host session path.
pub const fn mode_support(terminal: bool, application: bool, extension: bool) -> ModeSupport {
    ModeSupport {
        terminal,
        application,
        extension,
        device_action: true,
    }
}

/// Link-side adapter over the M0-24 pure session mode gate.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct SessionModeEnforcer;

impl SessionModeEnforcer {
    /// Creates the enforcer.
    pub const fn new() -> Self {
        Self
    }

    /// Admits a handshake session mode using the pure view-only downgrade and
    /// mode-support gate.
    pub fn admit_wire(
        &self,
        requested_mode: WireSessionMode,
        host_view_only: bool,
        support: ModeSupport,
    ) -> SessionAdmission {
        PureSessionModeGate.admit(&SessionAdmissionInput {
            requested_mode: module_session_mode(requested_mode),
            host_view_only,
            support,
        })
    }

    /// Maps a pure refusal into the coarse wire refusal used by SESSION 1/2.
    ///
    /// Locked `DeviceAction` keeps its existing post-confirm
    /// `DeviceActionStatus::Unavailable` path instead of inventing a coarse
    /// wire refusal; the host session path still enforces the lock before
    /// executing the action.
    pub fn wire_refusal(
        refusal: SessionRefusal,
        requested_mode: WireSessionMode,
    ) -> Option<rete_proto::handshake::Refusal> {
        match refusal {
            SessionRefusal::TerminalUnavailable => {
                Some(rete_proto::handshake::Refusal::TerminalUnavailable)
            }
            SessionRefusal::ApplicationUnavailable => {
                Some(rete_proto::handshake::Refusal::ApplicationUnavailable)
            }
            SessionRefusal::ExtensionUnavailable => {
                Some(rete_proto::handshake::Refusal::ExtensionUnavailable)
            }
            SessionRefusal::ViewOnlyLocked => match requested_mode {
                WireSessionMode::ModuleStandalone => {
                    Some(rete_proto::handshake::Refusal::ModuleStandaloneUnavailable)
                }
                _ => None,
            },
            SessionRefusal::DeviceActionUnavailable => None,
        }
    }

    /// Returns whether a host session mode needs an actual downgrade to
    /// ViewOnly after admission.
    pub fn downgrades_to_view_only(
        &self,
        requested_mode: WireSessionMode,
        observed_host_view_only: bool,
    ) -> bool {
        observed_host_view_only && requested_mode == WireSessionMode::Desktop
    }

    /// Checks one module against the effective session mode using the M0-24
    /// pure gate and the frozen 61-module manifest catalog declaration.
    pub fn check_module(
        &self,
        module: &str,
        effective_mode: ModuleSessionMode,
        policy_narrowing: Option<&[ModuleSessionMode]>,
    ) -> ModuleModeDecision {
        let Some(spec) = catalog::module_spec(module) else {
            return ModuleModeDecision::Deny {
                reason: ReasonCode::NotIncluded,
            };
        };
        let gated = spec.kind == ModuleKind::Optional
            && (spec.roles.contains(&Role::Host) || spec.roles.contains(&Role::Controller));
        let module_id = ManifestModuleId::new(module);
        PureSessionModeGate.check_module(&ModuleModeInput {
            module: &module_id,
            declared_modes: catalog::session_modes(module),
            gated,
            effective_mode,
            policy_narrowing,
        })
    }

    /// Checks one module against an effective wire session mode.
    pub fn check_wire_module(
        &self,
        module: &str,
        effective_mode: WireSessionMode,
        policy_narrowing: Option<&[ModuleSessionMode]>,
    ) -> ModuleModeDecision {
        self.check_module(
            module,
            module_session_mode(effective_mode),
            policy_narrowing,
        )
    }

    /// Returns whether `module` may open in the effective wire session mode.
    pub fn module_allowed(
        &self,
        module: &str,
        effective_mode: WireSessionMode,
        policy_narrowing: Option<&[ModuleSessionMode]>,
    ) -> bool {
        self.check_wire_module(module, effective_mode, policy_narrowing)
            .is_allowed()
    }
}

/// Identifies one active module subsession inside a host session.
///
/// Existing variant and standalone modules use `subsession_id = 0`; envelope
/// subsessions use the wire subsession identifier.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct ModuleKey {
    /// Manifest module identifier.
    pub module: String,
    /// Envelope subsession id, or 0 for legacy/standalone modules.
    pub subsession_id: u32,
}

impl ModuleKey {
    /// Creates a module subsession key.
    pub fn new(module: impl Into<String>, subsession_id: u32) -> Self {
        Self {
            module: module.into(),
            subsession_id,
        }
    }

    /// Creates the module-level key used by legacy and standalone modules.
    pub fn module(module: impl Into<String>) -> Self {
        Self::new(module, 0)
    }
}

/// Audit record emitted when a snapshot exception terminates a module
/// subsession. Persistence is owned by the local audit storage M1 issue; the
/// session path calls the configured [`SnapshotAuditSink`] synchronously.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SnapshotAuditRecord {
    /// Host runtime session identifier (diagnostics and session correlation).
    pub session_id: u64,
    /// Frozen 16-byte controller peer identifier (public-key hash prefix).
    ///
    /// Local events are persisted with an all-zero peer by the sink.
    pub peer_device: [u8; 16],
    /// Frozen 16-byte random session audit identifier.
    ///
    /// Local events are persisted with an all-zero session id by the sink.
    pub session_audit_id: [u8; 16],
    /// Terminated module identifier.
    pub module: String,
    /// Snapshot exception that fired.
    pub exception: SnapshotExceptionKind,
    /// Reason code recorded for display and audit.
    pub reason: ReasonCode,
    /// PRD-3 audit event value.
    pub event: AuditEventValue,
    /// PRD-1 audit event kind selected by the E-03 mapping.
    pub kind: AuditEventKind,
    /// Whether the module subsession is terminated.
    pub terminate_subsession: bool,
    /// Core session stays up; only the module subsession ends.
    pub core_session_continues: bool,
}

/// Failure reported by a [`SnapshotAuditSink`] when a record cannot be
/// durably appended. M1 execution fails closed on this error for risky
/// modules.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SnapshotAuditError {
    /// Diagnostic detail for logs and tests.
    pub detail: String,
}

impl SnapshotAuditError {
    /// Creates an audit failure with diagnostic detail.
    pub fn new(detail: impl Into<String>) -> Self {
        Self {
            detail: detail.into(),
        }
    }
}

impl std::fmt::Display for SnapshotAuditError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.detail)
    }
}

impl std::error::Error for SnapshotAuditError {}

/// Fail-closed action requested when durable audit storage becomes unavailable.
///
/// PRD-3 section 11 and the frozen `rete_audit::RunningSessions` contract
/// require killing running terminal sessions, releasing held mic leases and
/// ending active files sessions. Host sessions subscribe through
/// [`SnapshotAuditSink::subscribe_fail_closed`] and execute these actions on
/// their live module state.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AuditFailClosedAction {
    /// Kill every running terminal session.
    KillTerminalSessions,
    /// Release held microphone leases and discard queued audio.
    ReleaseMicLeases,
    /// End active files sessions.
    EndFilesSessions,
}

/// Audit sink port implemented by M1 local audit storage.
///
/// The sink must report persistence failure so the session path can apply
/// fail-closed handling instead of silently accepting an unaudited exception.
pub trait SnapshotAuditSink: Send + Sync {
    /// Records one snapshot exception audit event.
    fn record(&self, record: SnapshotAuditRecord) -> Result<(), SnapshotAuditError>;

    /// Records one local module enable/disable audit event.
    ///
    /// PRD-3 event values 4 (`module_enabled`) and 5 (`module_disabled`) are
    /// local events with an empty summary and zero peer/session identifiers.
    /// The default implementation is a no-op for test sinks that only model
    /// snapshot exceptions.
    fn record_module_toggle(
        &self,
        _module: &str,
        _enabled: bool,
        _now: Timestamp,
    ) -> Result<(), SnapshotAuditError> {
        Ok(())
    }

    /// Verifies durable audit storage can accept a new risky module session.
    ///
    /// Mirrors `rete_audit::FailClosedHook::check_new_session`: risky
    /// modules fail closed with `audit_unavailable`, while non-risky modules
    /// proceed. Sinks without an availability probe (including test closures)
    /// default to available.
    fn check_new_session(&self, _module: &str) -> Result<(), SnapshotAuditError> {
        Ok(())
    }

    /// Subscribes to real fail-closed actions raised by this sink.
    ///
    /// Sinks without live session side effects (including test closures) return
    /// `None`; host sinks return a receiver so active session loops execute
    /// terminal kill, mic lease release and files session end.
    fn subscribe_fail_closed(&self) -> Option<broadcast::Receiver<AuditFailClosedAction>> {
        None
    }
}

impl<F> SnapshotAuditSink for F
where
    F: Fn(SnapshotAuditRecord) -> Result<(), SnapshotAuditError> + Send + Sync,
{
    fn record(&self, record: SnapshotAuditRecord) -> Result<(), SnapshotAuditError> {
        self(record)
    }
}

/// One module subsession terminated by a snapshot exception.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SubsessionTermination {
    /// Active module subsession key.
    pub key: ModuleKey,
    /// Snapshot exception that fired.
    pub exception: SnapshotExceptionKind,
    /// Frozen M0-07 outcome (termination, audit and core-session rules).
    pub outcome: SnapshotExceptionOutcome,
    /// Audit record delivered to the configured sink.
    pub audit: SnapshotAuditRecord,
    /// Error returned by the audit sink, if persistence failed.
    pub audit_error: Option<SnapshotAuditError>,
    /// Denial reason the session path uses for refusals and module hooks.
    ///
    /// This is the exception reason normally; when audit persistence fails for
    /// a risky module it becomes `audit_unavailable` (fail closed). For the
    /// terminal module a local runtime disable is the migrated `remote_terminal`
    /// host local policy deny, so its refusal reason is `policy_denied` (PRD-3
    /// 15.1) while the frozen snapshot exception audit reason stays
    /// `disabled_local`.
    pub refusal_reason: ReasonCode,
}

/// Live signals that can trigger snapshot exceptions after session start.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum EnforcementSignal {
    /// Verified policy evaluation result for a module (M1 #32).
    PolicyDecision {
        /// Target session; `None` applies to every session on the host.
        session_id: Option<u64>,
        /// Module the decision belongs to.
        module: String,
        /// Current decision for the module.
        decision: Decision,
        /// Observation instant (Unix seconds).
        now: Timestamp,
    },
    /// Policy bundle TTL or revocation-list freshness change (M1 #32).
    PolicyStale {
        /// Target session; `None` applies to every session on the host.
        session_id: Option<u64>,
        /// Current freshness state.
        state: StalePolicyState,
        /// Observation instant (Unix seconds).
        now: Timestamp,
    },
    /// Local runtime toggle switched a module off.
    LocalRuntimeDisabled {
        /// Target session; `None` applies to every session on the host.
        session_id: Option<u64>,
        /// Module that was disabled.
        module: String,
        /// Observation instant (Unix seconds).
        now: Timestamp,
    },
    /// Local runtime toggle switched a previously terminated module back on.
    LocalRuntimeEnabled {
        /// Target session; `None` applies to every session on the host.
        session_id: Option<u64>,
        /// Module that was enabled again.
        module: String,
        /// Observation instant (Unix seconds).
        now: Timestamp,
    },
    /// Approval lifecycle or remote approval channel reports expiry (M1 #35).
    ApprovalExpired {
        /// Target session; `None` applies to every session on the host.
        session_id: Option<u64>,
        /// Module whose pending approval expired.
        module: String,
        /// Observation instant (Unix seconds).
        now: Timestamp,
    },
    /// Clock tick for deadline-driven exceptions.
    Tick {
        /// Target session; `None` applies to every session on the host.
        session_id: Option<u64>,
        /// Current instant (Unix seconds).
        now: Timestamp,
    },
}

impl EnforcementSignal {
    /// Returns the target session, if the signal is session-scoped.
    pub fn session_id(&self) -> Option<u64> {
        match self {
            EnforcementSignal::PolicyDecision { session_id, .. }
            | EnforcementSignal::PolicyStale { session_id, .. }
            | EnforcementSignal::LocalRuntimeDisabled { session_id, .. }
            | EnforcementSignal::LocalRuntimeEnabled { session_id, .. }
            | EnforcementSignal::ApprovalExpired { session_id, .. }
            | EnforcementSignal::Tick { session_id, .. } => *session_id,
        }
    }

    /// Returns whether this signal applies to `session_id`.
    pub fn applies_to(&self, session_id: u64) -> bool {
        self.session_id().is_none_or(|target| target == session_id)
    }
}

/// Producer-side hub shared by host gates and sessions.
///
/// M1 policy, approval and runtime-toggle code sends [`EnforcementSignal`]
/// values here; every subscribed host session evaluates them against its own
/// active snapshots. The audit sink is shared with sessions for snapshot
/// exception records.
pub struct EnforcementHub {
    tx: broadcast::Sender<EnforcementSignal>,
    audit: Option<Arc<dyn SnapshotAuditSink>>,
    exclusive: Arc<ExclusiveModuleArbiter>,
}

impl std::fmt::Debug for EnforcementHub {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("EnforcementHub")
            .field("subscribers", &self.tx.receiver_count())
            .field("has_audit", &self.audit.is_some())
            .finish()
    }
}

impl Default for EnforcementHub {
    fn default() -> Self {
        Self::new()
    }
}

impl EnforcementHub {
    /// Creates a hub without an audit sink.
    pub fn new() -> Self {
        Self::with_capacity(256, None)
    }

    /// Creates a hub with an audit sink.
    pub fn with_audit(audit: Arc<dyn SnapshotAuditSink>) -> Self {
        Self::with_capacity(256, Some(audit))
    }

    /// Creates a hub with an explicit broadcast capacity and optional audit
    /// sink. Tests use a small capacity to exercise fail-closed lag handling.
    pub fn with_capacity(capacity: usize, audit: Option<Arc<dyn SnapshotAuditSink>>) -> Self {
        let (tx, _) = broadcast::channel(capacity.max(1));
        Self {
            tx,
            audit,
            exclusive: Arc::new(ExclusiveModuleArbiter::new()),
        }
    }

    /// Publishes a live enforcement signal to subscribed sessions.
    pub fn send(&self, signal: EnforcementSignal) {
        let _ = self.tx.send(signal);
    }

    /// Subscribes one session to live enforcement signals.
    pub fn subscribe(&self) -> broadcast::Receiver<EnforcementSignal> {
        self.tx.subscribe()
    }

    /// Returns the shared audit sink, if configured.
    pub fn audit_sink(&self) -> Option<Arc<dyn SnapshotAuditSink>> {
        self.audit.clone()
    }

    /// Host-wide Exclusive module occupancy arbiter shared by all sessions
    /// attached to this hub (for example `media.mic`).
    pub fn exclusive_arbiter(&self) -> Arc<ExclusiveModuleArbiter> {
        self.exclusive.clone()
    }
}

#[derive(Clone, Debug)]
struct ActiveSnapshot {
    key: ModuleKey,
    snapshot: Snapshot,
    /// Approval grant expiry bound to a snapshot that was promoted from
    /// `Pending` to `Allow`. Policy-only `Allow` snapshots carry `None`.
    approval_expires_at: Option<Timestamp>,
}

/// Per-session owner of active module snapshots and snapshot exceptions.
pub struct SnapshotSupervisor {
    session_id: u64,
    peer_device: [u8; 16],
    session_audit_id: [u8; 16],
    active: Vec<ActiveSnapshot>,
    blocked: Vec<(String, ReasonCode)>,
    audit: Option<Arc<dyn SnapshotAuditSink>>,
}

impl std::fmt::Debug for SnapshotSupervisor {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SnapshotSupervisor")
            .field("session_id", &self.session_id)
            .field("peer_device", &self.peer_device)
            .field("session_audit_id", &self.session_audit_id)
            .field("active", &self.active)
            .field("blocked", &self.blocked)
            .field("has_audit", &self.audit.is_some())
            .finish()
    }
}

fn legacy_session_audit_id(session_id: u64) -> [u8; 16] {
    let mut bytes = [0u8; 16];
    bytes[..8].copy_from_slice(&session_id.to_be_bytes());
    bytes
}

impl SnapshotSupervisor {
    /// Creates a supervisor for `session_id` with the legacy deterministic
    /// session mapping and a zero peer identifier.
    ///
    /// Host sessions should use [`Self::with_audit_identity`] to preserve the
    /// frozen 16-byte random session id and controller peer hash prefix.
    pub fn new(session_id: u64, audit: Option<Arc<dyn SnapshotAuditSink>>) -> Self {
        Self::with_audit_identity(
            session_id,
            audit,
            [0u8; 16],
            legacy_session_audit_id(session_id),
        )
    }

    /// Creates a supervisor carrying the frozen audit identifiers.
    ///
    /// The host session passes a per-session random 16-byte `session_audit_id`
    /// and the controller key-hash prefix as `peer_device`; the legacy
    /// deterministic u64 mapping in [`Self::new`] remains only for adapters
    /// and tests that do not have a 16-byte session identity.
    pub fn with_audit_identity(
        session_id: u64,
        audit: Option<Arc<dyn SnapshotAuditSink>>,
        peer_device: [u8; 16],
        session_audit_id: [u8; 16],
    ) -> Self {
        Self {
            session_id,
            peer_device,
            session_audit_id,
            active: Vec::new(),
            blocked: Vec::new(),
            audit,
        }
    }

    /// Verifies audit storage availability before starting a risky module.
    ///
    /// Mirrors `FailClosedHook::check_new_session`: risky modules fail closed
    /// with `audit_unavailable` when the sink reports unavailable storage;
    /// non-risky modules ignore audit unavailability. A supervisor without a
    /// configured audit sink preserves the no-audit adapter behavior.
    pub fn check_new_session(&self, module: &str) -> Result<(), ReasonCode> {
        if !rete_module::decision::is_risky(module) {
            return Ok(());
        }
        match self.audit.as_ref() {
            Some(sink) => sink
                .check_new_session(module)
                .map_err(|_| ReasonCode::AuditUnavailable),
            None => Ok(()),
        }
    }

    /// Captures the frozen decision at session start for one module subsession.
    pub fn capture(&mut self, key: ModuleKey, decision: Decision, captured_at: Timestamp) {
        let approval_expires_at = match &decision {
            Decision::Pending { approval, .. } => Some(approval.expires_at),
            _ => None,
        };
        let snapshot = Snapshot::capture(key.module.clone(), decision, captured_at);
        if let Some(active) = self.active.iter_mut().find(|active| active.key == key) {
            active.snapshot = snapshot;
            active.approval_expires_at = approval_expires_at;
        } else {
            self.active.push(ActiveSnapshot {
                key,
                snapshot,
                approval_expires_at,
            });
        }
    }

    /// Releases an active module snapshot (normal close or disable).
    pub fn release(&mut self, module: &str, subsession_id: u32) -> bool {
        let before = self.active.len();
        self.active.retain(|active| {
            active.key.module != module || active.key.subsession_id != subsession_id
        });
        self.active.len() != before
    }

    /// Returns whether any subsession of `module` has an active snapshot.
    pub fn is_active(&self, module: &str) -> bool {
        self.active.iter().any(|active| active.key.module == module)
    }

    /// Number of active snapshots.
    pub fn active_count(&self) -> usize {
        self.active.len()
    }

    /// Returns the active snapshot decision for `module`, if any.
    pub fn decision(&self, module: &str) -> Option<&Decision> {
        self.active
            .iter()
            .rev()
            .find(|active| active.key.module == module)
            .map(|active| &active.snapshot.decision)
    }

    /// Returns the constraints when the active snapshot allows `module`.
    pub fn constraints(&self, module: &str) -> Option<Constraints> {
        match self.decision(module) {
            Some(Decision::Allow { constraints }) => Some(*constraints),
            _ => None,
        }
    }

    /// Returns the denial reason recorded for `module`, if a snapshot exception
    /// terminated it and no later allow signal cleared the block.
    pub fn blocked_reason(&self, module: &str) -> Option<ReasonCode> {
        self.blocked
            .iter()
            .rev()
            .find(|(name, _)| name == module)
            .map(|(_, reason)| *reason)
    }

    /// Clears a blocked module after an explicit allow/enable signal.
    pub fn clear_blocked(&mut self, module: &str) {
        self.blocked.retain(|(name, _)| name != module);
    }

    /// Earliest deadline among active snapshots, for timer scheduling.
    pub fn next_deadline(&self) -> Option<Timestamp> {
        self.active
            .iter()
            .filter_map(|active| active.snapshot.next_deadline())
            .min()
    }

    /// Evaluates one live enforcement signal and returns terminations.
    pub fn on_signal(&mut self, signal: &EnforcementSignal) -> Vec<SubsessionTermination> {
        if !signal.applies_to(self.session_id) {
            return Vec::new();
        }
        match signal {
            EnforcementSignal::PolicyDecision {
                module,
                decision,
                now,
                ..
            } => self.policy_decision(module, decision, *now),
            EnforcementSignal::PolicyStale { state, now, .. } => self.policy_stale(*state, *now),
            EnforcementSignal::LocalRuntimeDisabled { module, now, .. } => {
                self.local_runtime_disabled(module, *now)
            }
            EnforcementSignal::LocalRuntimeEnabled { module, .. } => {
                self.clear_blocked(module);
                Vec::new()
            }
            EnforcementSignal::ApprovalExpired { module, now, .. } => {
                self.approval_expired(module, *now)
            }
            EnforcementSignal::Tick { now, .. } => self.tick(*now),
        }
    }

    /// Evaluates deadline-driven exceptions at `now`.
    pub fn tick(&mut self, now: Timestamp) -> Vec<SubsessionTermination> {
        self.evaluate(|_snapshot| SnapshotSignals::at(now))
    }

    /// Evaluates a live verified policy decision for `module`.
    ///
    /// A policy `Deny(policy_denied)` triggers the policy immediate deny
    /// exception. A verified `Allow` clears the blocked state and promotes
    /// active `Pending` snapshots of the module to `Allow` (HostM1 publishes
    /// this when an approved outcome transitions Pending to Allow), merging the
    /// pending decision's retained constraints with the allow constraints. A
    /// promoted Allow snapshot is then subject to the same snapshot exceptions
    /// as any other active Allow, including `ApprovalExpired`. Other modules
    /// and other decisions do not terminate an active snapshot.
    pub fn policy_decision(
        &mut self,
        module: &str,
        decision: &Decision,
        now: Timestamp,
    ) -> Vec<SubsessionTermination> {
        if let Decision::Allow { constraints } = decision {
            self.clear_blocked(module);
            self.promote_pending(module, *constraints);
            return Vec::new();
        }
        let immediate_deny = matches!(
            decision,
            Decision::Deny {
                reason: ReasonCode::PolicyDenied
            }
        );
        if !immediate_deny {
            return Vec::new();
        }
        self.evaluate_matching(module, |_snapshot| SnapshotSignals {
            policy_immediate_deny: true,
            ..SnapshotSignals::at(now)
        })
    }

    fn promote_pending(&mut self, module: &str, allow_constraints: Constraints) {
        for active in &mut self.active {
            if active.key.module != module {
                continue;
            }
            let promoted = match &active.snapshot.decision {
                Decision::Pending {
                    approval,
                    constraints: pending_constraints,
                } => {
                    let merged = pending_constraints.merge(allow_constraints);
                    Some((approval.expires_at, merged))
                }
                _ => None,
            };
            if let Some((approval_expires_at, merged)) = promoted {
                active.snapshot.decision = Decision::allow(merged);
                active.approval_expires_at = Some(approval_expires_at);
            }
        }
    }

    /// Evaluates a policy TTL/revocation freshness change.
    pub fn policy_stale(
        &mut self,
        state: StalePolicyState,
        now: Timestamp,
    ) -> Vec<SubsessionTermination> {
        self.evaluate(|_snapshot| SnapshotSignals {
            policy_stale: state,
            ..SnapshotSignals::at(now)
        })
    }

    /// Evaluates a local runtime disable for `module`.
    pub fn local_runtime_disabled(
        &mut self,
        module: &str,
        now: Timestamp,
    ) -> Vec<SubsessionTermination> {
        self.evaluate_matching(module, |_snapshot| SnapshotSignals {
            local_runtime_disabled: true,
            ..SnapshotSignals::at(now)
        })
    }

    /// Evaluates an approval expiry/release report for `module`.
    ///
    /// Pending snapshots use the pure M0-07 `ApprovalExpired` exception. An
    /// already-started `Allow` snapshot promoted from a pending approval
    /// terminates with the same `ApprovalExpired` exception,
    /// `approval_denied` audit/refusal reason and core-session continuation
    /// when the reported instant reaches its bound approval expiry. Policy-only
    /// `Allow` snapshots and promotions bound to a later grant expiry stay
    /// active.
    ///
    /// Limit: `EnforcementSignal::ApprovalExpired` carries no request id, so
    /// two grants for the same module with the same expiry instant cannot be
    /// distinguished without changing that public signal.
    pub fn approval_expired(&mut self, module: &str, now: Timestamp) -> Vec<SubsessionTermination> {
        let mut out = Vec::new();
        let active = std::mem::take(&mut self.active);
        for entry in active {
            if entry.key.module != module {
                self.active.push(entry);
                continue;
            }
            let signals = SnapshotSignals {
                approval_expired: true,
                ..SnapshotSignals::at(now)
            };
            match entry.snapshot.evaluate_due(signals) {
                Some(Ok(outcome)) => self.terminate_entry(entry, outcome, &mut out),
                Some(Err(_)) => self.active.push(entry),
                None => match &entry.snapshot.decision {
                    Decision::Allow { .. }
                        if entry
                            .approval_expires_at
                            .is_some_and(|expires_at| now >= expires_at) =>
                    {
                        let outcome = approval_expired_outcome(&entry.snapshot);
                        self.terminate_entry(entry, outcome, &mut out);
                    }
                    _ => self.active.push(entry),
                },
            }
        }
        out
    }

    /// Fails `module` closed because durable audit storage is unavailable.
    ///
    /// Used by the session loop when a host audit sink reports a fail-closed
    /// action. Active snapshots (pending or allowed) for the module terminate
    /// with `audit_unavailable`; non-target modules are untouched.
    pub fn audit_unavailable(
        &mut self,
        module: &str,
        _now: Timestamp,
    ) -> Vec<SubsessionTermination> {
        let mut out = Vec::new();
        let active = std::mem::take(&mut self.active);
        for entry in active {
            if entry.key.module != module {
                self.active.push(entry);
                continue;
            }
            let outcome = audit_unavailable_outcome();
            self.terminate_entry(entry, outcome, &mut out);
        }
        out
    }

    /// Fail-closed response to lost broadcast signals.
    ///
    /// If a session falls behind the broadcast ring and cannot know which
    /// policy, runtime or TTL updates were dropped, every active snapshot is
    /// treated as a policy immediate deny. The module subsession terminates
    /// (and is audited) rather than continuing on a possibly stale allow.
    pub fn on_lagged(&mut self, now: Timestamp) -> Vec<SubsessionTermination> {
        self.evaluate(|_snapshot| SnapshotSignals {
            policy_immediate_deny: true,
            ..SnapshotSignals::at(now)
        })
    }

    fn evaluate_matching(
        &mut self,
        module: &str,
        signals: impl Fn(&Snapshot) -> SnapshotSignals,
    ) -> Vec<SubsessionTermination> {
        let mut out = Vec::new();
        let active = std::mem::take(&mut self.active);
        for entry in active {
            if entry.key.module != module {
                self.active.push(entry);
                continue;
            }
            self.evaluate_entry(entry, &signals, &mut out);
        }
        out
    }

    fn evaluate(
        &mut self,
        signals: impl Fn(&Snapshot) -> SnapshotSignals,
    ) -> Vec<SubsessionTermination> {
        let mut out = Vec::new();
        let active = std::mem::take(&mut self.active);
        for entry in active {
            self.evaluate_entry(entry, &signals, &mut out);
        }
        out
    }

    fn evaluate_entry(
        &mut self,
        entry: ActiveSnapshot,
        signals: &impl Fn(&Snapshot) -> SnapshotSignals,
        out: &mut Vec<SubsessionTermination>,
    ) {
        let snapshot_signals = signals(&entry.snapshot);
        match entry.snapshot.evaluate_due(snapshot_signals) {
            Some(Ok(outcome)) => self.terminate_entry(entry, outcome, out),
            Some(Err(_)) | None => self.active.push(entry),
        }
    }

    fn terminate_entry(
        &mut self,
        entry: ActiveSnapshot,
        outcome: SnapshotExceptionOutcome,
        out: &mut Vec<SubsessionTermination>,
    ) {
        let exception = outcome.kind;
        let audit = self.audit_record(&entry.key.module, &outcome);
        let audit_error = self
            .audit
            .as_ref()
            .and_then(|sink| sink.record(audit.clone()).err());
        let refusal_reason =
            exception_refusal_reason(&entry.key.module, &outcome, audit_error.as_ref());
        self.blocked.retain(|(name, _)| name != &entry.key.module);
        self.blocked
            .push((entry.key.module.clone(), refusal_reason));
        out.push(SubsessionTermination {
            key: entry.key,
            exception,
            outcome,
            audit,
            audit_error,
            refusal_reason,
        });
    }

    fn audit_record(
        &self,
        module: &str,
        outcome: &SnapshotExceptionOutcome,
    ) -> SnapshotAuditRecord {
        let event = snapshot_audit_event(outcome.kind);
        let manifest_module = ManifestModuleId::new(module);
        let classification =
            classify_audit_event(event, Some(outcome.audit_reason), Some(&manifest_module));
        let kind = classification
            .ok()
            .and_then(|classification| classification.kind())
            .unwrap_or(AuditEventKind::Module);
        SnapshotAuditRecord {
            session_id: self.session_id,
            peer_device: self.peer_device,
            session_audit_id: self.session_audit_id,
            module: module.to_owned(),
            exception: outcome.kind,
            reason: outcome.audit_reason,
            event,
            kind,
            terminate_subsession: outcome.terminate_subsession,
            core_session_continues: outcome.core_session_continues,
        }
    }
}

/// Builds the `ApprovalExpired` outcome for an active `Allow` snapshot.
///
/// The pure M0-07 `Snapshot::exception_applies` limits `ApprovalExpired` to
/// `Pending` snapshots; M1 grant expiry/release can also end a module that was
/// already started on that approval. The outcome mirrors the frozen pending
/// outcome for this exception.
fn approval_expired_outcome(snapshot: &Snapshot) -> SnapshotExceptionOutcome {
    snapshot
        .evaluate_exception(SnapshotExceptionKind::ApprovalExpired)
        .unwrap_or_else(|_| SnapshotExceptionOutcome {
            kind: SnapshotExceptionKind::ApprovalExpired,
            decision: Decision::deny(SnapshotExceptionKind::ApprovalExpired.reason()),
            terminate_subsession: true,
            audit_required: true,
            audit_reason: SnapshotExceptionKind::ApprovalExpired.reason(),
            core_session_continues: true,
        })
}

/// Builds the fail-closed outcome used when audit storage fails.
///
/// The frozen five exceptions do not include audit unavailability; the
/// module-level refusal and audit reason become `audit_unavailable` while the
/// termination/audit/core-session rules match every snapshot exception.
/// The carrier exception is `PolicyImmediateDeny` so the audit event stays a
/// module denial and pending terminal notices report a refusal state.
fn audit_unavailable_outcome() -> SnapshotExceptionOutcome {
    SnapshotExceptionOutcome {
        kind: SnapshotExceptionKind::PolicyImmediateDeny,
        decision: Decision::deny(ReasonCode::AuditUnavailable),
        terminate_subsession: true,
        audit_required: true,
        audit_reason: ReasonCode::AuditUnavailable,
        core_session_continues: true,
    }
}

/// Maps a snapshot exception to the refusal reason carried by the session path.
///
/// Audit persistence failure for a risky module always fails closed with
/// `audit_unavailable`. For `terminal`, the local runtime toggle is the
/// migrated `remote_terminal` host local policy deny, whose refusal reason is
/// `policy_denied` (PRD-3 15.1); the M0-07 exception audit reason stays
/// `disabled_local`.
fn exception_refusal_reason(
    module: &str,
    outcome: &SnapshotExceptionOutcome,
    audit_error: Option<&SnapshotAuditError>,
) -> ReasonCode {
    if audit_error.is_some() && rete_module::decision::is_risky(module) {
        return ReasonCode::AuditUnavailable;
    }
    if module == "terminal" && outcome.kind == SnapshotExceptionKind::LocalRuntimeDisabled {
        return ReasonCode::PolicyDenied;
    }
    outcome.audit_reason
}

/// Maps a snapshot exception to the PRD-3 audit event value.
pub const fn snapshot_audit_event(kind: SnapshotExceptionKind) -> AuditEventValue {
    match kind {
        SnapshotExceptionKind::LocalRuntimeDisabled => AuditEventValue::ModuleDisabled,
        SnapshotExceptionKind::PolicyImmediateDeny
        | SnapshotExceptionKind::TimeLimitedExpired
        | SnapshotExceptionKind::ApprovalExpired
        | SnapshotExceptionKind::PolicyTtlExpired => AuditEventValue::ModuleDenied,
    }
}

/// Returns the wire `extension_id` for a module, falling back to the
/// preserved tombstone assignment for non-advertised modules such as
/// `session.host-mute`.
pub fn module_extension_id(module: &str) -> Option<u16> {
    catalog::extension_id(module).or_else(|| catalog::tombstone_extension_id(module))
}

/// Returns `true` when an input event belongs to the `input.gamepad` module.
pub fn is_gamepad_event(event: &InputEvent) -> bool {
    matches!(
        event,
        InputEvent::Gamepad { .. } | InputEvent::GamepadRemoved { .. }
    )
}

/// Returns the current Unix time in seconds for snapshot capture and timers.
pub fn unix_now() -> Timestamp {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_secs())
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use rete_module::audit::{AuditEventKind, AuditEventValue};
    use rete_module::constraints::Constraints;
    use rete_module::decision::{ApprovalRequest, Approver, Decision, ParamsHash, PeerKeyHash};
    use std::sync::Mutex;

    fn enforcer() -> SessionModeEnforcer {
        SessionModeEnforcer::new()
    }

    fn all_support() -> ModeSupport {
        mode_support(true, true, true)
    }

    #[test]
    fn view_only_downgrade_gate_matches_m0_24_and_preserves_refusals() {
        let e = enforcer();
        assert_eq!(
            e.admit_wire(WireSessionMode::Desktop, true, all_support()),
            SessionAdmission::Open {
                effective_mode: ModuleSessionMode::ViewOnly,
                downgraded_from: Some(ModuleSessionMode::Desktop),
            }
        );
        assert_eq!(
            e.admit_wire(WireSessionMode::Desktop, false, all_support()),
            SessionAdmission::Open {
                effective_mode: ModuleSessionMode::Desktop,
                downgraded_from: None,
            }
        );
        for mode in [
            WireSessionMode::Terminal,
            WireSessionMode::Application,
            WireSessionMode::Extension(rete_proto::handshake::ExtensionResolution {
                width: 1280,
                height: 720,
            }),
        ] {
            assert!(matches!(
                e.admit_wire(mode, true, all_support()),
                SessionAdmission::Refused(_)
            ));
        }
        assert_eq!(
            e.admit_wire(WireSessionMode::ModuleStandalone, true, all_support()),
            SessionAdmission::Refused(SessionRefusal::ViewOnlyLocked)
        );
        assert_eq!(
            e.admit_wire(
                WireSessionMode::DeviceAction(rete_proto::handshake::DeviceAction::Restart),
                true,
                all_support()
            ),
            SessionAdmission::Refused(SessionRefusal::ViewOnlyLocked)
        );
        assert_eq!(
            SessionModeEnforcer::wire_refusal(
                SessionRefusal::ViewOnlyLocked,
                WireSessionMode::ModuleStandalone
            ),
            Some(rete_proto::handshake::Refusal::ModuleStandaloneUnavailable)
        );
        assert_eq!(
            SessionModeEnforcer::wire_refusal(
                SessionRefusal::ViewOnlyLocked,
                WireSessionMode::DeviceAction(rete_proto::handshake::DeviceAction::Restart)
            ),
            None
        );
    }

    #[test]
    fn desktop_terminal_ban_and_view_only_module_matrix_use_pure_gate() {
        let e = enforcer();
        assert_eq!(
            e.check_wire_module("terminal", WireSessionMode::Desktop, None),
            ModuleModeDecision::Deny {
                reason: ReasonCode::SessionModeForbidden
            }
        );
        assert!(e.module_allowed("terminal", WireSessionMode::Terminal, None));
        assert!(!e.module_allowed("terminal", WireSessionMode::ViewOnly, None));
        assert!(!e.module_allowed(
            "terminal",
            WireSessionMode::Extension(rete_proto::handshake::ExtensionResolution {
                width: 1280,
                height: 720,
            }),
            None
        ));
        assert!(e.module_allowed("media.audio", WireSessionMode::ViewOnly, None));
        assert!(e.module_allowed("session.direct", WireSessionMode::ViewOnly, None));
        assert!(e.module_allowed("media.mic", WireSessionMode::Desktop, None));
        assert!(e.module_allowed(
            "media.mic",
            WireSessionMode::Extension(rete_proto::handshake::ExtensionResolution {
                width: 1280,
                height: 720,
            }),
            None
        ));
        assert!(!e.module_allowed("media.mic", WireSessionMode::ViewOnly, None));
        assert!(!e.module_allowed("media.camera", WireSessionMode::ViewOnly, None));
        assert_eq!(
            effective_wire_mode(WireSessionMode::Desktop, true),
            WireSessionMode::ViewOnly
        );
        assert_eq!(
            effective_wire_mode(WireSessionMode::Terminal, false),
            WireSessionMode::Terminal
        );
    }

    fn approval(expires_at: Timestamp) -> ApprovalRequest {
        ApprovalRequest {
            approver: Approver::HostUser,
            module: ManifestModuleId::new("terminal"),
            peer: PeerKeyHash::zero(),
            params_hash: ParamsHash::zero(),
            expires_at,
        }
    }

    fn harness() -> (SnapshotSupervisor, Arc<Mutex<Vec<SnapshotAuditRecord>>>) {
        let records: Arc<Mutex<Vec<SnapshotAuditRecord>>> = Arc::default();
        let sink_records = records.clone();
        let sink: Arc<dyn SnapshotAuditSink> = Arc::new(move |record: SnapshotAuditRecord| {
            sink_records.lock().unwrap().push(record);
            Ok(())
        });
        (SnapshotSupervisor::new(7, Some(sink)), records)
    }

    fn allow() -> Decision {
        Decision::allow(Constraints::unconstrained())
    }

    fn assert_terminated(
        terminations: &[SubsessionTermination],
        module: &str,
        exception: SnapshotExceptionKind,
        reason: ReasonCode,
        event: AuditEventValue,
        kind: AuditEventKind,
        records: &Arc<Mutex<Vec<SnapshotAuditRecord>>>,
    ) {
        assert_eq!(terminations.len(), 1, "{terminations:?}");
        let termination = &terminations[0];
        assert_eq!(termination.key, ModuleKey::module(module));
        assert_eq!(termination.exception, exception);
        assert_eq!(termination.outcome.decision, Decision::deny(reason));
        assert!(termination.outcome.terminate_subsession);
        assert!(termination.outcome.audit_required);
        assert!(termination.outcome.core_session_continues);
        assert_eq!(termination.audit.session_id, 7);
        assert_eq!(termination.audit.module, module);
        assert_eq!(termination.audit.reason, reason);
        assert_eq!(termination.audit.event, event);
        assert_eq!(termination.audit.kind, kind);
        assert_eq!(termination.audit_error, None);
        assert_eq!(termination.refusal_reason, reason);
        assert_eq!(
            records.lock().unwrap().as_slice(),
            &[termination.audit.clone()]
        );
    }

    #[test]
    fn snapshot_exception_policy_immediate_deny_terminates_and_audits() {
        let (mut supervisor, records) = harness();
        supervisor.capture(ModuleKey::module("terminal"), allow(), 10);
        let terminations = supervisor.on_signal(&EnforcementSignal::PolicyDecision {
            session_id: Some(7),
            module: "terminal".to_owned(),
            decision: Decision::deny(ReasonCode::PolicyDenied),
            now: 20,
        });
        assert_terminated(
            &terminations,
            "terminal",
            SnapshotExceptionKind::PolicyImmediateDeny,
            ReasonCode::PolicyDenied,
            AuditEventValue::ModuleDenied,
            AuditEventKind::Module,
            &records,
        );
        assert!(!supervisor.is_active("terminal"));

        let other = EnforcementSignal::LocalRuntimeDisabled {
            session_id: Some(8),
            module: "terminal".to_owned(),
            now: 20,
        };
        assert!(supervisor.on_signal(&other).is_empty());
    }

    #[test]
    fn snapshot_exception_time_limited_expiry_terminates_and_audits() {
        let (mut supervisor, records) = harness();
        supervisor.capture(
            ModuleKey::module("terminal"),
            Decision::allow(Constraints::time_limited(100)),
            10,
        );
        assert!(supervisor.tick(99).is_empty());
        assert_eq!(supervisor.next_deadline(), Some(100));
        let terminations = supervisor.tick(100);
        assert_terminated(
            &terminations,
            "terminal",
            SnapshotExceptionKind::TimeLimitedExpired,
            ReasonCode::PolicyDenied,
            AuditEventValue::ModuleDenied,
            AuditEventKind::Module,
            &records,
        );
        assert!(!supervisor.is_active("terminal"));
    }

    #[test]
    fn snapshot_exception_approval_expiry_terminates_and_audits() {
        let (mut supervisor, records) = harness();
        supervisor.capture(
            ModuleKey::module("terminal"),
            Decision::pending(approval(200)),
            10,
        );
        assert!(supervisor.tick(199).is_empty());
        let terminations = supervisor.on_signal(&EnforcementSignal::ApprovalExpired {
            session_id: Some(7),
            module: "terminal".to_owned(),
            now: 150,
        });
        assert_terminated(
            &terminations,
            "terminal",
            SnapshotExceptionKind::ApprovalExpired,
            ReasonCode::ApprovalDenied,
            AuditEventValue::ModuleDenied,
            AuditEventKind::Approval,
            &records,
        );
        assert!(!supervisor.is_active("terminal"));
    }

    #[test]
    fn approval_expiry_spares_policy_allow_snapshots() {
        let (mut supervisor, records) = harness();
        supervisor.capture(ModuleKey::module("terminal"), allow(), 10);
        supervisor.capture(ModuleKey::module("media.mic"), allow(), 10);

        let terminations = supervisor.on_signal(&EnforcementSignal::ApprovalExpired {
            session_id: Some(7),
            module: "terminal".to_owned(),
            now: 20,
        });
        assert!(terminations.is_empty());
        assert!(supervisor.is_active("terminal"));
        assert!(supervisor.is_active("media.mic"));
        assert_eq!(supervisor.blocked_reason("terminal"), None);
        assert_eq!(supervisor.blocked_reason("media.mic"), None);
        assert_eq!(records.lock().unwrap().len(), 0);
    }

    #[test]
    fn approval_expiry_terminates_only_the_grant_bound_to_its_expiry() {
        let (mut supervisor, records) = harness();
        supervisor.capture(
            ModuleKey::new("terminal", 1),
            Decision::pending(approval(100)),
            10,
        );
        supervisor.capture(
            ModuleKey::new("terminal", 2),
            Decision::pending(approval(200)),
            10,
        );
        let terminations = supervisor.on_signal(&EnforcementSignal::PolicyDecision {
            session_id: Some(7),
            module: "terminal".to_owned(),
            decision: Decision::allow(Constraints::unconstrained()),
            now: 20,
        });
        assert!(terminations.is_empty());
        assert!(supervisor.is_active("terminal"));

        let terminations = supervisor.on_signal(&EnforcementSignal::ApprovalExpired {
            session_id: Some(7),
            module: "terminal".to_owned(),
            now: 100,
        });
        assert_eq!(terminations.len(), 1);
        assert_eq!(terminations[0].key, ModuleKey::new("terminal", 1));
        assert_eq!(
            terminations[0].exception,
            SnapshotExceptionKind::ApprovalExpired
        );
        assert_eq!(terminations[0].refusal_reason, ReasonCode::ApprovalDenied);
        assert!(supervisor.is_active("terminal"));
        assert_eq!(records.lock().unwrap().len(), 1);

        let terminations = supervisor.on_signal(&EnforcementSignal::ApprovalExpired {
            session_id: Some(7),
            module: "terminal".to_owned(),
            now: 199,
        });
        assert!(terminations.is_empty());
        let terminations = supervisor.on_signal(&EnforcementSignal::ApprovalExpired {
            session_id: Some(7),
            module: "terminal".to_owned(),
            now: 200,
        });
        assert_eq!(terminations.len(), 1);
        assert_eq!(terminations[0].key, ModuleKey::new("terminal", 2));
        assert_eq!(records.lock().unwrap().len(), 2);
        assert!(!supervisor.is_active("terminal"));
    }

    #[test]
    fn policy_allow_promotes_pending_snapshot_and_keeps_approval_expiry_semantics() {
        let (mut supervisor, records) = harness();
        supervisor.capture(
            ModuleKey::module("terminal"),
            Decision::pending_with_constraints(approval(140), Constraints::read_only()),
            10,
        );
        supervisor.capture(
            ModuleKey::module("media.mic"),
            Decision::pending(approval(200)),
            10,
        );

        let terminations = supervisor.on_signal(&EnforcementSignal::PolicyDecision {
            session_id: Some(7),
            module: "terminal".to_owned(),
            decision: Decision::allow(Constraints::time_limited(150)),
            now: 20,
        });
        assert!(terminations.is_empty());
        assert_eq!(
            supervisor.decision("terminal"),
            Some(&Decision::allow(
                Constraints::read_only().merge(Constraints::time_limited(150))
            ))
        );
        assert!(
            supervisor
                .constraints("terminal")
                .is_some_and(|c| c.read_only)
        );
        assert!(supervisor.decision("media.mic").unwrap().is_pending());
        assert_eq!(supervisor.next_deadline(), Some(150));

        // Approval expiry at the bound grant expiry terminates the promoted
        // active Allow snapshot.
        let terminations = supervisor.on_signal(&EnforcementSignal::ApprovalExpired {
            session_id: Some(7),
            module: "terminal".to_owned(),
            now: 140,
        });
        assert_terminated(
            &terminations,
            "terminal",
            SnapshotExceptionKind::ApprovalExpired,
            ReasonCode::ApprovalDenied,
            AuditEventValue::ModuleDenied,
            AuditEventKind::Approval,
            &records,
        );
        assert!(!supervisor.is_active("terminal"));
        assert!(supervisor.is_active("media.mic"));
        assert!(supervisor.decision("media.mic").unwrap().is_pending());
    }

    #[test]
    fn snapshot_exception_local_runtime_disabled_terminates_and_audits() {
        let (mut supervisor, records) = harness();
        supervisor.capture(ModuleKey::module("media.mic"), allow(), 10);
        let terminations = supervisor.on_signal(&EnforcementSignal::LocalRuntimeDisabled {
            session_id: None,
            module: "media.mic".to_owned(),
            now: 20,
        });
        assert_terminated(
            &terminations,
            "media.mic",
            SnapshotExceptionKind::LocalRuntimeDisabled,
            ReasonCode::DisabledLocal,
            AuditEventValue::ModuleDisabled,
            AuditEventKind::Module,
            &records,
        );
        assert!(!supervisor.is_active("media.mic"));
    }

    /// PRD-3 15.1: the legacy `remote_terminal` runtime toggle is a host local
    /// policy deny for terminal. Its refusal reason is `policy_denied`, while
    /// the frozen M0-07 snapshot exception audit reason stays `disabled_local`.
    #[test]
    fn terminal_local_runtime_disabled_refusal_reason_is_policy_denied() {
        let (mut supervisor, records) = harness();
        supervisor.capture(ModuleKey::module("terminal"), allow(), 10);
        let terminations = supervisor.on_signal(&EnforcementSignal::LocalRuntimeDisabled {
            session_id: None,
            module: "terminal".to_owned(),
            now: 20,
        });
        assert_eq!(terminations.len(), 1);
        let termination = &terminations[0];
        assert_eq!(termination.key, ModuleKey::module("terminal"));
        assert_eq!(
            termination.exception,
            SnapshotExceptionKind::LocalRuntimeDisabled
        );
        assert!(termination.outcome.terminate_subsession);
        assert!(termination.outcome.core_session_continues);
        assert_eq!(termination.outcome.audit_reason, ReasonCode::DisabledLocal);
        assert_eq!(termination.audit.reason, ReasonCode::DisabledLocal);
        assert_eq!(termination.audit_error, None);
        assert_eq!(termination.refusal_reason, ReasonCode::PolicyDenied);
        assert_eq!(
            supervisor.blocked_reason("terminal"),
            Some(ReasonCode::PolicyDenied)
        );
        assert_eq!(records.lock().unwrap().len(), 1);
        assert!(!supervisor.is_active("terminal"));
    }

    #[test]
    fn snapshot_audit_failure_is_reported_and_fails_closed_for_risky_module() {
        let failing: Arc<dyn SnapshotAuditSink> = Arc::new(|_record: SnapshotAuditRecord| {
            Err(SnapshotAuditError::new("audit disk full"))
        });
        let mut supervisor = SnapshotSupervisor::new(7, Some(failing));
        supervisor.capture(ModuleKey::module("terminal"), allow(), 10);
        let terminations = supervisor.local_runtime_disabled("terminal", 20);
        assert_eq!(terminations.len(), 1);
        let termination = &terminations[0];
        assert_eq!(
            termination.audit_error,
            Some(SnapshotAuditError::new("audit disk full"))
        );
        assert_eq!(termination.refusal_reason, ReasonCode::AuditUnavailable);
        assert_eq!(termination.outcome.audit_reason, ReasonCode::DisabledLocal);
        assert!(termination.outcome.terminate_subsession);
        assert!(termination.outcome.core_session_continues);
        assert_eq!(
            supervisor.blocked_reason("terminal"),
            Some(ReasonCode::AuditUnavailable)
        );

        let failing: Arc<dyn SnapshotAuditSink> = Arc::new(|_record: SnapshotAuditRecord| {
            Err(SnapshotAuditError::new("audit disk full"))
        });
        let mut supervisor = SnapshotSupervisor::new(7, Some(failing));
        supervisor.capture(ModuleKey::module("session.diagnostics"), allow(), 10);
        let terminations = supervisor.local_runtime_disabled("session.diagnostics", 20);
        assert_eq!(terminations.len(), 1);
        assert!(terminations[0].audit_error.is_some());
        assert_eq!(terminations[0].refusal_reason, ReasonCode::DisabledLocal);
        assert_eq!(
            supervisor.blocked_reason("session.diagnostics"),
            Some(ReasonCode::DisabledLocal)
        );
    }

    #[test]
    fn snapshot_new_session_audit_check_fails_closed_only_for_risky_modules() {
        struct Unavailable;
        impl SnapshotAuditSink for Unavailable {
            fn record(&self, _record: SnapshotAuditRecord) -> Result<(), SnapshotAuditError> {
                Ok(())
            }

            fn check_new_session(&self, module: &str) -> Result<(), SnapshotAuditError> {
                if rete_module::decision::is_risky(module) {
                    Err(SnapshotAuditError::new("audit storage unavailable"))
                } else {
                    Ok(())
                }
            }
        }
        let supervisor = SnapshotSupervisor::new(7, Some(Arc::new(Unavailable)));
        for module in rete_module::decision::RISKY_MODULES {
            assert_eq!(
                supervisor.check_new_session(module),
                Err(ReasonCode::AuditUnavailable),
                "{module} must fail closed"
            );
        }
        assert_eq!(supervisor.check_new_session("ui.branding"), Ok(()));

        // A supervisor without an audit sink keeps the adapter default.
        let no_audit = SnapshotSupervisor::new(7, None);
        assert_eq!(no_audit.check_new_session("terminal"), Ok(()));
    }

    #[test]
    fn snapshot_audit_record_carries_controller_peer_and_random_session_id() {
        let supervisor = SnapshotSupervisor::with_audit_identity(7, None, [0x11; 16], [0x22; 16]);
        let outcome = Snapshot::capture("terminal", allow(), 10)
            .evaluate_exception(SnapshotExceptionKind::PolicyImmediateDeny)
            .unwrap();
        let record = supervisor.audit_record("terminal", &outcome);
        assert_eq!(record.session_id, 7);
        assert_eq!(record.peer_device, [0x11; 16]);
        assert_eq!(record.session_audit_id, [0x22; 16]);

        let key = [0x5Au8; 32];
        let peer = peer_device_from_public_key(&key);
        let mut expected = [0u8; 16];
        use sha2::{Digest, Sha256};
        expected.copy_from_slice(&Sha256::digest(key)[..16]);
        assert_eq!(peer, expected);
    }

    #[test]
    fn snapshot_lagged_broadcast_fails_closed_for_active_snapshots() {
        let (mut supervisor, records) = harness();
        supervisor.capture(ModuleKey::module("media.mic"), allow(), 10);
        let terminations = supervisor.on_lagged(20);
        assert_terminated(
            &terminations,
            "media.mic",
            SnapshotExceptionKind::PolicyImmediateDeny,
            ReasonCode::PolicyDenied,
            AuditEventValue::ModuleDenied,
            AuditEventKind::Module,
            &records,
        );
        assert_eq!(
            supervisor.blocked_reason("media.mic"),
            Some(ReasonCode::PolicyDenied)
        );
        assert!(supervisor.tick(20).is_empty());
    }

    #[test]
    fn module_extension_id_includes_preserved_tombstone_assignments() {
        assert_eq!(module_extension_id("media.audio"), Some(1));
        assert_eq!(module_extension_id("terminal"), Some(12));
        assert_eq!(module_extension_id("session.host-mute"), Some(15));
    }

    #[test]
    fn gamepad_events_are_identified_for_module_filtering() {
        assert!(is_gamepad_event(&InputEvent::GamepadRemoved { pad: 0 }));
        assert!(is_gamepad_event(&InputEvent::Gamepad {
            pad: 0,
            buttons: 0,
            left_trigger: 0,
            right_trigger: 0,
            left_x: 0,
            left_y: 0,
            right_x: 0,
            right_y: 0,
        }));
        assert!(!is_gamepad_event(&InputEvent::ReleaseAll));
    }

    #[test]
    fn snapshot_constraints_and_blocked_state_follow_explicit_signals() {
        let (mut supervisor, records) = harness();
        supervisor.capture(
            ModuleKey::module("terminal"),
            Decision::allow(Constraints::read_only()),
            10,
        );
        assert!(supervisor.constraints("terminal").unwrap().read_only);
        assert!(supervisor.decision("terminal").unwrap().is_allow());
        let terminations = supervisor.on_signal(&EnforcementSignal::LocalRuntimeDisabled {
            session_id: Some(7),
            module: "terminal".to_owned(),
            now: 20,
        });
        assert_eq!(terminations.len(), 1);
        assert_eq!(
            supervisor.blocked_reason("terminal"),
            Some(ReasonCode::PolicyDenied)
        );
        assert!(records.lock().unwrap().len() == 1);
        assert!(
            supervisor
                .on_signal(&EnforcementSignal::LocalRuntimeEnabled {
                    session_id: Some(7),
                    module: "terminal".to_owned(),
                    now: 30,
                })
                .is_empty()
        );
        assert_eq!(supervisor.blocked_reason("terminal"), None);
        supervisor.capture(ModuleKey::module("terminal"), allow(), 40);
        let terminations =
            supervisor.policy_decision("terminal", &Decision::deny(ReasonCode::PolicyDenied), 50);
        assert_eq!(terminations.len(), 1);
        assert_eq!(
            supervisor.blocked_reason("terminal"),
            Some(ReasonCode::PolicyDenied)
        );
        assert!(
            supervisor
                .policy_decision("terminal", &allow(), 60)
                .is_empty()
        );
        assert_eq!(supervisor.blocked_reason("terminal"), None);
    }

    #[test]
    fn snapshot_exception_policy_ttl_expiry_terminates_risky_allow_and_audits() {
        let (mut supervisor, records) = harness();
        supervisor.capture(ModuleKey::module("terminal"), allow(), 10);
        assert!(
            supervisor
                .policy_stale(StalePolicyState::ExpiredWithinRetention, 20)
                .is_empty()
        );
        assert!(supervisor.is_active("terminal"));
        let terminations = supervisor.on_signal(&EnforcementSignal::PolicyStale {
            session_id: Some(7),
            state: StalePolicyState::RevocationStale,
            now: 30,
        });
        assert_terminated(
            &terminations,
            "terminal",
            SnapshotExceptionKind::PolicyTtlExpired,
            ReasonCode::PolicyDenied,
            AuditEventValue::ModuleDenied,
            AuditEventKind::Module,
            &records,
        );
        assert!(!supervisor.is_active("terminal"));

        // A non-risky module or a policy-constrained risky module is unaffected.
        let (mut supervisor, records) = harness();
        supervisor.capture(ModuleKey::module("session.diagnostics"), allow(), 10);
        assert!(
            supervisor
                .policy_stale(StalePolicyState::ExpiredBeyondRetention, 30)
                .is_empty()
        );
        assert!(records.lock().unwrap().is_empty());
        supervisor.capture(
            ModuleKey::module("terminal"),
            Decision::allow(Constraints::read_only()),
            10,
        );
        assert!(
            supervisor
                .policy_stale(StalePolicyState::ExpiredBeyondRetention, 30)
                .is_empty()
        );
        assert!(records.lock().unwrap().is_empty());
    }

    #[test]
    fn exclusive_arbiter_sequences_arrivals_refuses_busy_without_preemption_and_maps_busy_reason() {
        let arbiter = Arc::new(ExclusiveModuleArbiter::new());
        let first = arbiter.acquire("media.mic", 7).unwrap();
        assert_eq!(first.session_id(), 7);
        assert_eq!(first.arrival_seq(), 1);
        assert_eq!(arbiter.last_arrival_seq(), 1);
        assert_eq!(
            arbiter.holder("media.mic"),
            Some(ExclusiveHolder {
                session_id: 7,
                arrival_seq: 1,
            })
        );

        // A later arrival is refused with module_busy and never preempts the owner.
        assert_eq!(
            arbiter.acquire("media.mic", 8).unwrap_err(),
            ReasonCode::ModuleBusy
        );
        assert_eq!(arbiter.last_arrival_seq(), 2);
        assert_eq!(
            arbiter.holder("media.mic"),
            Some(ExclusiveHolder {
                session_id: 7,
                arrival_seq: 1,
            })
        );

        // Same-session re-acquisition references the existing grant.
        let again = arbiter.acquire("media.mic", 7).unwrap();
        assert_eq!(again.arrival_seq(), 3);
        assert_eq!(arbiter.holder("media.mic").unwrap().session_id, 7);
        drop(again);
        assert!(arbiter.holder("media.mic").is_some());

        // Releasing the lease lets the next arrival acquire with a newer sequence.
        drop(first);
        assert_eq!(arbiter.holder("media.mic"), None);
        let second = arbiter.acquire("media.mic", 8).unwrap();
        assert_eq!(second.session_id(), 8);
        assert_eq!(second.arrival_seq(), 4);

        // Shared modules do not conflict with Exclusive ones.
        let shared = arbiter.acquire("media.audio", 9).unwrap();
        assert_eq!(shared.session_id(), 9);
        assert_eq!(shared.arrival_seq(), 5);
        assert_eq!(arbiter.holder("media.audio"), None);

        assert_eq!(
            mic_state_refusal_reason(MicState::Busy),
            Some(ReasonCode::ModuleBusy)
        );
        assert_eq!(mic_state_refusal_reason(MicState::Ready), None);
        assert_eq!(mic_state_refusal_reason(MicState::Unsupported), None);
    }

    #[tokio::test]
    async fn exclusive_arrival_registration_orders_later_task_scheduling() {
        let arbiter = Arc::new(ExclusiveModuleArbiter::new());
        // Reader receives session A first (seq 1), then session B (seq 2).
        let a_seq = arbiter.note_arrival("media.mic", 7);
        let b_seq = arbiter.note_arrival("media.mic", 8);
        assert_eq!(a_seq, 1);
        assert_eq!(b_seq, 2);

        // Session B's dispatch task runs first, but waits for A's arrival.
        let b_arbiter = arbiter.clone();
        let b_wait = tokio::spawn(async move {
            b_arbiter.wait_turn("media.mic", 8, b_seq).await;
            b_arbiter.acquire_at("media.mic", 8, b_seq)
        });
        tokio::task::yield_now().await;
        assert!(!b_wait.is_finished());

        let a = arbiter.acquire_at("media.mic", 7, a_seq).unwrap();
        arbiter.resolve_arrival(a_seq);
        let b = b_wait.await.unwrap();
        assert_eq!(b.unwrap_err(), ReasonCode::ModuleBusy);
        assert_eq!(arbiter.holder("media.mic").unwrap().session_id, 7);
        assert_eq!(arbiter.holder("media.mic").unwrap().arrival_seq, 1);

        // After release, a later arrival acquires with a newer sequence.
        drop(a);
        let c_seq = arbiter.note_arrival("media.mic", 8);
        arbiter.wait_turn("media.mic", 8, c_seq).await;
        let c = arbiter.acquire_at("media.mic", 8, c_seq).unwrap();
        assert_eq!(c.session_id(), 8);
        assert_eq!(c.arrival_seq(), c_seq);
        arbiter.resolve_arrival(c_seq);
    }

    #[test]
    fn clipboard_files_session_mode_matrix_and_refusal_extension_id() {
        let e = enforcer();
        assert_eq!(module_extension_id("clipboard.files"), Some(11));
        for mode in [
            WireSessionMode::Desktop,
            WireSessionMode::Application,
            WireSessionMode::Extension(rete_proto::handshake::ExtensionResolution {
                width: 1280,
                height: 720,
            }),
        ] {
            assert!(
                e.module_allowed("clipboard.files", mode, None),
                "clipboard.files must be allowed in {mode:?}"
            );
        }
        for mode in [
            WireSessionMode::Terminal,
            WireSessionMode::ViewOnly,
            WireSessionMode::DeviceAction(rete_proto::handshake::DeviceAction::Shutdown),
            WireSessionMode::ModuleStandalone,
        ] {
            assert_eq!(
                e.check_wire_module("clipboard.files", mode, None),
                ModuleModeDecision::Deny {
                    reason: ReasonCode::SessionModeForbidden
                },
                "clipboard.files must be refused in {mode:?}"
            );
        }
    }

    #[test]
    fn clipboard_files_snapshot_exceptions_audit_without_risky_fail_closed() {
        let (mut supervisor, records) = harness();
        supervisor.capture(ModuleKey::module("clipboard.files"), allow(), 10);
        let terminations = supervisor.on_signal(&EnforcementSignal::PolicyDecision {
            session_id: Some(7),
            module: "clipboard.files".to_owned(),
            decision: Decision::deny(ReasonCode::PolicyDenied),
            now: 20,
        });
        assert_terminated(
            &terminations,
            "clipboard.files",
            SnapshotExceptionKind::PolicyImmediateDeny,
            ReasonCode::PolicyDenied,
            AuditEventValue::ModuleDenied,
            AuditEventKind::Module,
            &records,
        );
        assert!(!supervisor.is_active("clipboard.files"));

        let (mut supervisor, records) = harness();
        supervisor.capture(
            ModuleKey::module("clipboard.files"),
            Decision::allow(Constraints::time_limited(100)),
            10,
        );
        let terminations = supervisor.tick(100);
        assert_terminated(
            &terminations,
            "clipboard.files",
            SnapshotExceptionKind::TimeLimitedExpired,
            ReasonCode::PolicyDenied,
            AuditEventValue::ModuleDenied,
            AuditEventKind::Module,
            &records,
        );

        let (mut supervisor, records) = harness();
        let pending = ApprovalRequest {
            approver: Approver::HostUser,
            module: ManifestModuleId::new("clipboard.files"),
            peer: PeerKeyHash::zero(),
            params_hash: ParamsHash::zero(),
            expires_at: 200,
        };
        supervisor.capture(
            ModuleKey::module("clipboard.files"),
            Decision::pending(pending),
            10,
        );
        let terminations = supervisor.on_signal(&EnforcementSignal::ApprovalExpired {
            session_id: Some(7),
            module: "clipboard.files".to_owned(),
            now: 150,
        });
        assert_terminated(
            &terminations,
            "clipboard.files",
            SnapshotExceptionKind::ApprovalExpired,
            ReasonCode::ApprovalDenied,
            AuditEventValue::ModuleDenied,
            AuditEventKind::Approval,
            &records,
        );

        // clipboard.files is non-risky: an audit write failure is reported but
        // does not rewrite the refusal to audit_unavailable.
        let failing: Arc<dyn SnapshotAuditSink> = Arc::new(|_record: SnapshotAuditRecord| {
            Err(SnapshotAuditError::new("audit disk full"))
        });
        let mut supervisor = SnapshotSupervisor::new(7, Some(failing));
        supervisor.capture(ModuleKey::module("clipboard.files"), allow(), 10);
        let terminations = supervisor.local_runtime_disabled("clipboard.files", 20);
        assert_eq!(terminations.len(), 1);
        assert!(terminations[0].audit_error.is_some());
        assert_eq!(terminations[0].refusal_reason, ReasonCode::DisabledLocal);
        assert_eq!(
            supervisor.blocked_reason("clipboard.files"),
            Some(ReasonCode::DisabledLocal)
        );

        struct Unavailable;
        impl SnapshotAuditSink for Unavailable {
            fn record(&self, _record: SnapshotAuditRecord) -> Result<(), SnapshotAuditError> {
                Ok(())
            }
            fn check_new_session(&self, _module: &str) -> Result<(), SnapshotAuditError> {
                Err(SnapshotAuditError::new("audit storage unavailable"))
            }
        }
        let supervisor = SnapshotSupervisor::new(7, Some(Arc::new(Unavailable)));
        assert_eq!(supervisor.check_new_session("clipboard.files"), Ok(()));
        assert_eq!(
            supervisor.check_new_session("terminal"),
            Err(ReasonCode::AuditUnavailable)
        );
    }
}
