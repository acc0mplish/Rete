//! Host-facing M1 enforcement adapter.
//!
//! This module is the concrete seam between the verified M1 policy/approval
//! cores and the host session path:
//!
//! * [`HostM1`] owns the host's [`PolicyStore`] and the last verified module
//!   decisions. [`super::gate::DesktopGate`] uses [`HostM1::module_decision`]
//!   to freeze the initial snapshot for a session module instead of the
//!   default unconstrained allow.
//! * Verified policy decisions, policy freshness changes, approval denial or
//!   expiry, and grant release or expiry are published as existing
//!   [`EnforcementSignal`] values on the host [`EnforcementHub`] shared with
//!   the session path.
//! * Policy evaluation errors and grant-ledger failures fail closed to
//!   `policy_denied` and `approval_denied` respectively.
//! * [`HostM1`] owns the persistent single-use grant ledger opened on
//!   [`super::gate::DesktopGate`] startup beside the host audit log (using
//!   the frozen user-profile/system path rules). Opening or restoring a
//!   corrupt ledger fails closed; every grant decision fails closed to
//!   `approval_denied`.
//!
//! Operational intake boundary (M1): no production approval server, HTTP/RPC
//! transport, background polling loop or new wire encoding is introduced
//! here. The future policy-bundle feed and verified-approval feed call the
//! host methods exposed on [`super::gate::DesktopGate`] (or [`HostM1`]
//! directly): [`HostM1::receive_policy_bundle`] /
//! [`HostM1::receive_policy_bundle_intake`] for bundle receipts,
//! [`HostM1::apply_approval_outcome`] / [`HostM1::apply_approval_intake`] for
//! verified approval outcomes, [`HostM1::consume_grant`] for single-use grant
//! consumption, and [`HostM1::expire_tracked_grants`] /
//! [`HostM1::release_tracked_grant`] for expiry and release.
//!
//! The serializable intake DTOs (`*Intake`) originally backed the host Tauri
//! commands that exposed the same entry points. Those commands trust
//! caller-supplied organization pins, public keys, session ids, request ids
//! and timestamps, so they are fixture/debug-only: they compile only with the
//! default-off `m1-fixture-intake` Cargo feature in debug builds and outside
//! the controller/agent profiles. Production release IPC does not expose
//! them; trusted host/service callers use the in-process [`HostM1`] and
//! [`super::gate::DesktopGate`] methods directly.
//!
//! Fresh `Allowed` grant consumption applies the verified approval as an
//! `Allow` decision to the tracked module scope (retaining any pending
//! approval-time constraints) and publishes `PolicyDecision`. Session-scoped
//! cached state is bounded by [`HostM1::end_session`] (wired to host session
//! end), [`HostM1::end_all_sessions`] and the periodic expiry sweep
//! [`HostM1::prune`] / [`HostM1::expire_tracked_grants`].

use std::collections::BTreeMap;
use std::fmt;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};

use rete_approval::{
    ApprovalGrantBinding, ApprovalGrantOutcome, AuditError, CancelVerdict, Ed25519Crypto,
    GrantLedger, RemoteApprovalOutcome, cancel_approval_grant, consume_approval_grant,
};
use rete_link::enforcement::{EnforcementHub, EnforcementSignal};
use rete_module::constraints::{Constraints, Timestamp};
use rete_module::decision::{
    AuditAvailability, Decision, EntitlementState, StalePolicyState, is_risky,
};
use rete_module::identity::{
    AdminApprovalChannel, DeviceId, GroupId, IdentityCrypto, OrgId, OrgPin, PublicKey,
    pin_org_key_from_admin_channel,
};
use rete_module::policy::{
    ImmediateDenyEnforcer, LocalPolicyAction, PolicyEnforcementRequest,
    PolicyError, PolicyEvaluationRequest, PolicyKillDirective, PolicyStore, PolicyVerifyContext,
    ReceiveOutcome, RevocationInput,
};
use rete_module::reason::ReasonCode;
use serde::{Deserialize, Serialize};
use tracing::warn;

use super::lifecycle::LifecycleDispatcher;

mod lock_on_end;

/// Host-wide M1 enforcement handle shared by the desktop gate and sessions.
///
/// The handle keeps verified module decisions for future snapshots, owns the
/// persistent grant ledger, and publishes live [`EnforcementSignal`] updates
/// on the host hub. All methods take explicit timestamps so fixture-based
/// tests stay deterministic and the host decides which clock to use.
pub struct HostM1 {
    hub: Arc<EnforcementHub>,
    lifecycle: Arc<LifecycleDispatcher>,
    state: Mutex<M1State>,
    ledger: Result<GrantLedger, String>,
}

#[derive(Default)]
struct M1State {
    policy: PolicyStore,
    lock_on_end_revoked: bool,
    decisions: BTreeMap<DecisionKey, DecisionEntry>,
    stale: BTreeMap<Option<u64>, StaleEntry>,
    grants: BTreeMap<[u8; 16], TrackedGrant>,
    evaluation: Option<PolicyEvaluationContext>,
    session_peers: BTreeMap<u64, DeviceId>,
    next_seq: u64,
}

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
struct DecisionKey {
    session_id: Option<u64>,
    module: String,
}

/// One cached decision with the instant and monotonic sequence that produced
/// it. Timestamps order out-of-order evaluations; the sequence breaks ties
/// and keeps later local transitions (for example Pending -> Allow) newer
/// than derived stored-policy decisions.
#[derive(Clone, Debug)]
struct DecisionEntry {
    decision: Decision,
    at: Timestamp,
    seq: u64,
}

/// Freshness state propagated for a host-wide (`None`) or session scope.
#[derive(Clone, Debug)]
struct StaleEntry {
    state: StalePolicyState,
    at: Timestamp,
    seq: u64,
}

/// Evaluation inputs retained from the last accepted verified policy bundle
/// so future snapshots are judged from stored policy instead of defaulting to
/// an unconstrained allow.
#[derive(Clone, Debug)]
struct PolicyEvaluationContext {
    at: Timestamp,
    device_id: DeviceId,
    local_policy: LocalPolicyAction,
    peer_id: Option<DeviceId>,
    revocation: RevocationInput,
    audit: AuditAvailability,
    entitlement: EntitlementState,
    seq: u64,
}

#[derive(Clone)]
struct DecisionCandidate {
    decision: Decision,
    at: Timestamp,
    seq: u64,
}

fn stale_blocked_decision(stale: &StaleEntry, module: &str, decision: Decision) -> Decision {
    if stale.state.blocks_risky_allow()
        && is_risky(module)
        && matches!(
            &decision,
            Decision::Allow { constraints } if !constraints.has_policy_limit()
        )
    {
        Decision::deny(ReasonCode::PolicyDenied)
    } else {
        decision
    }
}

#[derive(Clone, Debug)]
struct TrackedGrant {
    session_id: Option<u64>,
    binding: ApprovalGrantBinding,
    consumed: bool,
}

impl M1State {
    fn next_sequence(&mut self) -> u64 {
        self.next_seq = self.next_seq.saturating_add(1);
        self.next_seq
    }

    fn consider_decision(best: &mut DecisionCandidate, candidate: DecisionCandidate) {
        let wins = if candidate.at != best.at {
            candidate.at > best.at
        } else if candidate.decision.is_deny() != best.decision.is_deny() {
            // Deny precedence wins timestamp ties across scopes.
            candidate.decision.is_deny()
        } else {
            candidate.seq > best.seq
        };
        if wins {
            *best = candidate;
        }
    }

    fn record_decision(
        &mut self,
        session_id: Option<u64>,
        module: &str,
        decision: Decision,
        at: Timestamp,
    ) -> bool {
        let key = DecisionKey {
            session_id,
            module: module.to_owned(),
        };
        if let Some(existing) = self.decisions.get(&key) {
            // An out-of-order evaluation must not overwrite a newer decision.
            if at < existing.at {
                return false;
            }
            // At the same instant deny keeps precedence over non-deny writes.
            if at == existing.at && existing.decision.is_deny() && !decision.is_deny() {
                return false;
            }
        }
        let seq = self.next_sequence();
        self.decisions
            .insert(key, DecisionEntry { decision, at, seq });
        true
    }

    fn effective_stale(&self, session_id: Option<u64>) -> StaleEntry {
        let mut best = StaleEntry {
            state: StalePolicyState::Fresh,
            at: 0,
            seq: 0,
        };
        let mut consider = |candidate: &StaleEntry| {
            let wins = if candidate.at != best.at {
                candidate.at > best.at
            } else if candidate.state.blocks_risky_allow() != best.state.blocks_risky_allow() {
                candidate.state.blocks_risky_allow()
            } else {
                candidate.seq > best.seq
            };
            if wins {
                best = candidate.clone();
            }
        };
        if let Some(entry) = self.stale.get(&None) {
            consider(entry);
        }
        if let Some(session_id) = session_id
            && let Some(entry) = self.stale.get(&Some(session_id))
        {
            consider(entry);
        }
        best
    }

    /// Resolves the controller peer for a session-scoped evaluation.
    ///
    /// The authenticated admission recorded for `session_id` is authoritative;
    /// the bundle intake's `peer_id` is only used for host-wide (`None`)
    /// scopes or when an explicit evaluation request supplies it and no
    /// admission was recorded for the session.
    fn evaluation_peer(
        &self,
        session_id: Option<u64>,
        supplied: Option<DeviceId>,
    ) -> Option<DeviceId> {
        session_id
            .and_then(|session_id| self.session_peers.get(&session_id).copied())
            .or(supplied)
    }

    fn derived_peer(
        &self,
        session_id: Option<u64>,
        host_peer: Option<DeviceId>,
    ) -> Option<DeviceId> {
        match session_id {
            Some(session_id) => self.session_peers.get(&session_id).copied(),
            None => host_peer,
        }
    }

    fn derived_decision(
        &self,
        session_id: Option<u64>,
        module: &str,
        stale_at: Timestamp,
    ) -> Option<DecisionCandidate> {
        let context = self.evaluation.as_ref()?;
        let request = context.next_session_request(
            module,
            stale_at,
            self.derived_peer(session_id, context.peer_id),
        );
        let decision = match self.policy.evaluate(&request) {
            Ok(evaluated) => evaluated.evaluation.decision,
            Err(error) => {
                warn!(
                    module,
                    %error,
                    "stored policy evaluation failed; failing closed to policy_denied"
                );
                Decision::deny(ReasonCode::PolicyDenied)
            }
        };
        Some(DecisionCandidate {
            decision,
            at: context.at,
            seq: context.seq,
        })
    }

    /// Resolves the effective decision for a session or host-wide target.
    ///
    /// The latest timestamp wins across the session-scoped, host-wide and
    /// verified stored-policy sources, with deny precedence on timestamp ties.
    /// Freshness is a state filter rather than a timestamped event: while
    /// stale policy blocks risky allows, an unconstrained risky `Allow` is
    /// denied regardless of whether it was recorded after the stale instant.
    fn effective_decision(&self, session_id: Option<u64>, module: &str) -> Decision {
        let stale = self.effective_stale(session_id);
        let mut best = DecisionCandidate {
            decision: Decision::allow(Constraints::unconstrained()),
            at: 0,
            seq: 0,
        };
        if let Some(entry) = self.decisions.get(&DecisionKey {
            session_id: None,
            module: module.to_owned(),
        }) {
            Self::consider_decision(
                &mut best,
                DecisionCandidate {
                    decision: entry.decision.clone(),
                    at: entry.at,
                    seq: entry.seq,
                },
            );
        }
        if let Some(session_id) = session_id
            && let Some(entry) = self.decisions.get(&DecisionKey {
                session_id: Some(session_id),
                module: module.to_owned(),
            })
        {
            Self::consider_decision(
                &mut best,
                DecisionCandidate {
                    decision: entry.decision.clone(),
                    at: entry.at,
                    seq: entry.seq,
                },
            );
        }
        if let Some(derived) = self.derived_decision(session_id, module, stale.at) {
            Self::consider_decision(&mut best, derived);
        }
        stale_blocked_decision(&stale, module, best.decision)
    }

    fn record_effective_decision(
        &mut self,
        session_id: Option<u64>,
        module: &str,
        decision: Decision,
        now: Timestamp,
    ) -> Option<DecisionBroadcast> {
        let previous = self.effective_decision(session_id, module);
        if !self.record_decision(session_id, module, decision, now) {
            return None;
        }
        let effective = self.effective_decision(session_id, module);
        let dispatch_policy_deny = effective.deny_reason() == Some(ReasonCode::PolicyDenied)
            && previous.deny_reason() != Some(ReasonCode::PolicyDenied);
        Some(DecisionBroadcast {
            session_id,
            module: module.to_owned(),
            decision: effective,
            now,
            dispatch_policy_deny,
        })
    }
}

/// Resolved effective decision ready to publish after releasing the state lock.
struct DecisionBroadcast {
    session_id: Option<u64>,
    module: String,
    decision: Decision,
    now: Timestamp,
    dispatch_policy_deny: bool,
}

/// Error returned by host M1 operations whose failure was mapped to a
/// fail-closed decision and signal before propagating.
#[derive(Debug)]
pub enum HostM1Error {
    /// Stored-policy evaluation failed; the module was failed closed to
    /// `policy_denied`.
    Policy(PolicyError),
    /// Grant ledger operation failed; affected modules were failed closed to
    /// `approval_denied`.
    Grant(AuditError),
    /// The persistent host grant ledger could not be opened, restored or
    /// accessed; grant decisions fail closed to `approval_denied`.
    LedgerUnavailable(String),
    /// Host intake fields could not be assembled into a verification context.
    Intake(String),
}

impl fmt::Display for HostM1Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Policy(error) => write!(f, "policy evaluation failed: {error}"),
            Self::Grant(error) => write!(f, "grant ledger operation failed: {error}"),
            Self::LedgerUnavailable(error) => {
                write!(f, "host grant ledger unavailable: {error}")
            }
            Self::Intake(error) => write!(f, "invalid host M1 intake: {error}"),
        }
    }
}

impl std::error::Error for HostM1Error {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Policy(error) => Some(error),
            Self::Grant(error) => Some(error),
            Self::LedgerUnavailable(_) | Self::Intake(_) => None,
        }
    }
}

impl From<PolicyError> for HostM1Error {
    fn from(error: PolicyError) -> Self {
        Self::Policy(error)
    }
}

impl From<AuditError> for HostM1Error {
    fn from(error: AuditError) -> Self {
        Self::Grant(error)
    }
}

/// Counts removed by a session-scoped host M1 cleanup sweep.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct SessionCleanupReport {
    /// Session-scoped cached decisions removed.
    pub decisions: usize,
    /// Session-scoped stale-policy entries removed.
    pub stale: usize,
    /// Tracked grants bound to the session removed.
    pub grants: usize,
}

impl SessionCleanupReport {
    /// Total number of cached entries removed.
    pub fn total(&self) -> usize {
        self.decisions + self.stale + self.grants
    }
}

/// Outcome of expiring tracked grants.
#[derive(Debug, Default)]
pub struct GrantExpiryReport {
    /// Request identifiers whose tracked approval expired and were failed
    /// closed.
    pub expired: Vec<[u8; 16]>,
    /// Failures to record the cancellation in the grant ledger. Every
    /// affected module was still failed closed.
    pub ledger_errors: Vec<HostM1Error>,
}

/// Revocation state carried by a host policy-bundle intake.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct RevocationIntake {
    /// Last successful revocation-list synchronization time.
    #[serde(default)]
    pub synced_at: Option<u64>,
    /// Revoked bundle issuer key IDs.
    #[serde(default)]
    pub revoked_issuers: Vec<[u8; 16]>,
    /// Revoked local device key IDs.
    #[serde(default)]
    pub revoked_device_keys: Vec<[u8; 16]>,
}

/// Product entitlement state carried by a host policy-bundle intake.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EntitlementIntake {
    /// Token is valid (`ui.branding` only).
    #[default]
    Valid,
    /// Token is absent or does not match.
    Absent,
    /// Token was valid but expired.
    Expired,
}

impl From<EntitlementIntake> for EntitlementState {
    fn from(value: EntitlementIntake) -> Self {
        match value {
            EntitlementIntake::Valid => Self::Valid,
            EntitlementIntake::Absent => Self::Absent,
            EntitlementIntake::Expired => Self::Expired,
        }
    }
}

/// Host local policy input carried by a policy-bundle intake.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LocalPolicyIntake {
    /// Host local policy allows the module.
    #[default]
    Allow,
    /// Host local policy denies the module.
    Deny,
}

impl From<LocalPolicyIntake> for LocalPolicyAction {
    fn from(value: LocalPolicyIntake) -> Self {
        match value {
            LocalPolicyIntake::Allow => Self::Allow,
            LocalPolicyIntake::Deny => Self::Deny,
        }
    }
}

fn default_true() -> bool {
    true
}

/// Host intake for one frozen-format policy bundle receipt.
///
/// The organization identity and pinned organization key represent the host's
/// configured verification context. Until organization onboarding exists in
/// M1, the fixture-boundary feed supplies them explicitly rather than
/// inventing a configuration or server protocol.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct PolicyBundleIntake {
    /// Receipt instant in Unix seconds.
    pub now: Timestamp,
    /// Target session identifier; `None` applies to host-wide decisions.
    #[serde(default)]
    pub session_id: Option<u64>,
    /// Local registered organization identifier.
    pub org_id: [u8; 16],
    /// Local device identifier.
    pub device_id: [u8; 16],
    /// Organization-signed group memberships of the device.
    #[serde(default)]
    pub groups: Vec<[u8; 16]>,
    /// Organization identifier bound to the pinned key.
    pub pin_org_id: [u8; 16],
    /// Explicitly approved pinned organization public key.
    pub pin_public_key: [u8; 32],
    /// Frozen canonical CBOR policy bundle bytes.
    pub payload: Vec<u8>,
    /// Running module names checked for immediate deny directives.
    #[serde(default)]
    pub running_modules: Vec<String>,
    /// Host local policy action.
    #[serde(default)]
    pub local_policy: LocalPolicyIntake,
    /// Registered controller device ID, if any.
    #[serde(default)]
    pub peer_id: Option<[u8; 16]>,
    /// Revocation input used for bundle verification and evaluation.
    #[serde(default)]
    pub revocation: RevocationIntake,
    /// Local audit log availability input.
    #[serde(default = "default_true")]
    pub audit_available: bool,
    /// Product entitlement input.
    #[serde(default)]
    pub entitlement: EntitlementIntake,
}

/// Serializable receipt result of a policy bundle intake.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct PolicyBundleReceipt {
    /// Whether the bundle verified and consumed its audience version.
    pub accepted: bool,
    /// Rejection detail when the bundle was rejected.
    #[serde(default)]
    pub rejection: Option<String>,
}

impl From<ReceiveOutcome> for PolicyBundleReceipt {
    fn from(outcome: ReceiveOutcome) -> Self {
        match outcome {
            ReceiveOutcome::Accepted(_) => Self {
                accepted: true,
                rejection: None,
            },
            ReceiveOutcome::Rejected(rejection) => Self {
                accepted: false,
                rejection: Some(rejection.to_string()),
            },
        }
    }
}

/// Serializable grant binding carried by host approval intake.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct GrantBindingIntake {
    /// Approval request identifier.
    pub request_id: [u8; 16],
    /// Organization identifier.
    pub org_id: [u8; 16],
    /// Host-generated session nonce.
    pub session_nonce: [u8; 16],
    /// Module bound into the ledger record.
    pub module: String,
    /// Parameter-map hash.
    pub params_hash: [u8; 32],
    /// Peer key hash.
    pub peer_key_hash: [u8; 32],
    /// Approval expiry instant in Unix seconds.
    pub expires_at: u64,
}

impl From<GrantBindingIntake> for ApprovalGrantBinding {
    fn from(value: GrantBindingIntake) -> Self {
        Self {
            request_id: value.request_id,
            org_id: value.org_id,
            session_nonce: value.session_nonce,
            module: value.module,
            params_hash: value.params_hash,
            peer_key_hash: value.peer_key_hash,
            expires_at: value.expires_at,
        }
    }
}

impl From<ApprovalGrantBinding> for GrantBindingIntake {
    fn from(value: ApprovalGrantBinding) -> Self {
        Self {
            request_id: value.request_id,
            org_id: value.org_id,
            session_nonce: value.session_nonce,
            module: value.module,
            params_hash: value.params_hash,
            peer_key_hash: value.peer_key_hash,
            expires_at: value.expires_at,
        }
    }
}

impl From<&ApprovalGrantBinding> for GrantBindingIntake {
    fn from(value: &ApprovalGrantBinding) -> Self {
        Self {
            request_id: value.request_id,
            org_id: value.org_id,
            session_nonce: value.session_nonce,
            module: value.module.clone(),
            params_hash: value.params_hash,
            peer_key_hash: value.peer_key_hash,
            expires_at: value.expires_at,
        }
    }
}

/// Host intake for an approval outcome already verified by the
/// `rete_approval` feed.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "outcome", rename_all = "snake_case")]
pub enum ApprovalOutcomeIntake {
    /// Verified approval with the grant binding to track for consumption.
    Approved {
        /// Target session identifier.
        session_id: Option<u64>,
        /// Grant binding produced by the verified approval.
        grant: GrantBindingIntake,
        /// Outcome observation instant in Unix seconds.
        now: Timestamp,
    },
    /// Verified approval denial.
    Denied {
        /// Target session identifier.
        session_id: Option<u64>,
        /// Module whose pending approval was denied.
        module: String,
        /// Outcome observation instant in Unix seconds.
        now: Timestamp,
    },
    /// Approval timeout or grant expiry.
    TimedOut {
        /// Target session identifier.
        session_id: Option<u64>,
        /// Module whose pending approval expired.
        module: String,
        /// Outcome observation instant in Unix seconds.
        now: Timestamp,
    },
}

/// Serializable summary of a host grant expiry sweep.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct GrantExpiryView {
    /// Request identifiers whose tracked approval expired.
    pub expired: Vec<[u8; 16]>,
    /// Grant ledger failure details for expired entries.
    pub ledger_errors: Vec<String>,
}

impl From<GrantExpiryReport> for GrantExpiryView {
    fn from(report: GrantExpiryReport) -> Self {
        Self {
            expired: report.expired,
            ledger_errors: report
                .ledger_errors
                .iter()
                .map(ToString::to_string)
                .collect(),
        }
    }
}

/// Serializable verdict of releasing a tracked grant.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "verdict", rename_all = "snake_case")]
pub enum GrantReleaseView {
    /// Cancellation was recorded before consumption.
    Cancelled {
        /// Cancellation timestamp.
        cancelled_at: u64,
    },
    /// Cancellation had already been recorded.
    AlreadyCancelled {
        /// Original cancellation timestamp.
        cancelled_at: u64,
    },
    /// The grant was already consumed, so cancellation does not override it.
    AlreadyConsumed {
        /// Consumption timestamp.
        consumed_at: u64,
    },
}

impl From<CancelVerdict> for GrantReleaseView {
    fn from(verdict: CancelVerdict) -> Self {
        match verdict {
            CancelVerdict::Cancelled { cancelled_at } => Self::Cancelled { cancelled_at },
            CancelVerdict::AlreadyCancelled { cancelled_at } => {
                Self::AlreadyCancelled { cancelled_at }
            }
            CancelVerdict::AlreadyConsumed { consumed_at } => Self::AlreadyConsumed { consumed_at },
        }
    }
}

/// Serializable verdict of consuming an approved grant.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "outcome", rename_all = "snake_case")]
pub enum GrantConsumeView {
    /// This call consumed the grant; the module may start.
    Allowed {
        /// Consumption timestamp.
        consumed_at: u64,
    },
    /// The grant had already been consumed with the same binding.
    AlreadyConsumed {
        /// Original consumption timestamp.
        consumed_at: u64,
    },
    /// Cancellation arrived before consumption and won.
    Cancelled {
        /// Cancellation timestamp.
        cancelled_at: u64,
    },
    /// Another request with the same ID carried a different binding.
    BindingMismatch,
    /// The grant expiry instant was reached.
    Expired {
        /// Approval expiry instant.
        expires_at: u64,
    },
}

impl From<ApprovalGrantOutcome> for GrantConsumeView {
    fn from(outcome: ApprovalGrantOutcome) -> Self {
        match outcome {
            ApprovalGrantOutcome::Allowed { consumed_at } => Self::Allowed { consumed_at },
            ApprovalGrantOutcome::AlreadyConsumed { consumed_at } => {
                Self::AlreadyConsumed { consumed_at }
            }
            ApprovalGrantOutcome::Cancelled { cancelled_at } => Self::Cancelled { cancelled_at },
            ApprovalGrantOutcome::BindingMismatch => Self::BindingMismatch,
            ApprovalGrantOutcome::Expired { expires_at } => Self::Expired { expires_at },
        }
    }
}

/// Enforcer adapter that collects immediate deny directives from
/// [`PolicyStore::receive_and_enforce`] for publication after the store
/// update completes.
#[derive(Default)]
struct SignalDenyEnforcer {
    directives: Vec<PolicyKillDirective>,
}

impl ImmediateDenyEnforcer for SignalDenyEnforcer {
    fn terminate_module_subsession(&mut self, directive: &PolicyKillDirective) {
        self.directives.push(directive.clone());
    }
}

struct PinnedOrgChannel {
    org_id: OrgId,
    public_key: PublicKey,
}

impl AdminApprovalChannel for PinnedOrgChannel {
    fn approved_org_key(&self) -> Option<(OrgId, PublicKey)> {
        Some((self.org_id, self.public_key))
    }
}

fn pin_host_org_key(org_id: [u8; 16], public_key: [u8; 32]) -> Result<OrgPin, HostM1Error> {
    pin_org_key_from_admin_channel(
        &Ed25519Crypto,
        &PinnedOrgChannel {
            org_id: OrgId::from_bytes(org_id),
            public_key: PublicKey::from_bytes(public_key),
        },
    )
    .map_err(|error| HostM1Error::Intake(format!("organization pin rejected: {error:?}")))
}

impl HostM1 {
    /// Creates an M1 host adapter publishing signals on `hub` without a
    /// grant ledger.
    ///
    /// Policy-only fixtures can use this constructor; approval and grant
    /// operations fail closed until a ledger is attached with
    /// [`Self::with_ledger`] or [`Self::open_ledger`].
    pub fn new(hub: Arc<EnforcementHub>) -> Self {
        Self::with_ledger_result_and_lifecycle(
            hub,
            Err(AuditError::Path(
                "no host grant ledger was opened".to_owned(),
            )),
            super::lifecycle::host(),
        )
    }

    /// Creates an M1 host adapter with an explicit lifecycle dispatcher so
    /// tests can observe `OnPolicyDeny` invocations from fixture manifests.
    pub(crate) fn with_lifecycle(
        hub: Arc<EnforcementHub>,
        lifecycle: Arc<LifecycleDispatcher>,
    ) -> Self {
        Self::with_ledger_result_and_lifecycle(
            hub,
            Err(AuditError::Path(
                "no host grant ledger was opened".to_owned(),
            )),
            lifecycle,
        )
    }

    /// Creates an M1 host adapter around an already opened grant ledger.
    pub fn with_ledger(hub: Arc<EnforcementHub>, ledger: GrantLedger) -> Self {
        Self::with_ledger_result(hub, Ok(ledger))
    }

    /// Creates an M1 host adapter from a grant ledger open result.
    ///
    /// When opening or restoring the ledger failed, the error is retained so
    /// every subsequent grant decision fails closed to `approval_denied`.
    pub fn with_ledger_result(
        hub: Arc<EnforcementHub>,
        ledger: Result<GrantLedger, AuditError>,
    ) -> Self {
        Self::with_ledger_result_and_lifecycle(hub, ledger, super::lifecycle::host())
    }

    /// Combined constructor used by the desktop gate: persistent grant ledger
    /// plus the host lifecycle dispatcher.
    pub(crate) fn with_ledger_result_and_lifecycle(
        hub: Arc<EnforcementHub>,
        ledger: Result<GrantLedger, AuditError>,
        lifecycle: Arc<LifecycleDispatcher>,
    ) -> Self {
        let ledger = ledger.map_err(|error| {
            warn!(%error, "host grant ledger unavailable; approval grants fail closed");
            error.to_string()
        });
        Self {
            hub,
            lifecycle,
            state: Mutex::new(M1State::default()),
            ledger,
        }
    }

    /// Opens and restores the persistent grant ledger beside `audit_log_path`.
    ///
    /// The ledger is parsed once at startup so corrupt or truncated ledger
    /// records fail closed before any approval outcome is accepted.
    pub fn open_ledger(hub: Arc<EnforcementHub>, audit_log_path: impl Into<PathBuf>) -> Self {
        let audit_log_path = audit_log_path.into();
        let ledger = Self::open_and_validate_ledger(&audit_log_path);
        Self::with_ledger_result(hub, ledger)
    }

    fn open_and_validate_ledger(audit_log_path: &Path) -> Result<GrantLedger, AuditError> {
        let ledger = GrantLedger::open(audit_log_path)?;
        // Force a full parse of the restored ledger file. The all-zero request
        // id is the broadcast-cancel sentinel and is never a stored approval.
        ledger.status(&[0u8; 16])?;
        Ok(ledger)
    }

    /// Returns the host grant ledger, if opening it succeeded.
    pub fn ledger(&self) -> Result<&GrantLedger, HostM1Error> {
        self.ledger
            .as_ref()
            .map_err(|message| HostM1Error::LedgerUnavailable(message.clone()))
    }

    /// Returns whether the host grant ledger is available.
    pub fn ledger_available(&self) -> bool {
        self.ledger.is_ok()
    }

    fn ledger_unavailable_error(&self) -> HostM1Error {
        match self.ledger() {
            Ok(_) => HostM1Error::LedgerUnavailable("grant ledger is available".to_owned()),
            Err(error) => error,
        }
    }

    fn state(&self) -> MutexGuard<'_, M1State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }
    pub(super) fn lock_on_end_rule(&self) -> Option<crate::status::LockOnEndRule> {
        lock_on_end::project(self)
    }

    pub(super) fn policy_sequence(&self) -> u64 {
        self.state().next_seq
    }
    /// Bind the authenticated peer for session policy.
    pub fn register_session_peer(&self, session_id: u64, peer: DeviceId) {
        self.state().session_peers.insert(session_id, peer);
    }

    /// Returns the effective verified decision for a session module snapshot.
    ///
    /// Session-scoped and host-wide decisions are ordered by timestamp with
    /// deny precedence on ties, so a newer host-wide deny is never masked by
    /// an older session-scoped allow. When no explicit decision is newer, the
    /// last accepted verified policy bundle and its stale state determine the
    /// decision using the session's authenticated controller peer; with no
    /// verified policy the pre-policy unconstrained allow is preserved.
    pub fn module_decision(&self, session_id: u64, module: &str) -> Decision {
        self.state().effective_decision(Some(session_id), module)
    }

    fn publish_decision(&self, broadcast: DecisionBroadcast) {
        self.hub.send(EnforcementSignal::PolicyDecision {
            session_id: broadcast.session_id,
            module: broadcast.module.clone(),
            decision: broadcast.decision,
            now: broadcast.now,
        });
        if broadcast.dispatch_policy_deny {
            let _ = self.lifecycle.dispatch_policy_deny(&broadcast.module);
        }
    }

    /// Applies an already-verified policy (or policy-derived) decision.
    ///
    /// The decision becomes the initial snapshot decision for matching future
    /// sessions and the effective resolved decision for the scope is published
    /// to active sessions on the shared hub. An out-of-order evaluation older
    /// than the cached decision is ignored so it cannot overwrite newer state.
    /// A `Deny(policy_denied)` terminates an active snapshot immediately
    /// through the existing snapshot exception contract and dispatches
    /// `OnPolicyDeny` once when the effective decision transitions to policy
    /// denial for the module.
    pub fn apply_policy_decision(
        &self,
        session_id: Option<u64>,
        module: &str,
        decision: Decision,
        now: Timestamp,
    ) {
        let broadcast = {
            let mut state = self.state();
            state.record_effective_decision(session_id, module, decision, now)
        };
        if let Some(broadcast) = broadcast {
            self.publish_decision(broadcast);
        }
    }

    /// Propagates a policy bundle TTL or revocation-list freshness change.
    ///
    /// The freshness state is retained per scope so future snapshot decisions
    /// fail closed for risky unconstrained allows even when no running module
    /// directive was emitted. Older stale updates for the same scope are
    /// ignored and not broadcast, and broadcasts are ordered with the state
    /// commit so supervisors never observe a superseded transition last.
    pub fn propagate_policy_stale(
        &self,
        session_id: Option<u64>,
        state: StalePolicyState,
        now: Timestamp,
    ) {
        let mut guard = self.state();
        if let Some(existing) = guard.stale.get(&session_id)
            && now < existing.at
        {
            return;
        }
        let seq = guard.next_sequence();
        guard.stale.insert(
            session_id,
            StaleEntry {
                state,
                at: now,
                seq,
            },
        );
        self.hub.send(EnforcementSignal::PolicyStale {
            session_id,
            state,
            now,
        });
    }

    /// Evaluates one module against the stored verified policy bundles and
    /// applies the result.
    ///
    /// An evaluation error is mapped to a fail-closed
    /// `Deny(policy_denied)` decision, which is applied before returning the
    /// error.
    pub fn evaluate_policy_decision(
        &self,
        session_id: Option<u64>,
        request: &PolicyEvaluationRequest<'_>,
    ) -> Result<Decision, HostM1Error> {
        let (result, stale) = {
            let state = self.state();
            let resolved = PolicyEvaluationRequest {
                peer_id: state.evaluation_peer(session_id, request.peer_id),
                ..*request
            };
            (
                state
                    .policy
                    .evaluate(&resolved)
                    .map(|evaluated| evaluated.evaluation.decision),
                state.effective_stale(session_id),
            )
        };
        match result {
            Ok(decision) => {
                let decision = stale_blocked_decision(&stale, request.module, decision);
                self.apply_policy_decision(
                    session_id,
                    request.module,
                    decision.clone(),
                    request.now,
                );
                Ok(decision)
            }
            Err(error) => {
                warn!(
                    module = request.module,
                    %error,
                    "policy evaluation failed; failing closed to policy_denied"
                );
                self.apply_policy_decision(
                    session_id,
                    request.module,
                    Decision::deny(ReasonCode::PolicyDenied),
                    request.now,
                );
                Err(HostM1Error::Policy(error))
            }
        }
    }

    /// Receives and verifies one policy bundle and applies its immediate deny
    /// directives to the host session path.
    ///
    /// A rejected bundle follows the existing E-05 rule: it consumes no
    /// version, but revocation can still remove stored bundles before
    /// verification. Accepted bundles that turn a running
    /// module from allow to deny publish
    /// `EnforcementSignal::PolicyDecision { decision: Deny(policy_denied) }`.
    /// The stored policy, directive decisions and evaluation context commit
    /// together under the state lock; signals publish after the commit so no
    /// session snapshot observes a partial update.
    pub fn receive_policy_bundle(
        &self,
        crypto: &impl IdentityCrypto,
        context: &PolicyVerifyContext<'_>,
        payload: &[u8],
        enforcement: &PolicyEnforcementRequest<'_>,
        session_id: Option<u64>,
    ) -> ReceiveOutcome {
        let (outcome, broadcasts) = {
            let mut state = self.state();
            let resolved_enforcement = PolicyEnforcementRequest {
                peer_id: state.evaluation_peer(session_id, enforcement.peer_id),
                ..*enforcement
            };
            let mut enforcer = SignalDenyEnforcer::default();
            let lock_sources = lock_on_end::source_count(&state.policy);
            let outcome = state.policy.receive_and_enforce(
                crypto,
                context,
                payload,
                &resolved_enforcement,
                &mut enforcer,
            );
            // Rejection can only remove sources. Never treat that as a verified omission.
            if outcome.is_accepted() {
                if !enforcement.revocation.is_stale(enforcement.now) {
                    state.lock_on_end_revoked = false;
                }
            } else if lock_on_end::source_count(&state.policy) < lock_sources {
                state.lock_on_end_revoked = true;
            }
            let mut broadcasts = Vec::new();
            for directive in enforcer.directives {
                if !directive.terminate_subsession {
                    continue;
                }
                if let Some(broadcast) = state.record_effective_decision(
                    session_id,
                    directive.module.as_str(),
                    Decision::deny(directive.reason),
                    resolved_enforcement.now,
                ) {
                    broadcasts.push(broadcast);
                }
            }
            if outcome.is_accepted() {
                let seq = state.next_sequence();
                state.evaluation = Some(PolicyEvaluationContext {
                    at: resolved_enforcement.now,
                    device_id: resolved_enforcement.device_id,
                    local_policy: resolved_enforcement.local_policy,
                    peer_id: resolved_enforcement.peer_id,
                    revocation: resolved_enforcement.revocation.clone(),
                    audit: resolved_enforcement.audit,
                    entitlement: resolved_enforcement.entitlement,
                    seq,
                });
            }
            (outcome, broadcasts)
        };
        for broadcast in broadcasts {
            self.publish_decision(broadcast);
        }
        outcome
    }

    /// Host intake entry point for one policy bundle using explicit fixture
    /// verification inputs.
    ///
    /// This calls [`Self::receive_policy_bundle`] with the real Ed25519/SHA-256
    /// adapter and existing `rete_module` verification types; no wire
    /// format beyond the frozen policy bundle bytes is introduced.
    pub fn receive_policy_bundle_intake(
        &self,
        intake: &PolicyBundleIntake,
    ) -> Result<PolicyBundleReceipt, HostM1Error> {
        let crypto = Ed25519Crypto;
        let pin = pin_host_org_key(intake.pin_org_id, intake.pin_public_key)?;
        let groups: Vec<GroupId> = intake
            .groups
            .iter()
            .map(|group| GroupId::from_bytes(*group))
            .collect();
        let org_id = OrgId::from_bytes(intake.org_id);
        let device_id = DeviceId::from_bytes(intake.device_id);
        let context = PolicyVerifyContext::new(intake.now, org_id, device_id, &groups, &pin);
        let revocation = RevocationInput {
            synced_at: intake.revocation.synced_at,
            revoked_issuers: intake
                .revocation
                .revoked_issuers
                .iter()
                .copied()
                .map(rete_module::identity::KeyId::from_bytes)
                .collect(),
            revoked_device_keys: intake
                .revocation
                .revoked_device_keys
                .iter()
                .copied()
                .map(DeviceId::from_bytes)
                .collect(),
        };
        let running_modules: Vec<&str> =
            intake.running_modules.iter().map(String::as_str).collect();
        let enforcement = PolicyEnforcementRequest {
            now: intake.now,
            device_id,
            running_modules: &running_modules,
            local_policy: intake.local_policy.into(),
            peer_id: intake.peer_id.map(DeviceId::from_bytes),
            revocation: &revocation,
            audit: if intake.audit_available {
                AuditAvailability::Available
            } else {
                AuditAvailability::Unavailable
            },
            entitlement: intake.entitlement.into(),
        };
        let outcome = self.receive_policy_bundle(
            &crypto,
            &context,
            &intake.payload,
            &enforcement,
            intake.session_id,
        );
        Ok(outcome.into())
    }

    /// Applies one verified remote approval outcome to the host session path.
    ///
    /// An approved outcome registers the grant binding for later consumption,
    /// release or expiry and returns it. If the host grant ledger is
    /// unavailable, an approval fails closed to `approval_denied` and returns
    /// `None`. Denied and timed-out outcomes fail closed through
    /// [`Self::apply_approval_denied`] or [`Self::apply_approval_expired`] and
    /// return `None`.
    pub fn apply_approval_outcome(
        &self,
        session_id: Option<u64>,
        module: &str,
        outcome: &RemoteApprovalOutcome,
        now: Timestamp,
    ) -> Option<ApprovalGrantBinding> {
        match outcome {
            RemoteApprovalOutcome::Approved { grant, .. } => {
                self.track_approved_grant(session_id, module, grant.clone(), now)
            }
            RemoteApprovalOutcome::Denied { .. } => {
                self.apply_approval_denied(session_id, module, now);
                None
            }
            RemoteApprovalOutcome::TimedOut { .. } => {
                self.apply_approval_expired(session_id, module, now);
                None
            }
        }
    }

    /// Host intake entry point for an approval outcome already verified by
    /// the `rete_approval` feed.
    ///
    /// The intake maps onto the same grant tracking and fail-closed paths as
    /// [`Self::apply_approval_outcome`].
    pub fn apply_approval_intake(
        &self,
        intake: &ApprovalOutcomeIntake,
    ) -> Option<ApprovalGrantBinding> {
        match intake {
            ApprovalOutcomeIntake::Approved {
                session_id,
                grant,
                now,
            } => {
                let binding: ApprovalGrantBinding = grant.clone().into();
                let module = binding.module.clone();
                self.track_approved_grant(*session_id, &module, binding, *now)
            }
            ApprovalOutcomeIntake::Denied {
                session_id,
                module,
                now,
            } => {
                self.apply_approval_denied(*session_id, module, *now);
                None
            }
            ApprovalOutcomeIntake::TimedOut {
                session_id,
                module,
                now,
            } => {
                self.apply_approval_expired(*session_id, module, *now);
                None
            }
        }
    }

    fn track_approved_grant(
        &self,
        session_id: Option<u64>,
        module: &str,
        grant: ApprovalGrantBinding,
        now: Timestamp,
    ) -> Option<ApprovalGrantBinding> {
        if !self.ledger_available() {
            warn!(
                session_id,
                module, "host grant ledger unavailable; failing approved outcome closed"
            );
            self.fail_closed_approval(session_id, module, now);
            return None;
        }
        self.track_grant(session_id, grant.clone());
        self.approve_pending_decision(session_id, module, now);
        Some(grant)
    }

    /// Transitions a cached or stored-policy `Pending` decision to a verified
    /// `Allow` decision after a verified approval, retaining the pending
    /// approval-time constraints and notifying active pending snapshots with
    /// a `PolicyDecision` allow signal.
    fn approve_pending_decision(&self, session_id: Option<u64>, module: &str, now: Timestamp) {
        let constraints = {
            let state = self.state();
            match state
                .effective_decision(session_id, module)
                .pending_constraints()
            {
                Some(constraints) => Some(constraints),
                None if session_id.is_none() => state
                    .decisions
                    .iter()
                    .filter(|(key, _)| key.module == module)
                    .find_map(|(_, entry)| entry.decision.pending_constraints()),
                None => None,
            }
        };
        if let Some(constraints) = constraints {
            self.apply_policy_decision(session_id, module, Decision::allow(constraints), now);
        }
    }

    /// Applies a verified remote approval denial for a pending module.
    ///
    /// Pending snapshots terminate with the approval expiry exception and
    /// reason `approval_denied`; future sessions stay fail-closed until a new
    /// verified decision is applied.
    pub fn apply_approval_denied(&self, session_id: Option<u64>, module: &str, now: Timestamp) {
        self.fail_closed_approval(session_id, module, now);
    }

    /// Applies an approval expiry (pending timeout or grant expiry) for a
    /// pending or approved module.
    ///
    /// Uses the same approval-expiry snapshot exception and fail-closed cached
    /// decision as [`Self::apply_approval_denied`].
    pub fn apply_approval_expired(&self, session_id: Option<u64>, module: &str, now: Timestamp) {
        self.fail_closed_approval(session_id, module, now);
    }

    /// Tracks an approved grant until it is consumed, released or expired.
    ///
    /// Consumed grants stay tracked until `expires_at` so grant expiry still
    /// terminates an active `Allow` snapshot bound to that approval.
    pub fn track_grant(&self, session_id: Option<u64>, binding: ApprovalGrantBinding) {
        let request_id = binding.request_id;
        self.state().grants.insert(
            request_id,
            TrackedGrant {
                session_id,
                binding,
                consumed: false,
            },
        );
    }

    /// Consumes a tracked approved grant exactly once through the host grant
    /// ledger.
    ///
    /// Only a fresh consumption permits the module to start. A fresh
    /// consumption also applies the verified `Allow` decision to the tracked
    /// session/module scope when it is still `Pending`, retaining the pending
    /// approval-time constraints and publishing
    /// [`EnforcementSignal::PolicyDecision`] with that `Allow`. Any other
    /// verdict (`AlreadyConsumed`, `Cancelled`, `BindingMismatch`,
    /// `Expired`), an unavailable ledger, or a ledger operation error fails
    /// the tracked module closed to `approval_denied` with an
    /// [`EnforcementSignal::ApprovalExpired`] signal. A freshly consumed
    /// grant remains tracked so its later expiry still terminates the active
    /// `Allow` snapshot.
    pub fn consume_grant(
        &self,
        binding: &ApprovalGrantBinding,
        now: Timestamp,
    ) -> Result<ApprovalGrantOutcome, HostM1Error> {
        let tracked = self.state().grants.get(&binding.request_id).cloned();
        let session_id = tracked.as_ref().and_then(|tracked| tracked.session_id);
        let effective_binding = tracked
            .as_ref()
            .map(|tracked| tracked.binding.clone())
            .unwrap_or_else(|| binding.clone());
        let module = effective_binding.module.clone();
        let ledger = match self.ledger() {
            Ok(ledger) => ledger,
            Err(error) => {
                self.remove_tracked_grant(binding.request_id);
                self.fail_closed_approval(session_id, &module, now);
                return Err(error);
            }
        };
        match consume_approval_grant(ledger, &effective_binding, now) {
            Ok(outcome) => {
                if outcome.permitted() {
                    if let Some(tracked) = self.state().grants.get_mut(&binding.request_id) {
                        tracked.consumed = true;
                    }
                    self.approve_pending_decision(session_id, &module, now);
                } else {
                    self.remove_tracked_grant(binding.request_id);
                    self.fail_closed_approval(session_id, &module, now);
                }
                Ok(outcome)
            }
            Err(error) => {
                self.remove_tracked_grant(binding.request_id);
                self.fail_closed_approval(session_id, &module, now);
                Err(HostM1Error::Grant(error))
            }
        }
    }

    fn remove_tracked_grant(&self, request_id: [u8; 16]) {
        self.state().grants.remove(&request_id);
    }

    /// Removes session-scoped cached state for an ended session.
    ///
    /// Session-keyed decisions and stale-policy entries are dropped, and
    /// tracked grants bound to the session stop receiving expiry signals.
    /// Host-wide decisions, host-wide stale state and the persistent grant
    /// ledger are retained. Calling this again for the same session is
    /// idempotent and returns an empty report.
    pub fn end_session(&self, session_id: u64) -> SessionCleanupReport {
        let mut state = self.state();
        let mut report = SessionCleanupReport::default();
        let before = state.decisions.len();
        state
            .decisions
            .retain(|key, _| key.session_id != Some(session_id));
        report.decisions = before - state.decisions.len();
        if state.stale.remove(&Some(session_id)).is_some() {
            report.stale = 1;
        }
        state.session_peers.remove(&session_id);
        let before = state.grants.len();
        state
            .grants
            .retain(|_, tracked| tracked.session_id != Some(session_id));
        report.grants = before - state.grants.len();
        report
    }

    /// Removes every session-scoped cached decision, stale-policy entry and
    /// tracked grant when all host sessions have ended.
    ///
    /// Host-wide state and the persistent grant ledger are retained.
    pub fn end_all_sessions(&self) -> SessionCleanupReport {
        let mut state = self.state();
        let mut report = SessionCleanupReport::default();
        let before = state.decisions.len();
        state.decisions.retain(|key, _| key.session_id.is_none());
        report.decisions = before - state.decisions.len();
        let before = state.stale.len();
        state.stale.retain(|session_id, _| session_id.is_none());
        report.stale = before - state.stale.len();
        state.session_peers.clear();
        let before = state.grants.len();
        state
            .grants
            .retain(|_, tracked| tracked.session_id.is_none());
        report.grants = before - state.grants.len();
        report
    }

    /// Releases an unconsumed grant through the host grant ledger.
    ///
    /// A tracked module is failed closed when cancellation wins, and also
    /// when the ledger is unavailable or the ledger operation fails. An
    /// already consumed grant returns `AlreadyConsumed` without terminating
    /// an active module and keeps its tracked entry so later expiry still
    /// terminates the active `Allow` snapshot.
    pub fn release_tracked_grant(
        &self,
        request_id: [u8; 16],
        now: Timestamp,
    ) -> Result<CancelVerdict, HostM1Error> {
        let tracked = self.state().grants.get(&request_id).cloned();
        match self.ledger() {
            Ok(ledger) => self.release_grant_with_tracked(ledger, tracked, request_id, now),
            Err(error) => {
                if let Some(tracked) = tracked {
                    self.fail_closed_approval(tracked.session_id, &tracked.binding.module, now);
                }
                Err(error)
            }
        }
    }

    /// Releases an unconsumed grant by recording its cancellation in
    /// `ledger`.
    ///
    /// A tracked module is failed closed when cancellation wins, and also
    /// when the ledger operation fails. An already consumed grant returns
    /// `AlreadyConsumed` without terminating an active module and keeps its
    /// tracked entry so later expiry still terminates the active `Allow`
    /// snapshot.
    pub fn release_grant(
        &self,
        ledger: &GrantLedger,
        request_id: [u8; 16],
        now: Timestamp,
    ) -> Result<CancelVerdict, HostM1Error> {
        let tracked = self.state().grants.get(&request_id).cloned();
        self.release_grant_with_tracked(ledger, tracked, request_id, now)
    }

    fn release_grant_with_tracked(
        &self,
        ledger: &GrantLedger,
        tracked: Option<TrackedGrant>,
        request_id: [u8; 16],
        now: Timestamp,
    ) -> Result<CancelVerdict, HostM1Error> {
        match cancel_approval_grant(ledger, request_id, now) {
            Ok(verdict) => {
                if matches!(
                    verdict,
                    CancelVerdict::Cancelled { .. } | CancelVerdict::AlreadyCancelled { .. }
                ) {
                    // Only an actual cancellation removes tracking. A consumed
                    // grant stays tracked until expiry so its active Allow
                    // snapshot is still terminated later.
                    let removed = { self.state().grants.remove(&request_id) };
                    if let Some(tracked) = removed {
                        self.fail_closed_approval(tracked.session_id, &tracked.binding.module, now);
                    }
                }
                Ok(verdict)
            }
            Err(error) => {
                if let Some(tracked) = tracked {
                    self.fail_closed_approval(tracked.session_id, &tracked.binding.module, now);
                }
                Err(HostM1Error::Grant(error))
            }
        }
    }

    /// Bounded cleanup sweep for tracked grants due at or before `now`.
    ///
    /// Expires and removes every tracked grant (pending or consumed) whose
    /// `expires_at <= now` through the persistent grant ledger, emitting the
    /// same fail-closed [`EnforcementSignal::ApprovalExpired`] signals as
    /// [`Self::expire_tracked_grants`]. Consumed grants remain tracked until
    /// expiry so this sweep still terminates active `Allow` snapshots; callers
    /// can invoke [`Self::end_session`] on session end and this method
    /// periodically to keep session-keyed state bounded.
    pub fn prune(&self, now: Timestamp) -> GrantExpiryReport {
        self.expire_tracked_grants(now)
    }

    /// Expires every tracked grant whose `expires_at` is at or before `now`
    /// through the host grant ledger.
    ///
    /// Each expired grant fails its tracked module closed and emits an
    /// [`EnforcementSignal::ApprovalExpired`] signal. If the host ledger is
    /// unavailable or the cancellation write fails, the error is reported in
    /// the result while the module still fails closed.
    pub fn expire_tracked_grants(&self, now: Timestamp) -> GrantExpiryReport {
        let expired = self.take_expired_grants(now);
        match self.ledger() {
            Ok(ledger) => self.expire_taken_grants(ledger, expired, now),
            Err(_) => {
                let mut report = GrantExpiryReport::default();
                for tracked in expired {
                    let request_id = tracked.binding.request_id;
                    report.expired.push(request_id);
                    self.fail_closed_approval(tracked.session_id, &tracked.binding.module, now);
                    report.ledger_errors.push(self.ledger_unavailable_error());
                }
                report
            }
        }
    }

    /// Expires every tracked grant whose `expires_at` is at or before `now`.
    ///
    /// Each expired grant fails its tracked module closed and emits an
    /// [`EnforcementSignal::ApprovalExpired`] signal. The cancellation is
    /// also recorded in `ledger` so the ledger refuses later consumption;
    /// ledger failures are reported in the result while the module remains
    /// failed closed.
    pub fn expire_grants(&self, ledger: &GrantLedger, now: Timestamp) -> GrantExpiryReport {
        let expired = self.take_expired_grants(now);
        self.expire_taken_grants(ledger, expired, now)
    }

    fn take_expired_grants(&self, now: Timestamp) -> Vec<TrackedGrant> {
        let mut state = self.state();
        let ids: Vec<[u8; 16]> = state
            .grants
            .iter()
            .filter(|(_, tracked)| tracked.binding.expires_at <= now)
            .map(|(request_id, _)| *request_id)
            .collect();
        ids.into_iter()
            .filter_map(|request_id| state.grants.remove(&request_id))
            .collect()
    }

    fn expire_taken_grants(
        &self,
        ledger: &GrantLedger,
        expired: Vec<TrackedGrant>,
        now: Timestamp,
    ) -> GrantExpiryReport {
        let mut report = GrantExpiryReport::default();
        for tracked in expired {
            let request_id = tracked.binding.request_id;
            report.expired.push(request_id);
            self.fail_closed_approval(tracked.session_id, &tracked.binding.module, now);
            if let Err(error) = cancel_approval_grant(ledger, request_id, now) {
                report.ledger_errors.push(HostM1Error::Grant(error));
            }
        }
        report
    }

    fn fail_closed_approval(&self, session_id: Option<u64>, module: &str, now: Timestamp) {
        // Cache the fail-closed decision before publishing so a session that
        // starts concurrently with the signal never observes a stale allow.
        let applied = {
            self.state().record_decision(
                session_id,
                module,
                Decision::deny(ReasonCode::ApprovalDenied),
                now,
            )
        };
        if !applied {
            return;
        }
        self.hub.send(EnforcementSignal::ApprovalExpired {
            session_id,
            module: module.to_owned(),
            now,
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};

    use rete_approval::{
        ApprovalContext, Clock, Ed25519Crypto, Ed25519Signer, Endpoint, GrantStatus,
        PollNonceSource, RequestId, Sleeper, TimeoutCause,
    };
    use rete_link::enforcement::{
        ModuleKey, SnapshotAuditError, SnapshotAuditRecord, SnapshotAuditSink, SnapshotSupervisor,
    };
    use rete_module::decision::{
        ApprovalRequest, Approver, AuditAvailability, EntitlementState, ParamsHash, PeerKeyHash,
        SnapshotExceptionKind,
    };
    use rete_module::identity::{
        AdminApprovalChannel, OrgId, OrgPin, PublicKey, Signature, derive_device_id, derive_key_id,
        pin_org_key_from_admin_channel,
    };
    use rete_module::manifest::{ModuleId, catalog};
    use rete_module::policy::{
        ApplyPhase, BundleAction, EvaluationPhase, LocalPolicyAction, PolicyBundle, RevocationInput,
    };

    struct FixedOrgChannel {
        org_id: OrgId,
        public_key: PublicKey,
    }

    impl AdminApprovalChannel for FixedOrgChannel {
        fn approved_org_key(&self) -> Option<(OrgId, PublicKey)> {
            Some((self.org_id, self.public_key))
        }
    }

    fn fixture_pin(org_id: OrgId, org_signer: &Ed25519Signer) -> OrgPin {
        pin_org_key_from_admin_channel(
            &Ed25519Crypto,
            &FixedOrgChannel {
                org_id,
                public_key: org_signer.public_key(),
            },
        )
        .unwrap()
    }

    fn signed_bundle(
        org_id: OrgId,
        audience: [u8; 16],
        version: u64,
        now: u64,
        org_signer: &Ed25519Signer,
        module: &str,
        action: BundleAction,
    ) -> Vec<u8> {
        signed_bundle_actions(
            org_id,
            audience,
            version,
            now,
            org_signer,
            &[(module, action)],
        )
    }

    fn signed_bundle_actions(
        org_id: OrgId,
        audience: [u8; 16],
        version: u64,
        now: u64,
        org_signer: &Ed25519Signer,
        actions: &[(&str, BundleAction)],
    ) -> Vec<u8> {
        let issuer = derive_key_id(&Ed25519Crypto, &org_signer.public_key());
        let mut bundle = PolicyBundle::new(
            org_id,
            audience,
            version,
            now.saturating_sub(10),
            now.saturating_add(1_000),
            issuer,
            ApplyPhase::Immediate,
        );
        for (module, action) in actions {
            bundle.set_module_action(*module, *action);
        }
        let signature = org_signer.sign_message(&bundle.signing_input());
        bundle.set_signature(signature);
        bundle.to_cbor()
    }

    fn signed_bundle_peer_allowlist(
        org_id: OrgId,
        audience: [u8; 16],
        version: u64,
        now: u64,
        org_signer: &Ed25519Signer,
        module: &str,
        peers: Vec<[u8; 16]>,
    ) -> Vec<u8> {
        let issuer = derive_key_id(&Ed25519Crypto, &org_signer.public_key());
        let mut bundle = PolicyBundle::new(
            org_id,
            audience,
            version,
            now.saturating_sub(10),
            now.saturating_add(1_000),
            issuer,
            ApplyPhase::Immediate,
        );
        bundle.set_module_action(module, BundleAction::Allow);
        bundle.set_peer_allowlist(module, peers);
        let signature = org_signer.sign_message(&bundle.signing_input());
        bundle.set_signature(signature);
        bundle.to_cbor()
    }

    fn pending_terminal(org_id: OrgId, expires_at: u64) -> Decision {
        Decision::pending(ApprovalRequest {
            approver: Approver::OrgAdmin { org_id },
            module: ModuleId::new("terminal"),
            peer: PeerKeyHash::zero(),
            params_hash: ParamsHash::zero(),
            expires_at,
        })
    }

    fn grant_binding(request_id: [u8; 16], module: &str, expires_at: u64) -> ApprovalGrantBinding {
        ApprovalGrantBinding {
            request_id,
            org_id: [0x0A; 16],
            session_nonce: [0x0B; 16],
            module: module.to_owned(),
            params_hash: [0xA1; 32],
            peer_key_hash: [0xB2; 32],
            expires_at,
        }
    }

    static TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);

    struct TempDir(PathBuf);

    impl TempDir {
        fn new(prefix: &str) -> Self {
            let id = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
            let path = std::env::temp_dir().join(format!(
                "rete-host-m1-{prefix}-{}-{id}",
                std::process::id()
            ));
            fs::create_dir_all(&path).unwrap();
            Self(path)
        }

        fn audit_log(&self) -> PathBuf {
            self.0.join("audit.log")
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn verified_policy_bundle_deny_terminates_active_pilot_snapshot() {
        let org_id = OrgId::from_bytes([0xA1; 16]);
        let org_signer = Ed25519Signer::from_seed([0x11; 32]);
        let device_signer = Ed25519Signer::from_seed([0x22; 32]);
        let pin = fixture_pin(org_id, &org_signer);
        let device_id = derive_device_id(&Ed25519Crypto, &device_signer.public_key());
        let now = 10_000;
        let session_id = 42;

        let hub = Arc::new(EnforcementHub::new());
        let host = HostM1::new(hub.clone());
        let mut signals = hub.subscribe();
        let mut supervisor = SnapshotSupervisor::new(session_id, hub.audit_sink());
        supervisor.capture(
            ModuleKey::module("terminal"),
            Decision::allow(Constraints::unconstrained()),
            now,
        );

        let context = PolicyVerifyContext::new(now, org_id, device_id, &[], &pin);
        let payload = signed_bundle(
            org_id,
            *device_id.as_bytes(),
            1,
            now,
            &org_signer,
            "terminal",
            BundleAction::Deny,
        );
        let revocation = RevocationInput::default();
        let enforcement = PolicyEnforcementRequest {
            now,
            device_id,
            running_modules: &["terminal"],
            local_policy: LocalPolicyAction::Allow,
            peer_id: None,
            revocation: &revocation,
            audit: AuditAvailability::Available,
            entitlement: EntitlementState::Valid,
        };
        let outcome = host.receive_policy_bundle(
            &Ed25519Crypto,
            &context,
            &payload,
            &enforcement,
            Some(session_id),
        );
        assert!(
            outcome.is_accepted(),
            "fixture bundle must verify: {:?}",
            outcome.rejection()
        );

        let signal = signals.try_recv().expect("immediate deny signal");
        assert_eq!(
            signal,
            EnforcementSignal::PolicyDecision {
                session_id: Some(session_id),
                module: "terminal".to_owned(),
                decision: Decision::deny(ReasonCode::PolicyDenied),
                now,
            }
        );
        let terminations = supervisor.on_signal(&signal);
        assert_eq!(terminations.len(), 1);
        let termination = &terminations[0];
        assert_eq!(termination.key, ModuleKey::module("terminal"));
        assert_eq!(
            termination.exception,
            SnapshotExceptionKind::PolicyImmediateDeny
        );
        assert_eq!(termination.refusal_reason, ReasonCode::PolicyDenied);
        assert!(termination.audit.terminate_subsession);
        assert!(termination.audit.core_session_continues);
        assert!(termination.audit_error.is_none());
        assert_eq!(
            host.module_decision(session_id, "terminal"),
            Decision::deny(ReasonCode::PolicyDenied)
        );

        // Re-evaluating the stored verified bundle goes through the same
        // host seam and denies the module for the next session.
        let request = PolicyEvaluationRequest {
            now,
            device_id,
            module: "terminal",
            phase: EvaluationPhase::NextSession,
            local_policy: LocalPolicyAction::Allow,
            peer_id: None,
            revocation: &revocation,
            audit: AuditAvailability::Available,
            entitlement: EntitlementState::Valid,
        };
        assert_eq!(
            host.evaluate_policy_decision(Some(session_id), &request)
                .unwrap(),
            Decision::deny(ReasonCode::PolicyDenied)
        );
        assert!(signals.try_recv().is_ok());
    }

    #[test]
    fn policy_stale_signal_terminates_risky_unconstrained_allow_snapshot() {
        let hub = Arc::new(EnforcementHub::new());
        let host = HostM1::new(hub.clone());
        let mut signals = hub.subscribe();
        let session_id = 9;
        let now = 5_000;
        let mut supervisor = SnapshotSupervisor::new(session_id, hub.audit_sink());
        supervisor.capture(
            ModuleKey::module("media.mic"),
            Decision::allow(Constraints::unconstrained()),
            now,
        );

        host.propagate_policy_stale(
            Some(session_id),
            StalePolicyState::ExpiredBeyondRetention,
            now,
        );
        let signal = signals.try_recv().expect("policy stale signal");
        assert_eq!(
            signal,
            EnforcementSignal::PolicyStale {
                session_id: Some(session_id),
                state: StalePolicyState::ExpiredBeyondRetention,
                now,
            }
        );
        let terminations = supervisor.on_signal(&signal);
        assert_eq!(terminations.len(), 1);
        assert_eq!(
            terminations[0].exception,
            SnapshotExceptionKind::PolicyTtlExpired
        );
        assert_eq!(terminations[0].refusal_reason, ReasonCode::PolicyDenied);
    }

    #[test]
    fn approval_timeout_terminates_pending_snapshot_and_caches_fail_closed_deny() {
        let hub = Arc::new(EnforcementHub::new());
        let host = HostM1::new(hub.clone());
        let mut signals = hub.subscribe();
        let session_id = 7;
        let now = 1_000;
        let org_id = OrgId::from_bytes([0xAA; 16]);
        let pending = pending_terminal(org_id, now + 5);

        host.apply_policy_decision(Some(session_id), "terminal", pending.clone(), now);
        assert_eq!(
            signals.try_recv().expect("pending decision signal"),
            EnforcementSignal::PolicyDecision {
                session_id: Some(session_id),
                module: "terminal".to_owned(),
                decision: pending.clone(),
                now,
            }
        );
        let mut supervisor = SnapshotSupervisor::new(session_id, hub.audit_sink());
        supervisor.capture(ModuleKey::module("terminal"), pending, now);
        assert_eq!(
            host.module_decision(session_id, "terminal"),
            pending_terminal(org_id, now + 5)
        );

        let outcome = RemoteApprovalOutcome::TimedOut {
            request_id: RequestId::from_bytes([0x11; 16]),
            deadline: now + 5,
            cause: TimeoutCause::PollingTimeout,
        };
        assert!(
            host.apply_approval_outcome(Some(session_id), "terminal", &outcome, now + 5)
                .is_none()
        );
        let signal = signals.try_recv().expect("approval expiry signal");
        assert_eq!(
            signal,
            EnforcementSignal::ApprovalExpired {
                session_id: Some(session_id),
                module: "terminal".to_owned(),
                now: now + 5,
            }
        );
        let terminations = supervisor.on_signal(&signal);
        assert_eq!(terminations.len(), 1);
        let termination = &terminations[0];
        assert_eq!(
            termination.exception,
            SnapshotExceptionKind::ApprovalExpired
        );
        assert_eq!(termination.refusal_reason, ReasonCode::ApprovalDenied);
        assert_eq!(termination.outcome.audit_reason, ReasonCode::ApprovalDenied);
        assert_eq!(
            host.module_decision(session_id, "terminal"),
            Decision::deny(ReasonCode::ApprovalDenied)
        );
    }

    #[test]
    fn approval_denial_fails_closed_for_future_snapshots() {
        let hub = Arc::new(EnforcementHub::new());
        let host = HostM1::new(hub.clone());
        let mut signals = hub.subscribe();
        host.apply_approval_denied(None, "media.mic", 250);
        assert_eq!(
            signals.try_recv().expect("approval denial signal"),
            EnforcementSignal::ApprovalExpired {
                session_id: None,
                module: "media.mic".to_owned(),
                now: 250,
            }
        );
        assert_eq!(
            host.module_decision(123, "media.mic"),
            Decision::deny(ReasonCode::ApprovalDenied)
        );
    }

    #[test]
    fn expire_grants_fails_closed_and_cancels_tracked_grant() {
        let hub = Arc::new(EnforcementHub::new());
        let temp = TempDir::new("expire");
        let host = HostM1::open_ledger(hub.clone(), temp.audit_log());
        let mut signals = hub.subscribe();
        let session_id = 3;
        let now = 100;
        let expires_at = 110;
        let org_id = OrgId::from_bytes([0xAA; 16]);
        let pending = Decision::pending(ApprovalRequest {
            approver: Approver::OrgAdmin { org_id },
            module: ModuleId::new("media.mic"),
            peer: PeerKeyHash::zero(),
            params_hash: ParamsHash::zero(),
            expires_at,
        });
        host.apply_policy_decision(Some(session_id), "media.mic", pending.clone(), now);
        assert!(signals.try_recv().is_ok());
        let mut supervisor = SnapshotSupervisor::new(session_id, hub.audit_sink());
        supervisor.capture(ModuleKey::module("media.mic"), pending, now);

        let request_id = [0x44; 16];
        host.track_grant(
            Some(session_id),
            grant_binding(request_id, "media.mic", expires_at),
        );
        let report = host.expire_tracked_grants(expires_at);
        assert_eq!(report.expired, vec![request_id]);
        assert!(report.ledger_errors.is_empty());
        assert_eq!(
            host.ledger().unwrap().status(&request_id).unwrap(),
            Some(GrantStatus::Cancelled {
                cancelled_at: expires_at
            })
        );
        let signal = signals.try_recv().expect("grant expiry signal");
        assert_eq!(
            signal,
            EnforcementSignal::ApprovalExpired {
                session_id: Some(session_id),
                module: "media.mic".to_owned(),
                now: expires_at,
            }
        );
        let terminations = supervisor.on_signal(&signal);
        assert_eq!(terminations.len(), 1);
        assert_eq!(
            terminations[0].exception,
            SnapshotExceptionKind::ApprovalExpired
        );
        assert_eq!(terminations[0].refusal_reason, ReasonCode::ApprovalDenied);
        assert_eq!(
            host.module_decision(session_id, "media.mic"),
            Decision::deny(ReasonCode::ApprovalDenied)
        );

        let second = host.expire_tracked_grants(expires_at + 50);
        assert!(second.expired.is_empty());
        assert!(second.ledger_errors.is_empty());
    }

    #[test]
    fn expire_grants_ledger_error_still_fails_closed() {
        let hub = Arc::new(EnforcementHub::new());
        let temp = TempDir::new("expire-error");
        let host = HostM1::open_ledger(hub.clone(), temp.audit_log());
        let mut signals = hub.subscribe();
        let request_id = [0x77; 16];
        host.track_grant(Some(6), grant_binding(request_id, "media.mic", 200));
        let grants_path = host.ledger().unwrap().path().to_path_buf();
        fs::remove_file(&grants_path).unwrap();
        fs::create_dir(&grants_path).unwrap();

        let report = host.expire_tracked_grants(200);
        assert_eq!(report.expired, vec![request_id]);
        assert_eq!(report.ledger_errors.len(), 1);
        assert!(matches!(report.ledger_errors[0], HostM1Error::Grant(_)));
        assert_eq!(
            signals.try_recv().expect("fail-closed signal"),
            EnforcementSignal::ApprovalExpired {
                session_id: Some(6),
                module: "media.mic".to_owned(),
                now: 200,
            }
        );
        assert_eq!(
            host.module_decision(6, "media.mic"),
            Decision::deny(ReasonCode::ApprovalDenied)
        );
    }

    #[test]
    fn release_grant_records_cancellation_and_fails_tracked_module_closed() {
        let hub = Arc::new(EnforcementHub::new());
        let temp = TempDir::new("release");
        let host = HostM1::open_ledger(hub.clone(), temp.audit_log());
        let mut signals = hub.subscribe();
        let request_id = [0x55; 16];
        host.track_grant(Some(4), grant_binding(request_id, "terminal", 500));

        let verdict = host.release_tracked_grant(request_id, 120).unwrap();
        assert_eq!(verdict, CancelVerdict::Cancelled { cancelled_at: 120 });
        assert_eq!(
            signals.try_recv().expect("release signal"),
            EnforcementSignal::ApprovalExpired {
                session_id: Some(4),
                module: "terminal".to_owned(),
                now: 120,
            }
        );
        assert_eq!(
            host.module_decision(4, "terminal"),
            Decision::deny(ReasonCode::ApprovalDenied)
        );
        assert_eq!(
            host.ledger().unwrap().status(&request_id).unwrap(),
            Some(GrantStatus::Cancelled { cancelled_at: 120 })
        );

        // The tracked grant was released; a repeated release is idempotent
        // and does not publish a second signal.
        assert_eq!(
            host.release_tracked_grant(request_id, 130).unwrap(),
            CancelVerdict::AlreadyCancelled { cancelled_at: 120 }
        );
        assert!(signals.try_recv().is_err());
    }

    #[test]
    fn release_grant_ledger_error_fails_closed() {
        let hub = Arc::new(EnforcementHub::new());
        let temp = TempDir::new("release-error");
        let host = HostM1::open_ledger(hub.clone(), temp.audit_log());
        let mut signals = hub.subscribe();
        let request_id = [0x66; 16];
        host.track_grant(Some(5), grant_binding(request_id, "terminal", 500));
        let grants_path = host.ledger().unwrap().path().to_path_buf();
        fs::remove_file(&grants_path).unwrap();
        fs::create_dir(&grants_path).unwrap();

        let error = host.release_tracked_grant(request_id, 150).unwrap_err();
        assert!(matches!(error, HostM1Error::Grant(_)));
        assert_eq!(
            signals.try_recv().expect("fail-closed signal"),
            EnforcementSignal::ApprovalExpired {
                session_id: Some(5),
                module: "terminal".to_owned(),
                now: 150,
            }
        );
        assert_eq!(
            host.module_decision(5, "terminal"),
            Decision::deny(ReasonCode::ApprovalDenied)
        );
    }

    #[test]
    fn audit_failure_remains_fail_closed_for_policy_deny() {
        let sink: Arc<dyn SnapshotAuditSink> = Arc::new(|_: SnapshotAuditRecord| {
            Err(SnapshotAuditError::new("injected audit failure"))
        });
        let hub = Arc::new(EnforcementHub::with_audit(sink));
        let host = HostM1::new(hub.clone());
        let mut signals = hub.subscribe();
        let session_id = 8;
        let now = 1_500;
        let mut supervisor = SnapshotSupervisor::new(session_id, hub.audit_sink());
        supervisor.capture(
            ModuleKey::module("media.mic"),
            Decision::allow(Constraints::unconstrained()),
            now,
        );

        host.apply_policy_decision(
            Some(session_id),
            "media.mic",
            Decision::deny(ReasonCode::PolicyDenied),
            now,
        );
        let signal = signals.try_recv().expect("policy deny signal");
        let terminations = supervisor.on_signal(&signal);
        assert_eq!(terminations.len(), 1);
        let termination = &terminations[0];
        assert_eq!(
            termination.exception,
            SnapshotExceptionKind::PolicyImmediateDeny
        );
        assert!(termination.audit_error.is_some());
        assert_eq!(termination.refusal_reason, ReasonCode::AuditUnavailable);
        assert_eq!(termination.audit.reason, ReasonCode::PolicyDenied);
        assert!(termination.audit.core_session_continues);
    }

    #[test]
    fn policy_bundle_intake_verifies_and_rejects_through_host_seam() {
        let org_id = OrgId::from_bytes([0xB1; 16]);
        let org_signer = Ed25519Signer::from_seed([0x41; 32]);
        let device_signer = Ed25519Signer::from_seed([0x42; 32]);
        let device_id = derive_device_id(&Ed25519Crypto, &device_signer.public_key());
        let now = 20_000;
        let hub = Arc::new(EnforcementHub::new());
        let host = HostM1::new(hub);
        let payload = signed_bundle(
            org_id,
            *device_id.as_bytes(),
            7,
            now,
            &org_signer,
            "terminal",
            BundleAction::Deny,
        );
        let intake = PolicyBundleIntake {
            now,
            session_id: None,
            org_id: *org_id.as_bytes(),
            device_id: *device_id.as_bytes(),
            groups: Vec::new(),
            pin_org_id: *org_id.as_bytes(),
            pin_public_key: *org_signer.public_key().as_bytes(),
            payload,
            running_modules: Vec::new(),
            local_policy: LocalPolicyIntake::Allow,
            peer_id: None,
            revocation: RevocationIntake::default(),
            audit_available: true,
            entitlement: EntitlementIntake::Valid,
        };
        let receipt = host
            .receive_policy_bundle_intake(&intake)
            .expect("intake context is valid");
        assert!(
            receipt.accepted,
            "unexpected rejection: {:?}",
            receipt.rejection
        );

        let revocation = RevocationInput::default();
        let request = PolicyEvaluationRequest {
            now,
            device_id,
            module: "terminal",
            phase: EvaluationPhase::NextSession,
            local_policy: LocalPolicyAction::Allow,
            peer_id: None,
            revocation: &revocation,
            audit: AuditAvailability::Available,
            entitlement: EntitlementState::Valid,
        };
        assert_eq!(
            host.evaluate_policy_decision(None, &request).unwrap(),
            Decision::deny(ReasonCode::PolicyDenied)
        );

        let mut invalid = intake;
        invalid.payload = vec![0xFF];
        let rejected = host
            .receive_policy_bundle_intake(&invalid)
            .expect("intake context is valid");
        assert!(!rejected.accepted);
        assert!(rejected.rejection.is_some());
    }

    #[test]
    fn consume_grant_is_single_use_and_replay_fails_closed() {
        let hub = Arc::new(EnforcementHub::new());
        let temp = TempDir::new("consume");
        let host = HostM1::open_ledger(hub.clone(), temp.audit_log());
        let mut signals = hub.subscribe();
        let request_id = [0x88; 16];
        let binding = grant_binding(request_id, "terminal", 500);
        host.track_grant(Some(12), binding.clone());

        let first = host.consume_grant(&binding, 100).unwrap();
        assert_eq!(first, ApprovalGrantOutcome::Allowed { consumed_at: 100 });
        assert!(signals.try_recv().is_err());
        assert_eq!(
            host.module_decision(12, "terminal"),
            Decision::allow(Constraints::unconstrained())
        );

        host.track_grant(Some(12), binding.clone());
        let replay = host.consume_grant(&binding, 101).unwrap();
        assert_eq!(
            replay,
            ApprovalGrantOutcome::AlreadyConsumed { consumed_at: 100 }
        );
        assert_eq!(
            signals.try_recv().expect("replay fail-closed signal"),
            EnforcementSignal::ApprovalExpired {
                session_id: Some(12),
                module: "terminal".to_owned(),
                now: 101,
            }
        );
        assert_eq!(
            host.module_decision(12, "terminal"),
            Decision::deny(ReasonCode::ApprovalDenied)
        );
    }

    #[test]
    fn consume_grant_transitions_pending_decision_to_allow_and_notifies() {
        let hub = Arc::new(EnforcementHub::new());
        let temp = TempDir::new("consume-pending");
        let host = HostM1::open_ledger(hub.clone(), temp.audit_log());
        let mut signals = hub.subscribe();
        let session_id = 31;
        let now = 300;
        let expires_at = 360;
        let pending = Decision::pending_with_constraints(
            ApprovalRequest {
                approver: Approver::OrgAdmin {
                    org_id: OrgId::from_bytes([0xAA; 16]),
                },
                module: ModuleId::new("terminal"),
                peer: PeerKeyHash::zero(),
                params_hash: ParamsHash::zero(),
                expires_at,
            },
            Constraints::read_only(),
        );
        host.apply_policy_decision(Some(session_id), "terminal", pending.clone(), now);
        assert_eq!(
            signals.try_recv().expect("pending decision signal"),
            EnforcementSignal::PolicyDecision {
                session_id: Some(session_id),
                module: "terminal".to_owned(),
                decision: pending.clone(),
                now,
            }
        );
        let mut supervisor = SnapshotSupervisor::new(session_id, hub.audit_sink());
        supervisor.capture(ModuleKey::module("terminal"), pending, now);

        let request_id = [0x35; 16];
        let binding = grant_binding(request_id, "terminal", expires_at);
        host.track_grant(Some(session_id), binding.clone());
        assert_eq!(
            host.consume_grant(&binding, now + 1).unwrap(),
            ApprovalGrantOutcome::Allowed {
                consumed_at: now + 1
            }
        );
        let signal = signals.try_recv().expect("consume allow signal");
        assert_eq!(
            signal,
            EnforcementSignal::PolicyDecision {
                session_id: Some(session_id),
                module: "terminal".to_owned(),
                decision: Decision::allow(Constraints::read_only()),
                now: now + 1,
            }
        );
        assert!(
            supervisor.on_signal(&signal).is_empty(),
            "approval allow must not terminate the pending snapshot"
        );
        assert_eq!(
            host.module_decision(session_id, "terminal"),
            Decision::allow(Constraints::read_only())
        );
        // A fresh pending->allowed snapshot for the tracked scope can start
        // with the retained approval-time constraints.
        let mut restarted = SnapshotSupervisor::new(session_id, hub.audit_sink());
        restarted.capture(
            ModuleKey::module("terminal"),
            host.module_decision(session_id, "terminal"),
            now + 1,
        );
        assert_eq!(
            restarted.constraints("terminal"),
            Some(Constraints::read_only())
        );

        // The grant remains single-use; a replay fails closed as before.
        host.track_grant(Some(session_id), binding.clone());
        let replay = host.consume_grant(&binding, now + 2).unwrap();
        assert_eq!(
            replay,
            ApprovalGrantOutcome::AlreadyConsumed {
                consumed_at: now + 1
            }
        );
        assert_eq!(
            signals.try_recv().expect("replay fail-closed signal"),
            EnforcementSignal::ApprovalExpired {
                session_id: Some(session_id),
                module: "terminal".to_owned(),
                now: now + 2,
            }
        );
        assert_eq!(
            host.module_decision(session_id, "terminal"),
            Decision::deny(ReasonCode::ApprovalDenied)
        );
    }

    #[test]
    fn end_session_removes_session_scoped_decisions_stale_state_and_grants() {
        let hub = Arc::new(EnforcementHub::new());
        let temp = TempDir::new("end-session");
        let host = HostM1::open_ledger(hub.clone(), temp.audit_log());
        let mut signals = hub.subscribe();
        let now = 50;
        host.apply_policy_decision(
            None,
            "media.mic",
            Decision::deny(ReasonCode::PolicyDenied),
            now,
        );
        assert!(signals.try_recv().is_ok());
        host.apply_policy_decision(
            Some(41),
            "terminal",
            pending_terminal(OrgId::from_bytes([0xAA; 16]), 200),
            now,
        );
        assert!(signals.try_recv().is_ok());
        host.apply_policy_decision(
            Some(42),
            "terminal",
            Decision::deny(ReasonCode::PolicyDenied),
            now,
        );
        assert!(signals.try_recv().is_ok());
        host.propagate_policy_stale(Some(41), StalePolicyState::ExpiredBeyondRetention, now);
        assert!(signals.try_recv().is_ok());
        host.track_grant(Some(41), grant_binding([0x51; 16], "terminal", 200));
        host.track_grant(Some(42), grant_binding([0x52; 16], "terminal", 200));
        host.track_grant(None, grant_binding([0x53; 16], "terminal", 200));

        let report = host.end_session(41);
        assert_eq!(
            report,
            SessionCleanupReport {
                decisions: 1,
                stale: 1,
                grants: 1,
            }
        );
        assert_eq!(report.total(), 3);
        assert_eq!(
            host.module_decision(41, "terminal"),
            Decision::allow(Constraints::unconstrained())
        );
        assert_eq!(
            host.module_decision(41, "media.mic"),
            Decision::deny(ReasonCode::PolicyDenied)
        );
        assert_eq!(
            host.module_decision(42, "terminal"),
            Decision::deny(ReasonCode::PolicyDenied)
        );

        // The ended session's grant is no longer swept; remaining session and
        // host-wide grants still expire through the bounded prune sweep.
        let expiry = host.prune(200);
        let mut expired = expiry.expired.clone();
        expired.sort();
        assert_eq!(expired, vec![[0x52; 16], [0x53; 16]]);
        assert!(expiry.ledger_errors.is_empty());
        assert_eq!(
            signals.try_recv().expect("session 42 expiry signal"),
            EnforcementSignal::ApprovalExpired {
                session_id: Some(42),
                module: "terminal".to_owned(),
                now: 200,
            }
        );
        assert_eq!(
            signals.try_recv().expect("host-wide expiry signal"),
            EnforcementSignal::ApprovalExpired {
                session_id: None,
                module: "terminal".to_owned(),
                now: 200,
            }
        );

        // Repeated cleanup is idempotent.
        assert_eq!(host.end_session(41), SessionCleanupReport::default());
    }

    #[test]
    fn end_all_sessions_removes_only_session_scoped_state() {
        let hub = Arc::new(EnforcementHub::new());
        let temp = TempDir::new("end-all-sessions");
        let host = HostM1::open_ledger(hub.clone(), temp.audit_log());
        let now = 60;
        host.apply_policy_decision(
            None,
            "media.mic",
            Decision::deny(ReasonCode::PolicyDenied),
            now,
        );
        host.apply_policy_decision(
            Some(1),
            "terminal",
            Decision::allow(Constraints::unconstrained()),
            now,
        );
        host.apply_policy_decision(
            Some(2),
            "terminal",
            Decision::allow(Constraints::unconstrained()),
            now,
        );
        host.propagate_policy_stale(Some(1), StalePolicyState::ExpiredWithinRetention, now);
        host.track_grant(Some(1), grant_binding([0x61; 16], "terminal", 300));
        host.track_grant(None, grant_binding([0x62; 16], "terminal", 300));

        let report = host.end_all_sessions();
        assert_eq!(
            report,
            SessionCleanupReport {
                decisions: 2,
                stale: 1,
                grants: 1,
            }
        );
        assert_eq!(
            host.module_decision(1, "media.mic"),
            Decision::deny(ReasonCode::PolicyDenied)
        );
        assert_eq!(
            host.module_decision(1, "terminal"),
            Decision::allow(Constraints::unconstrained())
        );
        let expiry = host.prune(300);
        assert_eq!(expiry.expired, vec![[0x62; 16]]);
    }

    #[test]
    fn prune_removes_consumed_expired_grant_and_fails_closed() {
        let hub = Arc::new(EnforcementHub::new());
        let temp = TempDir::new("prune-consumed");
        let host = HostM1::open_ledger(hub.clone(), temp.audit_log());
        let mut signals = hub.subscribe();
        let request_id = [0x54; 16];
        let binding = grant_binding(request_id, "terminal", 200);
        host.track_grant(Some(51), binding.clone());
        assert_eq!(
            host.consume_grant(&binding, 100).unwrap(),
            ApprovalGrantOutcome::Allowed { consumed_at: 100 }
        );
        assert!(signals.try_recv().is_err());

        let report = host.prune(200);
        assert_eq!(report.expired, vec![request_id]);
        assert!(report.ledger_errors.is_empty());
        assert_eq!(
            signals.try_recv().expect("consumed grant expiry signal"),
            EnforcementSignal::ApprovalExpired {
                session_id: Some(51),
                module: "terminal".to_owned(),
                now: 200,
            }
        );
        assert_eq!(
            host.module_decision(51, "terminal"),
            Decision::deny(ReasonCode::ApprovalDenied)
        );
        assert!(host.prune(201).expired.is_empty());
    }

    #[test]
    fn opened_ledger_restores_single_use_across_host_restart() {
        let temp = TempDir::new("restart");
        let binding = grant_binding([0x99; 16], "terminal", 500);
        let intake = ApprovalOutcomeIntake::Approved {
            session_id: Some(1),
            grant: (&binding).into(),
            now: 100,
        };

        let hub = Arc::new(EnforcementHub::new());
        let first = HostM1::open_ledger(hub, temp.audit_log());
        assert!(first.ledger_available());
        assert!(first.apply_approval_intake(&intake).is_some());
        let consumed = first.consume_grant(&binding, 101).unwrap();
        assert_eq!(consumed, ApprovalGrantOutcome::Allowed { consumed_at: 101 });
        drop(first);

        let hub = Arc::new(EnforcementHub::new());
        let mut signals = hub.subscribe();
        let restored = HostM1::open_ledger(hub, temp.audit_log());
        assert!(restored.ledger_available());
        assert!(restored.apply_approval_intake(&intake).is_some());
        let replay = restored.consume_grant(&binding, 102).unwrap();
        assert_eq!(
            replay,
            ApprovalGrantOutcome::AlreadyConsumed { consumed_at: 101 }
        );
        assert_eq!(
            signals.try_recv().expect("restored replay signal"),
            EnforcementSignal::ApprovalExpired {
                session_id: Some(1),
                module: "terminal".to_owned(),
                now: 102,
            }
        );
        assert_eq!(
            restored.module_decision(1, "terminal"),
            Decision::deny(ReasonCode::ApprovalDenied)
        );
    }

    #[test]
    fn corrupt_ledger_on_open_fails_closed_for_grant_operations() {
        let temp = TempDir::new("corrupt-open");
        let grants_path = rete_audit::grant_ledger_path(&temp.audit_log());
        fs::write(&grants_path, b"\x00\x00\x00\x05garbage").unwrap();
        let hub = Arc::new(EnforcementHub::new());
        let host = HostM1::open_ledger(hub.clone(), temp.audit_log());
        assert!(!host.ledger_available());
        assert!(matches!(
            host.ledger(),
            Err(HostM1Error::LedgerUnavailable(_))
        ));

        let mut signals = hub.subscribe();
        let request_id = [0xAA; 16];
        let binding = grant_binding(request_id, "media.mic", 200);
        let intake = ApprovalOutcomeIntake::Approved {
            session_id: Some(3),
            grant: (&binding).into(),
            now: 50,
        };
        assert!(host.apply_approval_intake(&intake).is_none());
        assert_eq!(
            signals.try_recv().expect("approved fail-closed signal"),
            EnforcementSignal::ApprovalExpired {
                session_id: Some(3),
                module: "media.mic".to_owned(),
                now: 50,
            }
        );
        assert_eq!(
            host.module_decision(3, "media.mic"),
            Decision::deny(ReasonCode::ApprovalDenied)
        );

        host.track_grant(Some(4), binding.clone());
        let report = host.expire_tracked_grants(200);
        assert_eq!(report.expired, vec![request_id]);
        assert_eq!(report.ledger_errors.len(), 1);
        assert!(matches!(
            report.ledger_errors[0],
            HostM1Error::LedgerUnavailable(_)
        ));
        assert_eq!(
            host.module_decision(4, "media.mic"),
            Decision::deny(ReasonCode::ApprovalDenied)
        );

        let release_id = [0xBB; 16];
        host.track_grant(Some(5), grant_binding(release_id, "terminal", 300));
        let error = host.release_tracked_grant(release_id, 250).unwrap_err();
        assert!(matches!(error, HostM1Error::LedgerUnavailable(_)));
        assert_eq!(
            host.module_decision(5, "terminal"),
            Decision::deny(ReasonCode::ApprovalDenied)
        );
    }

    #[test]
    fn approved_outcome_from_fixture_transport_tracks_grant_for_expiry() {
        use rete_approval::{
            AdminCertificate, AdminRevocationList, ApprovalDecisionSignature, ApprovalTransport,
            DecisionValue, PollingResponse, RemoteApprovalChannel, RemoteApprovalConfig,
            TransportError,
        };

        struct FixedClock(u64);
        impl Clock for FixedClock {
            fn now_unix(&self) -> u64 {
                self.0
            }
        }
        struct NoSleep;
        impl Sleeper for NoSleep {
            fn sleep_secs(&mut self, _seconds: u64) {}
        }
        struct OneNonce(bool);
        impl PollNonceSource for OneNonce {
            fn next_nonce(&mut self) -> [u8; 16] {
                if self.0 {
                    [0x77; 16]
                } else {
                    self.0 = true;
                    [0x66; 16]
                }
            }
        }
        struct FixtureTransport(Vec<u8>);
        impl ApprovalTransport for FixtureTransport {
            fn register(
                &mut self,
                _endpoint: &Endpoint,
                _registration_payload: &[u8],
            ) -> Result<(), TransportError> {
                Ok(())
            }
            fn poll(
                &mut self,
                _endpoint: &Endpoint,
                _poll_auth_payload: &[u8],
            ) -> Result<Vec<u8>, TransportError> {
                Ok(self.0.clone())
            }
        }

        let org_id = OrgId::from_bytes([0xAA; 16]);
        let org_signer = Ed25519Signer::from_seed([0x31; 32]);
        let admin_signer = Ed25519Signer::from_seed([0x32; 32]);
        let host_signer = Ed25519Signer::from_seed([0x33; 32]);
        let pin = fixture_pin(org_id, &org_signer);
        let admin_key_id = derive_key_id(&Ed25519Crypto, &admin_signer.public_key());
        let now = 100;
        let expires_at = 160;
        let extension_id = catalog::extension_id("media.mic").unwrap_or(0x1001);
        let context = ApprovalContext::new(
            &Ed25519Crypto,
            RequestId::from_bytes([0x12; 16]),
            org_id,
            &host_signer.public_key(),
            [0x23; 16],
            extension_id,
            vec![0xA0],
            expires_at,
            "media.mic",
            [0x34; 32],
        )
        .unwrap();

        let unsigned_cert = AdminCertificate::new(
            org_id,
            admin_key_id,
            admin_signer.public_key(),
            1_000,
            Signature::from_bytes([0; 64]),
        );
        let cert_signature = org_signer.sign_message(&unsigned_cert.signing_input().unwrap());
        let certificate = AdminCertificate::new(
            org_id,
            admin_key_id,
            admin_signer.public_key(),
            1_000,
            cert_signature,
        );
        let unsigned_revocation =
            AdminRevocationList::new(now - 1, 1, Vec::new(), Signature::from_bytes([0; 64]));
        let revocation_signature =
            org_signer.sign_message(&unsigned_revocation.signing_input().unwrap());
        let revocation = AdminRevocationList::new(now - 1, 1, Vec::new(), revocation_signature);
        let unsigned_decision = ApprovalDecisionSignature::new(
            DecisionValue::Approve,
            admin_key_id,
            Signature::from_bytes([0; 64]),
        );
        let decision_signature =
            admin_signer.sign_message(&unsigned_decision.signing_input(&context).unwrap());
        let decision = ApprovalDecisionSignature::new(
            DecisionValue::Approve,
            admin_key_id,
            decision_signature,
        );
        let response = PollingResponse::new(Some(decision), certificate, revocation)
            .to_cbor()
            .unwrap();

        let mut channel = RemoteApprovalChannel::new(RemoteApprovalConfig::new(Endpoint::new(
            "https://org.example/approval",
        )));
        let mut transport = FixtureTransport(response);
        let clock = FixedClock(now);
        let mut sleeper = NoSleep;
        let mut nonces = OneNonce(false);
        let outcome = channel
            .await_decision(
                &context,
                &pin,
                &Ed25519Crypto,
                &host_signer,
                &mut transport,
                &clock,
                &mut sleeper,
                &mut nonces,
                now,
            )
            .unwrap();
        assert!(outcome.is_approved());

        let hub = Arc::new(EnforcementHub::new());
        let temp = TempDir::new("approved-expiry");
        let host = HostM1::open_ledger(hub.clone(), temp.audit_log());
        let mut signals = hub.subscribe();
        let session_id = 11;
        let pending = Decision::pending(ApprovalRequest {
            approver: Approver::OrgAdmin { org_id },
            module: ModuleId::new("media.mic"),
            peer: PeerKeyHash::zero(),
            params_hash: ParamsHash::zero(),
            expires_at,
        });
        let mut supervisor = SnapshotSupervisor::new(session_id, hub.audit_sink());
        supervisor.capture(ModuleKey::module("media.mic"), pending, now);
        let grant = host
            .apply_approval_outcome(Some(session_id), "media.mic", &outcome, now)
            .expect("approved outcome tracks grant");
        assert_eq!(grant.expires_at, expires_at);

        let report = host.expire_tracked_grants(expires_at);
        assert_eq!(report.expired, vec![grant.request_id]);
        assert!(report.ledger_errors.is_empty());
        let signal = signals.try_recv().expect("approval expiry signal");
        assert_eq!(
            signal,
            EnforcementSignal::ApprovalExpired {
                session_id: Some(session_id),
                module: "media.mic".to_owned(),
                now: expires_at,
            }
        );
        let terminations = supervisor.on_signal(&signal);
        assert_eq!(terminations.len(), 1);
        assert_eq!(
            terminations[0].exception,
            SnapshotExceptionKind::ApprovalExpired
        );
        assert_eq!(terminations[0].refusal_reason, ReasonCode::ApprovalDenied);
    }

    #[test]
    fn policy_deny_dispatches_on_policy_deny_once_per_transition() {
        use rete_module::manifest::{LifecycleHook, ModuleId};

        // Production seed manifests: terminal declares OnPolicyDeny and
        // media.mic declares no M1 hooks.
        let sink = Arc::new(super::super::lifecycle::RecordingSink::default());
        let manifests = rete_module::manifest::seeds::seed_manifests();
        let dispatcher = Arc::new(super::super::lifecycle::LifecycleDispatcher::new(
            manifests,
            sink.clone(),
        ));
        let host = HostM1::with_lifecycle(Arc::new(EnforcementHub::new()), dispatcher);

        host.apply_policy_decision(
            None,
            "terminal",
            Decision::deny(ReasonCode::PolicyDenied),
            10,
        );
        host.apply_policy_decision(
            None,
            "terminal",
            Decision::deny(ReasonCode::PolicyDenied),
            11,
        );
        let expected = vec![rete_module::lifecycle::LifecycleHookInvocation {
            module: ModuleId::new("terminal"),
            hook: LifecycleHook::OnPolicyDeny,
        }];
        assert_eq!(sink.take(), expected);

        host.apply_policy_decision(
            None,
            "terminal",
            Decision::deny(ReasonCode::ApprovalDenied),
            12,
        );
        assert!(sink.take().is_empty());

        host.apply_policy_decision(
            None,
            "terminal",
            Decision::allow(Constraints::unconstrained()),
            13,
        );
        host.apply_policy_decision(
            None,
            "terminal",
            Decision::deny(ReasonCode::PolicyDenied),
            14,
        );
        assert_eq!(sink.take(), expected);

        host.apply_policy_decision(
            None,
            "media.mic",
            Decision::deny(ReasonCode::PolicyDenied),
            15,
        );
        assert!(
            sink.take().is_empty(),
            "a module without OnPolicyDeny receives no invocation"
        );
    }

    #[test]
    fn grant_expiry_terminates_active_allow_after_consumption() {
        let hub = Arc::new(EnforcementHub::new());
        let temp = TempDir::new("expire-allow");
        let host = HostM1::open_ledger(hub.clone(), temp.audit_log());
        let mut signals = hub.subscribe();
        let session_id = 21;
        let now = 100;
        let expires_at = 160;
        let pending = pending_terminal(OrgId::from_bytes([0xAA; 16]), expires_at);
        host.apply_policy_decision(Some(session_id), "terminal", pending, now);
        assert!(signals.try_recv().is_ok(), "pending decision signal");

        let request_id = [0x31; 16];
        let binding = grant_binding(request_id, "terminal", expires_at);
        let intake = ApprovalOutcomeIntake::Approved {
            session_id: Some(session_id),
            grant: (&binding).into(),
            now,
        };
        assert!(host.apply_approval_intake(&intake).is_some());
        assert_eq!(
            signals.try_recv().expect("approved allow signal"),
            EnforcementSignal::PolicyDecision {
                session_id: Some(session_id),
                module: "terminal".to_owned(),
                decision: Decision::allow(Constraints::unconstrained()),
                now,
            }
        );
        assert_eq!(
            host.module_decision(session_id, "terminal"),
            Decision::allow(Constraints::unconstrained())
        );

        // Consumption keeps the grant tracked so later expiry still targets
        // the active Allow snapshot.
        assert_eq!(
            host.consume_grant(&binding, now + 1).unwrap(),
            ApprovalGrantOutcome::Allowed {
                consumed_at: now + 1
            }
        );
        assert!(signals.try_recv().is_err(), "consumption emits no signal");

        let mut supervisor = SnapshotSupervisor::new(session_id, hub.audit_sink());
        supervisor.capture(
            ModuleKey::module("terminal"),
            Decision::allow(Constraints::unconstrained()),
            now + 1,
        );
        let report = host.expire_tracked_grants(expires_at);
        assert_eq!(report.expired, vec![request_id]);
        assert!(report.ledger_errors.is_empty());
        let signal = signals.try_recv().expect("grant expiry signal");
        assert_eq!(
            signal,
            EnforcementSignal::ApprovalExpired {
                session_id: Some(session_id),
                module: "terminal".to_owned(),
                now: expires_at,
            }
        );
        assert_eq!(
            host.module_decision(session_id, "terminal"),
            Decision::deny(ReasonCode::ApprovalDenied)
        );
    }

    #[test]
    fn grant_release_after_approval_terminates_active_allow() {
        let hub = Arc::new(EnforcementHub::new());
        let temp = TempDir::new("release-allow");
        let host = HostM1::open_ledger(hub.clone(), temp.audit_log());
        let mut signals = hub.subscribe();
        let session_id = 22;
        let now = 100;
        let expires_at = 160;
        host.apply_policy_decision(
            Some(session_id),
            "terminal",
            pending_terminal(OrgId::from_bytes([0xAA; 16]), expires_at),
            now,
        );
        assert!(signals.try_recv().is_ok(), "pending decision signal");
        let request_id = [0x32; 16];
        let binding = grant_binding(request_id, "terminal", expires_at);
        let intake = ApprovalOutcomeIntake::Approved {
            session_id: Some(session_id),
            grant: (&binding).into(),
            now,
        };
        assert!(host.apply_approval_intake(&intake).is_some());
        assert_eq!(
            signals.try_recv().expect("approved allow signal"),
            EnforcementSignal::PolicyDecision {
                session_id: Some(session_id),
                module: "terminal".to_owned(),
                decision: Decision::allow(Constraints::unconstrained()),
                now,
            }
        );

        let verdict = host.release_tracked_grant(request_id, now + 1).unwrap();
        assert_eq!(
            verdict,
            CancelVerdict::Cancelled {
                cancelled_at: now + 1
            }
        );
        assert_eq!(
            signals.try_recv().expect("release approval expiry signal"),
            EnforcementSignal::ApprovalExpired {
                session_id: Some(session_id),
                module: "terminal".to_owned(),
                now: now + 1,
            }
        );
        assert_eq!(
            host.module_decision(session_id, "terminal"),
            Decision::deny(ReasonCode::ApprovalDenied)
        );
    }

    #[test]
    fn approved_pending_decision_becomes_allow_and_notifies_pending_snapshot() {
        let hub = Arc::new(EnforcementHub::new());
        let temp = TempDir::new("approved-allow");
        let host = HostM1::open_ledger(hub.clone(), temp.audit_log());
        let mut signals = hub.subscribe();
        let session_id = 23;
        let now = 200;
        let expires_at = 260;
        let pending = Decision::pending_with_constraints(
            ApprovalRequest {
                approver: Approver::OrgAdmin {
                    org_id: OrgId::from_bytes([0xAA; 16]),
                },
                module: ModuleId::new("terminal"),
                peer: PeerKeyHash::zero(),
                params_hash: ParamsHash::zero(),
                expires_at,
            },
            Constraints::read_only(),
        );
        host.apply_policy_decision(Some(session_id), "terminal", pending.clone(), now);
        assert_eq!(
            signals.try_recv().expect("pending decision signal"),
            EnforcementSignal::PolicyDecision {
                session_id: Some(session_id),
                module: "terminal".to_owned(),
                decision: pending.clone(),
                now,
            }
        );
        let mut supervisor = SnapshotSupervisor::new(session_id, hub.audit_sink());
        supervisor.capture(ModuleKey::module("terminal"), pending, now);

        let request_id = [0x33; 16];
        let binding = grant_binding(request_id, "terminal", expires_at);
        let intake = ApprovalOutcomeIntake::Approved {
            session_id: Some(session_id),
            grant: (&binding).into(),
            now,
        };
        let grant = host
            .apply_approval_intake(&intake)
            .expect("approved outcome tracks grant");
        assert_eq!(grant.request_id, request_id);
        let signal = signals.try_recv().expect("approved allow notification");
        assert_eq!(
            signal,
            EnforcementSignal::PolicyDecision {
                session_id: Some(session_id),
                module: "terminal".to_owned(),
                decision: Decision::allow(Constraints::read_only()),
                now,
            }
        );
        assert!(
            supervisor.on_signal(&signal).is_empty(),
            "approval allow must not terminate the pending snapshot"
        );
        assert_eq!(
            host.module_decision(session_id, "terminal"),
            Decision::allow(Constraints::read_only())
        );
        assert_eq!(
            host.consume_grant(&grant, now + 1).unwrap(),
            ApprovalGrantOutcome::Allowed {
                consumed_at: now + 1
            }
        );
    }

    #[test]
    fn stale_session_allow_does_not_mask_newer_host_deny() {
        let hub = Arc::new(EnforcementHub::new());
        let host = HostM1::new(hub);
        host.apply_policy_decision(
            Some(9),
            "terminal",
            Decision::allow(Constraints::unconstrained()),
            100,
        );
        host.apply_policy_decision(
            None,
            "terminal",
            Decision::deny(ReasonCode::PolicyDenied),
            200,
        );
        assert_eq!(
            host.module_decision(9, "terminal"),
            Decision::deny(ReasonCode::PolicyDenied)
        );
        assert_eq!(
            host.module_decision(10, "terminal"),
            Decision::deny(ReasonCode::PolicyDenied)
        );

        // A late session-scoped allow older than the host deny stays stale.
        host.apply_policy_decision(
            Some(11),
            "clipboard.text-image",
            Decision::allow(Constraints::unconstrained()),
            150,
        );
        host.apply_policy_decision(
            None,
            "clipboard.text-image",
            Decision::deny(ReasonCode::PolicyDenied),
            250,
        );
        assert_eq!(
            host.module_decision(11, "clipboard.text-image"),
            Decision::deny(ReasonCode::PolicyDenied)
        );

        // An out-of-order host-wide evaluation cannot overwrite the newer
        // host deny.
        host.apply_policy_decision(
            None,
            "terminal",
            Decision::allow(Constraints::unconstrained()),
            150,
        );
        assert_eq!(
            host.module_decision(9, "terminal"),
            Decision::deny(ReasonCode::PolicyDenied)
        );

        // At the same timestamp deny keeps precedence across scopes.
        host.apply_policy_decision(
            Some(12),
            "media.mic",
            Decision::allow(Constraints::unconstrained()),
            300,
        );
        host.apply_policy_decision(
            None,
            "media.mic",
            Decision::deny(ReasonCode::PolicyDenied),
            300,
        );
        assert_eq!(
            host.module_decision(12, "media.mic"),
            Decision::deny(ReasonCode::PolicyDenied)
        );
    }

    #[test]
    fn accepted_bundle_updates_future_decisions_without_running_directive() {
        let org_id = OrgId::from_bytes([0xC1; 16]);
        let org_signer = Ed25519Signer::from_seed([0x51; 32]);
        let device_signer = Ed25519Signer::from_seed([0x52; 32]);
        let device_id = derive_device_id(&Ed25519Crypto, &device_signer.public_key());
        let now = 30_000;
        let hub = Arc::new(EnforcementHub::new());
        let host = HostM1::new(hub.clone());
        let mut signals = hub.subscribe();
        let payload = signed_bundle(
            org_id,
            *device_id.as_bytes(),
            1,
            now,
            &org_signer,
            "terminal",
            BundleAction::Deny,
        );
        let intake = PolicyBundleIntake {
            now,
            session_id: None,
            org_id: *org_id.as_bytes(),
            device_id: *device_id.as_bytes(),
            groups: Vec::new(),
            pin_org_id: *org_id.as_bytes(),
            pin_public_key: *org_signer.public_key().as_bytes(),
            payload,
            running_modules: Vec::new(),
            local_policy: LocalPolicyIntake::Allow,
            peer_id: None,
            revocation: RevocationIntake::default(),
            audit_available: true,
            entitlement: EntitlementIntake::Valid,
        };
        let receipt = host
            .receive_policy_bundle_intake(&intake)
            .expect("intake context is valid");
        assert!(
            receipt.accepted,
            "unexpected rejection: {:?}",
            receipt.rejection
        );
        assert!(
            signals.try_recv().is_err(),
            "no running module directive is emitted"
        );

        // Both existing and future sessions observe the stored deny instead
        // of defaulting to an unconstrained allow.
        assert_eq!(
            host.module_decision(1, "terminal"),
            Decision::deny(ReasonCode::PolicyDenied)
        );
        assert_eq!(
            host.module_decision(2, "terminal"),
            Decision::deny(ReasonCode::PolicyDenied)
        );
        assert_eq!(
            host.module_decision(3, "media.mic"),
            Decision::allow(Constraints::unconstrained())
        );
    }

    #[test]
    fn host_wide_bundle_deny_propagates_to_every_active_session() {
        let org_id = OrgId::from_bytes([0xC2; 16]);
        let org_signer = Ed25519Signer::from_seed([0x61; 32]);
        let device_signer = Ed25519Signer::from_seed([0x62; 32]);
        let device_id = derive_device_id(&Ed25519Crypto, &device_signer.public_key());
        let now = 40_000;
        let hub = Arc::new(EnforcementHub::new());
        let host = HostM1::new(hub.clone());
        let mut signals = hub.subscribe();
        let mut first = SnapshotSupervisor::new(1, hub.audit_sink());
        let mut second = SnapshotSupervisor::new(2, hub.audit_sink());
        first.capture(
            ModuleKey::module("terminal"),
            Decision::allow(Constraints::unconstrained()),
            now,
        );
        second.capture(
            ModuleKey::module("terminal"),
            Decision::allow(Constraints::unconstrained()),
            now,
        );
        let payload = signed_bundle(
            org_id,
            *device_id.as_bytes(),
            1,
            now,
            &org_signer,
            "terminal",
            BundleAction::Deny,
        );
        let intake = PolicyBundleIntake {
            now,
            session_id: None,
            org_id: *org_id.as_bytes(),
            device_id: *device_id.as_bytes(),
            groups: Vec::new(),
            pin_org_id: *org_id.as_bytes(),
            pin_public_key: *org_signer.public_key().as_bytes(),
            payload,
            running_modules: vec!["terminal".to_owned()],
            local_policy: LocalPolicyIntake::Allow,
            peer_id: None,
            revocation: RevocationIntake::default(),
            audit_available: true,
            entitlement: EntitlementIntake::Valid,
        };
        let receipt = host
            .receive_policy_bundle_intake(&intake)
            .expect("intake context is valid");
        assert!(
            receipt.accepted,
            "unexpected rejection: {:?}",
            receipt.rejection
        );
        let signal = signals.try_recv().expect("immediate deny signal");
        assert_eq!(
            signal,
            EnforcementSignal::PolicyDecision {
                session_id: None,
                module: "terminal".to_owned(),
                decision: Decision::deny(ReasonCode::PolicyDenied),
                now,
            }
        );
        assert_eq!(first.on_signal(&signal).len(), 1);
        assert_eq!(second.on_signal(&signal).len(), 1);
        for session_id in [1, 2, 3] {
            assert_eq!(
                host.module_decision(session_id, "terminal"),
                Decision::deny(ReasonCode::PolicyDenied)
            );
        }
    }

    #[test]
    fn policy_stale_transition_updates_future_snapshot_decisions() {
        let hub = Arc::new(EnforcementHub::new());
        let host = HostM1::new(hub.clone());
        let mut signals = hub.subscribe();
        host.apply_policy_decision(
            Some(5),
            "terminal",
            Decision::allow(Constraints::unconstrained()),
            100,
        );
        assert!(signals.try_recv().is_ok());
        host.apply_policy_decision(
            None,
            "media.mic",
            Decision::allow(Constraints::unconstrained()),
            100,
        );
        assert!(signals.try_recv().is_ok());

        host.propagate_policy_stale(None, StalePolicyState::ExpiredBeyondRetention, 500);
        assert_eq!(
            signals.try_recv().expect("policy stale signal"),
            EnforcementSignal::PolicyStale {
                session_id: None,
                state: StalePolicyState::ExpiredBeyondRetention,
                now: 500,
            }
        );
        assert_eq!(
            host.module_decision(5, "terminal"),
            Decision::deny(ReasonCode::PolicyDenied)
        );
        assert_eq!(
            host.module_decision(6, "terminal"),
            Decision::deny(ReasonCode::PolicyDenied)
        );
        assert_eq!(
            host.module_decision(7, "media.mic"),
            Decision::deny(ReasonCode::PolicyDenied)
        );
        assert_eq!(
            host.module_decision(7, "session.diagnostics"),
            Decision::allow(Constraints::unconstrained())
        );

        // A fresh transition clears the stale deny for future snapshots, and a
        // session-scoped stale transition stays session scoped.
        host.propagate_policy_stale(None, StalePolicyState::Fresh, 600);
        assert!(signals.try_recv().is_ok());
        assert_eq!(
            host.module_decision(6, "terminal"),
            Decision::allow(Constraints::unconstrained())
        );
        host.propagate_policy_stale(Some(8), StalePolicyState::ExpiredBeyondRetention, 700);
        assert!(signals.try_recv().is_ok());
        assert_eq!(
            host.module_decision(8, "terminal"),
            Decision::deny(ReasonCode::PolicyDenied)
        );
        assert_eq!(
            host.module_decision(9, "terminal"),
            Decision::allow(Constraints::unconstrained())
        );
    }

    #[test]
    fn verified_policy_bundle_deny_dispatches_on_policy_deny_hook() {
        use rete_module::manifest::{LifecycleHook, ModuleId};

        let org_id = OrgId::from_bytes([0x51; 16]);
        let org_signer = Ed25519Signer::from_seed([0x33; 32]);
        let device_signer = Ed25519Signer::from_seed([0x44; 32]);
        let pin = fixture_pin(org_id, &org_signer);
        let device_id = derive_device_id(&Ed25519Crypto, &device_signer.public_key());
        let now = 20_000;

        let sink = Arc::new(super::super::lifecycle::RecordingSink::default());
        let manifests = super::super::lifecycle::fixture_manifests(&[(
            "terminal",
            &[LifecycleHook::OnPolicyDeny],
        )]);
        let dispatcher = Arc::new(super::super::lifecycle::LifecycleDispatcher::new(
            manifests,
            sink.clone(),
        ));
        let host = HostM1::with_lifecycle(Arc::new(EnforcementHub::new()), dispatcher);

        let context = PolicyVerifyContext::new(now, org_id, device_id, &[], &pin);
        let payload = signed_bundle(
            org_id,
            *device_id.as_bytes(),
            1,
            now,
            &org_signer,
            "terminal",
            BundleAction::Deny,
        );
        let revocation = RevocationInput::default();
        let enforcement = PolicyEnforcementRequest {
            now,
            device_id,
            running_modules: &["terminal"],
            local_policy: LocalPolicyAction::Allow,
            peer_id: None,
            revocation: &revocation,
            audit: AuditAvailability::Available,
            entitlement: EntitlementState::Valid,
        };
        let outcome =
            host.receive_policy_bundle(&Ed25519Crypto, &context, &payload, &enforcement, Some(7));
        assert!(
            outcome.is_accepted(),
            "fixture bundle must verify: {:?}",
            outcome.rejection()
        );
        assert_eq!(
            sink.take(),
            vec![rete_module::lifecycle::LifecycleHookInvocation {
                module: ModuleId::new("terminal"),
                hook: LifecycleHook::OnPolicyDeny,
            }]
        );
    }

    #[test]
    fn peer_allowlists_follow_each_sessions_authenticated_peer() {
        let org_id = OrgId::from_bytes([0xD1; 16]);
        let org_signer = Ed25519Signer::from_seed([0x21; 32]);
        let device_signer = Ed25519Signer::from_seed([0x22; 32]);
        let device_id = derive_device_id(&Ed25519Crypto, &device_signer.public_key());
        let peer_a_signer = Ed25519Signer::from_seed([0x23; 32]);
        let peer_b_signer = Ed25519Signer::from_seed([0x24; 32]);
        let peer_a = derive_device_id(&Ed25519Crypto, &peer_a_signer.public_key());
        let peer_b = derive_device_id(&Ed25519Crypto, &peer_b_signer.public_key());
        let now = 50_000;

        let hub = Arc::new(EnforcementHub::new());
        let host = HostM1::new(hub);
        host.register_session_peer(1, peer_a);
        host.register_session_peer(2, peer_b);

        let pin = fixture_pin(org_id, &org_signer);
        let context = PolicyVerifyContext::new(now, org_id, device_id, &[], &pin);
        let payload = signed_bundle_peer_allowlist(
            org_id,
            *device_id.as_bytes(),
            1,
            now,
            &org_signer,
            "terminal",
            vec![*peer_a.as_bytes()],
        );
        let revocation = RevocationInput::default();
        let enforcement = PolicyEnforcementRequest {
            now,
            device_id,
            running_modules: &[],
            local_policy: LocalPolicyAction::Allow,
            // The last bundle intake carries peer B; per-session allowlists
            // must not use it for sessions admitted with different peers.
            peer_id: Some(peer_b),
            revocation: &revocation,
            audit: AuditAvailability::Available,
            entitlement: EntitlementState::Valid,
        };
        let outcome =
            host.receive_policy_bundle(&Ed25519Crypto, &context, &payload, &enforcement, None);
        assert!(outcome.is_accepted(), "{:?}", outcome.rejection());

        assert_eq!(
            host.module_decision(1, "terminal"),
            Decision::allow(Constraints::unconstrained())
        );
        assert_eq!(
            host.module_decision(2, "terminal"),
            Decision::deny(ReasonCode::PolicyDenied)
        );
        assert_eq!(
            host.module_decision(3, "terminal"),
            Decision::deny(ReasonCode::PolicyDenied),
            "an unregistered controller cannot satisfy a peer allowlist"
        );

        let request = PolicyEvaluationRequest {
            now,
            device_id,
            module: "terminal",
            phase: EvaluationPhase::NextSession,
            local_policy: LocalPolicyAction::Allow,
            peer_id: Some(peer_b),
            revocation: &revocation,
            audit: AuditAvailability::Available,
            entitlement: EntitlementState::Valid,
        };
        assert_eq!(
            host.evaluate_policy_decision(Some(1), &request).unwrap(),
            Decision::allow(Constraints::unconstrained())
        );
    }

    #[test]
    fn gate_admission_records_authenticated_peer_for_policy_allowlist() {
        use rete_link::host::{Admission, Admitted, Gate};
        use rete_proto::handshake::SessionMode;
        use rete_proto::session::QualitySettings;

        let org_id = OrgId::from_bytes([0xD2; 16]);
        let org_signer = Ed25519Signer::from_seed([0x31; 32]);
        let device_signer = Ed25519Signer::from_seed([0x32; 32]);
        let device_id = derive_device_id(&Ed25519Crypto, &device_signer.public_key());
        let peer_a_signer = Ed25519Signer::from_seed([0x33; 32]);
        let peer_b_signer = Ed25519Signer::from_seed([0x34; 32]);
        let peer_a = derive_device_id(&Ed25519Crypto, &peer_a_signer.public_key());
        let now = 60_000;

        let gate = super::super::gate::DesktopGate::load_for_test(crate::status::new_hub());
        let admitted = |key: [u8; 32]| Admitted {
            key,
            name: "controller".to_owned(),
            os: "test".to_owned(),
            safety: "000-000".to_owned(),
            admission: Admission::Known,
            settings: QualitySettings::default(),
            audio: false,
            view: Vec::new(),
            privacy: false,
            mode: SessionMode::Desktop,
            extension_position: None,
        };
        let ip = "127.0.0.1".parse().unwrap();
        gate.admitted(1, ip, &admitted(*peer_a_signer.public_key().as_bytes()));
        gate.admitted(2, ip, &admitted(*peer_b_signer.public_key().as_bytes()));

        let payload = signed_bundle_peer_allowlist(
            org_id,
            *device_id.as_bytes(),
            1,
            now,
            &org_signer,
            "media.mic",
            vec![*peer_a.as_bytes()],
        );
        let intake = PolicyBundleIntake {
            now,
            session_id: None,
            org_id: *org_id.as_bytes(),
            device_id: *device_id.as_bytes(),
            groups: Vec::new(),
            pin_org_id: *org_id.as_bytes(),
            pin_public_key: *org_signer.public_key().as_bytes(),
            payload,
            running_modules: Vec::new(),
            local_policy: LocalPolicyIntake::Allow,
            peer_id: Some(
                *derive_device_id(&Ed25519Crypto, &peer_b_signer.public_key()).as_bytes(),
            ),
            revocation: RevocationIntake::default(),
            audit_available: true,
            entitlement: EntitlementIntake::Valid,
        };
        let receipt = gate
            .receive_policy_bundle_intake(&intake)
            .expect("intake context is valid");
        assert!(receipt.accepted, "{:?}", receipt.rejection);
        assert_eq!(
            Gate::module_decision(&*gate, 1, "media.mic"),
            Decision::allow(Constraints::unconstrained())
        );
        assert_eq!(
            Gate::module_decision(&*gate, 2, "media.mic"),
            Decision::deny(ReasonCode::PolicyDenied)
        );
        assert_eq!(
            Gate::module_decision(&*gate, 3, "media.mic"),
            Decision::deny(ReasonCode::PolicyDenied)
        );
    }

    #[test]
    fn release_of_consumed_grant_keeps_tracking_until_expiry() {
        let hub = Arc::new(EnforcementHub::new());
        let temp = TempDir::new("release-consumed");
        let host = HostM1::open_ledger(hub.clone(), temp.audit_log());
        let mut signals = hub.subscribe();
        let session_id = 24;
        let now = 100;
        let expires_at = 160;
        let pending = pending_terminal(OrgId::from_bytes([0xAA; 16]), expires_at);
        host.apply_policy_decision(Some(session_id), "terminal", pending, now);
        assert!(signals.try_recv().is_ok(), "pending decision signal");

        let request_id = [0x36; 16];
        let binding = grant_binding(request_id, "terminal", expires_at);
        let intake = ApprovalOutcomeIntake::Approved {
            session_id: Some(session_id),
            grant: (&binding).into(),
            now,
        };
        assert!(host.apply_approval_intake(&intake).is_some());
        assert!(signals.try_recv().is_ok(), "approved allow signal");
        assert_eq!(
            host.consume_grant(&binding, now + 1).unwrap(),
            ApprovalGrantOutcome::Allowed {
                consumed_at: now + 1
            }
        );
        assert_eq!(
            host.module_decision(session_id, "terminal"),
            Decision::allow(Constraints::unconstrained())
        );

        assert_eq!(
            host.release_tracked_grant(request_id, now + 2).unwrap(),
            CancelVerdict::AlreadyConsumed {
                consumed_at: now + 1
            }
        );
        assert!(signals.try_recv().is_err(), "consumed release stays active");
        assert_eq!(
            host.module_decision(session_id, "terminal"),
            Decision::allow(Constraints::unconstrained())
        );

        let report = host.expire_tracked_grants(expires_at);
        assert_eq!(report.expired, vec![request_id]);
        assert!(report.ledger_errors.is_empty());
        assert_eq!(
            signals.try_recv().expect("consumed grant expiry signal"),
            EnforcementSignal::ApprovalExpired {
                session_id: Some(session_id),
                module: "terminal".to_owned(),
                now: expires_at,
            }
        );
        assert_eq!(
            host.module_decision(session_id, "terminal"),
            Decision::deny(ReasonCode::ApprovalDenied)
        );
    }

    #[test]
    fn stale_policy_overrides_newer_unconstrained_allow_but_keeps_constrained_allow() {
        let hub = Arc::new(EnforcementHub::new());
        let host = HostM1::new(hub.clone());
        let mut signals = hub.subscribe();
        host.propagate_policy_stale(None, StalePolicyState::ExpiredBeyondRetention, 500);
        assert!(signals.try_recv().is_ok(), "stale signal");

        host.apply_policy_decision(
            Some(9),
            "terminal",
            Decision::allow(Constraints::unconstrained()),
            600,
        );
        assert_eq!(
            host.module_decision(9, "terminal"),
            Decision::deny(ReasonCode::PolicyDenied),
            "stale policy is a state filter, not an older timestamped event"
        );
        assert_eq!(
            signals.try_recv().expect("effective decision signal"),
            EnforcementSignal::PolicyDecision {
                session_id: Some(9),
                module: "terminal".to_owned(),
                decision: Decision::deny(ReasonCode::PolicyDenied),
                now: 600,
            }
        );

        host.apply_policy_decision(
            Some(10),
            "terminal",
            Decision::allow(Constraints::read_only()),
            700,
        );
        assert_eq!(
            host.module_decision(10, "terminal"),
            Decision::allow(Constraints::read_only())
        );
        host.apply_policy_decision(
            Some(11),
            "session.diagnostics",
            Decision::allow(Constraints::unconstrained()),
            700,
        );
        assert_eq!(
            host.module_decision(11, "session.diagnostics"),
            Decision::allow(Constraints::unconstrained())
        );

        host.propagate_policy_stale(None, StalePolicyState::Fresh, 900);
        assert_eq!(
            host.module_decision(9, "terminal"),
            Decision::allow(Constraints::unconstrained())
        );
    }

    struct DecisionSnapshotSink {
        session_id: u64,
        host: std::sync::Mutex<Option<Arc<HostM1>>>,
        snapshots: std::sync::Mutex<Vec<(Decision, Decision)>>,
    }

    impl super::super::lifecycle::LifecycleHookSink for DecisionSnapshotSink {
        fn invoked(&self, _invocation: &rete_module::lifecycle::LifecycleHookInvocation) {
            let host = self.host.lock().unwrap().clone();
            if let Some(host) = host {
                let terminal = host.module_decision(self.session_id, "terminal");
                let mic = host.module_decision(self.session_id, "media.mic");
                self.snapshots.lock().unwrap().push((terminal, mic));
            }
        }
    }

    #[test]
    fn policy_bundle_commit_is_atomic_before_lifecycle_and_signals() {
        use rete_module::manifest::LifecycleHook;

        let org_id = OrgId::from_bytes([0xD3; 16]);
        let org_signer = Ed25519Signer::from_seed([0x41; 32]);
        let device_signer = Ed25519Signer::from_seed([0x42; 32]);
        let device_id = derive_device_id(&Ed25519Crypto, &device_signer.public_key());
        let pin = fixture_pin(org_id, &org_signer);
        let session_id = 31;
        let hub = Arc::new(EnforcementHub::new());
        let sink = Arc::new(DecisionSnapshotSink {
            session_id,
            host: std::sync::Mutex::new(None),
            snapshots: std::sync::Mutex::new(Vec::new()),
        });
        let dispatcher = Arc::new(super::super::lifecycle::LifecycleDispatcher::new(
            super::super::lifecycle::fixture_manifests(&[(
                "terminal",
                &[LifecycleHook::OnPolicyDeny],
            )]),
            sink.clone(),
        ));
        let host = Arc::new(HostM1::with_lifecycle(hub.clone(), dispatcher));
        *sink.host.lock().unwrap() = Some(host.clone());
        let revocation = RevocationInput::default();

        let allow_payload = signed_bundle_actions(
            org_id,
            *device_id.as_bytes(),
            1,
            100,
            &org_signer,
            &[
                ("terminal", BundleAction::Allow),
                ("media.mic", BundleAction::Allow),
            ],
        );
        let allow_context = PolicyVerifyContext::new(100, org_id, device_id, &[], &pin);
        let allow_enforcement = PolicyEnforcementRequest {
            now: 100,
            device_id,
            running_modules: &[],
            local_policy: LocalPolicyAction::Allow,
            peer_id: None,
            revocation: &revocation,
            audit: AuditAvailability::Available,
            entitlement: EntitlementState::Valid,
        };
        assert!(
            host.receive_policy_bundle(
                &Ed25519Crypto,
                &allow_context,
                &allow_payload,
                &allow_enforcement,
                Some(session_id),
            )
            .is_accepted()
        );
        host.apply_policy_decision(
            Some(session_id),
            "terminal",
            Decision::allow(Constraints::unconstrained()),
            200,
        );
        host.apply_policy_decision(
            Some(session_id),
            "media.mic",
            Decision::allow(Constraints::unconstrained()),
            200,
        );

        let deny_payload = signed_bundle_actions(
            org_id,
            *device_id.as_bytes(),
            2,
            300,
            &org_signer,
            &[
                ("terminal", BundleAction::Deny),
                ("media.mic", BundleAction::Deny),
            ],
        );
        let deny_context = PolicyVerifyContext::new(300, org_id, device_id, &[], &pin);
        let deny_enforcement = PolicyEnforcementRequest {
            now: 300,
            device_id,
            running_modules: &["terminal", "media.mic"],
            local_policy: LocalPolicyAction::Allow,
            peer_id: None,
            revocation: &revocation,
            audit: AuditAvailability::Available,
            entitlement: EntitlementState::Valid,
        };
        assert!(
            host.receive_policy_bundle(
                &Ed25519Crypto,
                &deny_context,
                &deny_payload,
                &deny_enforcement,
                Some(session_id),
            )
            .is_accepted()
        );

        let snapshots = sink.snapshots.lock().unwrap().clone();
        assert!(
            !snapshots.is_empty(),
            "OnPolicyDeny hook must observe state"
        );
        for (terminal, mic) in snapshots {
            assert_eq!(terminal, Decision::deny(ReasonCode::PolicyDenied));
            assert_eq!(
                mic,
                Decision::deny(ReasonCode::PolicyDenied),
                "all bundle directives must commit before any hook runs"
            );
        }
        assert_eq!(
            host.module_decision(session_id, "terminal"),
            Decision::deny(ReasonCode::PolicyDenied)
        );
        assert_eq!(
            host.module_decision(session_id, "media.mic"),
            Decision::deny(ReasonCode::PolicyDenied)
        );
    }

    #[test]
    fn applied_policy_decision_broadcasts_effective_scope_decision() {
        let hub = Arc::new(EnforcementHub::new());
        let host = HostM1::new(hub.clone());
        let mut signals = hub.subscribe();

        host.apply_policy_decision(
            None,
            "terminal",
            Decision::deny(ReasonCode::PolicyDenied),
            300,
        );
        assert!(signals.try_recv().is_ok(), "host-wide deny signal");

        // An older session allow must not broadcast an Allow over the newer
        // host-wide deny.
        host.apply_policy_decision(
            Some(9),
            "terminal",
            Decision::allow(Constraints::unconstrained()),
            200,
        );
        assert_eq!(
            signals.try_recv().expect("effective decision signal"),
            EnforcementSignal::PolicyDecision {
                session_id: Some(9),
                module: "terminal".to_owned(),
                decision: Decision::deny(ReasonCode::PolicyDenied),
                now: 200,
            }
        );
        assert_eq!(
            host.module_decision(9, "terminal"),
            Decision::deny(ReasonCode::PolicyDenied)
        );

        // At the same timestamp deny precedence also resolves to Deny.
        host.apply_policy_decision(
            None,
            "media.mic",
            Decision::deny(ReasonCode::PolicyDenied),
            400,
        );
        assert!(signals.try_recv().is_ok());
        host.apply_policy_decision(
            Some(12),
            "media.mic",
            Decision::allow(Constraints::unconstrained()),
            400,
        );
        assert_eq!(
            signals.try_recv().expect("tie decision signal"),
            EnforcementSignal::PolicyDecision {
                session_id: Some(12),
                module: "media.mic".to_owned(),
                decision: Decision::deny(ReasonCode::PolicyDenied),
                now: 400,
            }
        );

        // A stale older update for the same scope is ignored without a
        // superseded broadcast.
        host.apply_policy_decision(
            Some(9),
            "clipboard.text-image",
            Decision::allow(Constraints::unconstrained()),
            500,
        );
        assert!(signals.try_recv().is_ok());
        host.apply_policy_decision(
            Some(9),
            "clipboard.text-image",
            Decision::deny(ReasonCode::PolicyDenied),
            400,
        );
        assert!(signals.try_recv().is_err());
        assert_eq!(
            host.module_decision(9, "clipboard.text-image"),
            Decision::allow(Constraints::unconstrained())
        );

        // A newer host-wide allow resolves an older session deny to Allow.
        host.apply_policy_decision(
            None,
            "clipboard.files",
            Decision::allow(Constraints::unconstrained()),
            600,
        );
        assert!(signals.try_recv().is_ok());
        host.apply_policy_decision(
            Some(13),
            "clipboard.files",
            Decision::deny(ReasonCode::PolicyDenied),
            500,
        );
        assert_eq!(
            signals.try_recv().expect("effective allow signal"),
            EnforcementSignal::PolicyDecision {
                session_id: Some(13),
                module: "clipboard.files".to_owned(),
                decision: Decision::allow(Constraints::unconstrained()),
                now: 500,
            }
        );
    }

    #[test]
    fn propagate_policy_stale_ignores_older_updates_per_scope() {
        let hub = Arc::new(EnforcementHub::new());
        let host = HostM1::new(hub.clone());
        let mut signals = hub.subscribe();

        host.propagate_policy_stale(None, StalePolicyState::ExpiredBeyondRetention, 500);
        assert_eq!(
            signals.try_recv().expect("stale signal"),
            EnforcementSignal::PolicyStale {
                session_id: None,
                state: StalePolicyState::ExpiredBeyondRetention,
                now: 500,
            }
        );
        host.propagate_policy_stale(None, StalePolicyState::Fresh, 400);
        assert!(
            signals.try_recv().is_err(),
            "older stale update must not broadcast"
        );
        assert_eq!(
            host.module_decision(9, "terminal"),
            Decision::deny(ReasonCode::PolicyDenied)
        );

        host.propagate_policy_stale(None, StalePolicyState::Fresh, 600);
        assert!(signals.try_recv().is_ok());
        assert_eq!(
            host.module_decision(9, "terminal"),
            Decision::allow(Constraints::unconstrained())
        );

        host.propagate_policy_stale(Some(8), StalePolicyState::ExpiredBeyondRetention, 700);
        assert!(signals.try_recv().is_ok());
        host.propagate_policy_stale(Some(8), StalePolicyState::Fresh, 650);
        assert!(
            signals.try_recv().is_err(),
            "per-scope older stale update must not broadcast"
        );
        assert_eq!(
            host.module_decision(8, "terminal"),
            Decision::deny(ReasonCode::PolicyDenied)
        );
        assert_eq!(
            host.module_decision(9, "terminal"),
            Decision::allow(Constraints::unconstrained())
        );
    }

    #[test]
    fn clipboard_files_policy_approval_and_non_risky_stale_semantics() {
        let hub = Arc::new(EnforcementHub::new());
        let temp = TempDir::new("clipboard-files-policy");
        let host = HostM1::open_ledger(hub.clone(), temp.audit_log());
        let mut signals = hub.subscribe();
        let session_id = 55;
        let now = 900;

        let pending = Decision::pending_with_constraints(
            ApprovalRequest {
                approver: Approver::HostUser,
                module: ModuleId::new("clipboard.files"),
                peer: PeerKeyHash::zero(),
                params_hash: ParamsHash::zero(),
                expires_at: 960,
            },
            Constraints::read_only(),
        );
        host.apply_policy_decision(Some(session_id), "clipboard.files", pending, now);
        assert_eq!(
            signals.try_recv().expect("pending decision signal"),
            EnforcementSignal::PolicyDecision {
                session_id: Some(session_id),
                module: "clipboard.files".to_owned(),
                decision: Decision::pending_with_constraints(
                    ApprovalRequest {
                        approver: Approver::HostUser,
                        module: ModuleId::new("clipboard.files"),
                        peer: PeerKeyHash::zero(),
                        params_hash: ParamsHash::zero(),
                        expires_at: 960,
                    },
                    Constraints::read_only(),
                ),
                now,
            }
        );

        let binding = grant_binding([0x91; 16], "clipboard.files", 960);
        host.track_grant(Some(session_id), binding.clone());
        assert_eq!(
            host.consume_grant(&binding, now + 1).unwrap(),
            ApprovalGrantOutcome::Allowed {
                consumed_at: now + 1
            }
        );
        assert_eq!(
            signals.try_recv().expect("approved clipboard files signal"),
            EnforcementSignal::PolicyDecision {
                session_id: Some(session_id),
                module: "clipboard.files".to_owned(),
                decision: Decision::allow(Constraints::read_only()),
                now: now + 1,
            }
        );
        assert_eq!(
            host.module_decision(session_id, "clipboard.files"),
            Decision::allow(Constraints::read_only())
        );

        // Stale policy blocks risky allow snapshots only; clipboard.files keeps
        // its unconstrained allow.
        host.propagate_policy_stale(
            Some(session_id),
            StalePolicyState::ExpiredBeyondRetention,
            now + 2,
        );
        let _ = signals.try_recv();
        host.apply_policy_decision(
            Some(session_id),
            "clipboard.files",
            Decision::allow(Constraints::unconstrained()),
            now + 3,
        );
        assert!(signals.try_recv().is_ok());
        assert_eq!(
            host.module_decision(session_id, "clipboard.files"),
            Decision::allow(Constraints::unconstrained())
        );
        host.apply_policy_decision(
            Some(session_id),
            "terminal",
            Decision::allow(Constraints::unconstrained()),
            now + 3,
        );
        assert!(signals.try_recv().is_ok());
        assert_eq!(
            host.module_decision(session_id, "terminal"),
            Decision::deny(ReasonCode::PolicyDenied)
        );

        // Approval timeout transitions clipboard.files to approval_denied.
        let pending = Decision::pending(ApprovalRequest {
            approver: Approver::HostUser,
            module: ModuleId::new("clipboard.files"),
            peer: PeerKeyHash::zero(),
            params_hash: ParamsHash::zero(),
            expires_at: 1000,
        });
        host.apply_policy_decision(Some(session_id), "clipboard.files", pending, now + 4);
        let _ = signals.try_recv();
        let outcome = RemoteApprovalOutcome::TimedOut {
            request_id: RequestId::from_bytes([0x22; 16]),
            deadline: 1000,
            cause: TimeoutCause::PollingTimeout,
        };
        assert!(
            host.apply_approval_outcome(Some(session_id), "clipboard.files", &outcome, 1000)
                .is_none()
        );
        assert_eq!(
            signals.try_recv().expect("approval expiry signal"),
            EnforcementSignal::ApprovalExpired {
                session_id: Some(session_id),
                module: "clipboard.files".to_owned(),
                now: 1000,
            }
        );
        assert_eq!(
            host.module_decision(session_id, "clipboard.files"),
            Decision::deny(ReasonCode::ApprovalDenied)
        );
    }
}
