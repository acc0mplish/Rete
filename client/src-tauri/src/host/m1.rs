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
//!
//! Scope boundary (M1): no production approval server, HTTP transport or wire
//! encoding is introduced here. Remote approval outcomes are consumed through
//! the existing `airhand_approval` public types and the grant ledger is
//! supplied by the host because the host storage path is still owned by the
//! M1 audit integration.

use std::collections::BTreeMap;
use std::fmt;
use std::sync::{Arc, Mutex, MutexGuard};

use airhand_approval::{
    ApprovalGrantBinding, AuditError, CancelVerdict, GrantLedger, RemoteApprovalOutcome,
    cancel_approval_grant,
};
use airhand_link::enforcement::{EnforcementHub, EnforcementSignal};
use airhand_module::constraints::{Constraints, Timestamp};
use airhand_module::decision::{Decision, StalePolicyState};
use airhand_module::identity::IdentityCrypto;
use airhand_module::policy::{
    ImmediateDenyEnforcer, PolicyEnforcementRequest, PolicyError, PolicyEvaluationRequest,
    PolicyKillDirective, PolicyStore, PolicyVerifyContext, ReceiveOutcome,
};
use airhand_module::reason::ReasonCode;
use tracing::warn;

use super::lifecycle::LifecycleDispatcher;

/// Host-wide M1 enforcement handle shared by the desktop gate and sessions.
///
/// The handle keeps verified module decisions for future snapshots and
/// publishes live [`EnforcementSignal`] updates on the host hub. All methods
/// take explicit timestamps so fixture-based tests stay deterministic and the
/// host decides which clock to use.
pub struct HostM1 {
    hub: Arc<EnforcementHub>,
    lifecycle: Arc<LifecycleDispatcher>,
    state: Mutex<M1State>,
}

#[derive(Default)]
struct M1State {
    policy: PolicyStore,
    decisions: BTreeMap<DecisionKey, Decision>,
    grants: BTreeMap<[u8; 16], TrackedGrant>,
}

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
struct DecisionKey {
    session_id: Option<u64>,
    module: String,
}

#[derive(Clone, Debug)]
struct TrackedGrant {
    session_id: Option<u64>,
    binding: ApprovalGrantBinding,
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
}

impl fmt::Display for HostM1Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Policy(error) => write!(f, "policy evaluation failed: {error}"),
            Self::Grant(error) => write!(f, "grant ledger operation failed: {error}"),
        }
    }
}

impl std::error::Error for HostM1Error {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Policy(error) => Some(error),
            Self::Grant(error) => Some(error),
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

impl HostM1 {
    /// Creates an M1 host adapter publishing signals on `hub`.
    pub fn new(hub: Arc<EnforcementHub>) -> Self {
        Self::with_lifecycle(hub, super::lifecycle::host())
    }

    /// Creates an M1 host adapter with an explicit lifecycle dispatcher so
    /// tests can observe `OnPolicyDeny` invocations from fixture manifests.
    pub(crate) fn with_lifecycle(
        hub: Arc<EnforcementHub>,
        lifecycle: Arc<LifecycleDispatcher>,
    ) -> Self {
        Self {
            hub,
            lifecycle,
            state: Mutex::new(M1State::default()),
        }
    }

    fn state(&self) -> MutexGuard<'_, M1State> {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Returns the effective verified decision for a session module snapshot.
    ///
    /// A session-scoped decision takes precedence over a host-wide one. With
    /// no applied decision the result is the unconstrained allow used by the
    /// `Gate::module_decision` default, so attaching this adapter does not
    /// change the pre-policy behavior.
    pub fn module_decision(&self, session_id: u64, module: &str) -> Decision {
        let state = self.state();
        if let Some(decision) = state.decisions.get(&DecisionKey {
            session_id: Some(session_id),
            module: module.to_owned(),
        }) {
            return decision.clone();
        }
        if let Some(decision) = state.decisions.get(&DecisionKey {
            session_id: None,
            module: module.to_owned(),
        }) {
            return decision.clone();
        }
        Decision::allow(Constraints::unconstrained())
    }

    /// Applies an already-verified policy (or policy-derived) decision.
    ///
    /// The decision becomes the initial snapshot decision for matching future
    /// sessions and is published to active sessions on the shared hub. A
    /// `Deny(policy_denied)` terminates an active snapshot immediately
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
        let policy_denied = decision.deny_reason() == Some(ReasonCode::PolicyDenied);
        let previous = {
            let mut state = self.state();
            let key = DecisionKey {
                session_id,
                module: module.to_owned(),
            };
            let previous = state.decisions.get(&key).cloned().or_else(|| {
                session_id.and_then(|_| {
                    state
                        .decisions
                        .get(&DecisionKey {
                            session_id: None,
                            module: module.to_owned(),
                        })
                        .cloned()
                })
            });
            state.decisions.insert(key, decision.clone());
            previous
        };
        self.hub.send(EnforcementSignal::PolicyDecision {
            session_id,
            module: module.to_owned(),
            decision,
            now,
        });
        let was_policy_denied =
            previous.as_ref().and_then(Decision::deny_reason) == Some(ReasonCode::PolicyDenied);
        if policy_denied && !was_policy_denied {
            let _ = self.lifecycle.dispatch_policy_deny(module);
        }
    }

    /// Propagates a policy bundle TTL or revocation-list freshness change.
    ///
    /// Risky modules with an unconstrained allow snapshot are terminated with
    /// the policy TTL expiry exception when the state blocks risky allows.
    pub fn propagate_policy_stale(
        &self,
        session_id: Option<u64>,
        state: StalePolicyState,
        now: Timestamp,
    ) {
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
        let result = self
            .state()
            .policy
            .evaluate(request)
            .map(|evaluated| evaluated.evaluation.decision);
        match result {
            Ok(decision) => {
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
    /// version and keeps the previously stored policy, and the rejection
    /// outcome is returned to the caller. Accepted bundles that turn a running
    /// module from allow to deny publish
    /// `EnforcementSignal::PolicyDecision { decision: Deny(policy_denied) }`.
    pub fn receive_policy_bundle(
        &self,
        crypto: &impl IdentityCrypto,
        context: &PolicyVerifyContext<'_>,
        payload: &[u8],
        enforcement: &PolicyEnforcementRequest<'_>,
        session_id: Option<u64>,
    ) -> ReceiveOutcome {
        let mut enforcer = SignalDenyEnforcer::default();
        let outcome = self.state().policy.receive_and_enforce(
            crypto,
            context,
            payload,
            enforcement,
            &mut enforcer,
        );
        for directive in enforcer.directives {
            if !directive.terminate_subsession {
                continue;
            }
            self.apply_policy_decision(
                session_id,
                directive.module.as_str(),
                Decision::deny(directive.reason),
                enforcement.now,
            );
        }
        outcome
    }

    /// Applies one verified remote approval outcome to the host session path.
    ///
    /// An approved outcome registers the grant binding for later consumption,
    /// release or expiry and returns it. Denied and timed-out outcomes fail
    /// closed through [`Self::apply_approval_denied`] or
    /// [`Self::apply_approval_expired`] and return `None`.
    pub fn apply_approval_outcome(
        &self,
        session_id: Option<u64>,
        module: &str,
        outcome: &RemoteApprovalOutcome,
        now: Timestamp,
    ) -> Option<ApprovalGrantBinding> {
        match outcome {
            RemoteApprovalOutcome::Approved { grant, .. } => {
                self.track_grant(session_id, grant.clone());
                Some(grant.clone())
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

    /// Applies a verified remote approval denial for a pending module.
    ///
    /// Pending snapshots terminate with the approval expiry exception and
    /// reason `approval_denied`; future sessions stay fail-closed until a new
    /// verified decision is applied.
    pub fn apply_approval_denied(&self, session_id: Option<u64>, module: &str, now: Timestamp) {
        self.fail_closed_approval(session_id, module, now);
    }

    /// Applies an approval expiry (pending timeout or grant expiry) for a
    /// pending module.
    ///
    /// Uses the same snapshot exception and fail-closed cached decision as
    /// [`Self::apply_approval_denied`].
    pub fn apply_approval_expired(&self, session_id: Option<u64>, module: &str, now: Timestamp) {
        self.fail_closed_approval(session_id, module, now);
    }

    /// Tracks an approved grant until it is consumed, released or expired.
    pub fn track_grant(&self, session_id: Option<u64>, binding: ApprovalGrantBinding) {
        let request_id = binding.request_id;
        self.state().grants.insert(
            request_id,
            TrackedGrant {
                session_id,
                binding,
            },
        );
    }

    /// Releases an unconsumed grant by recording its cancellation in
    /// `ledger`.
    ///
    /// A tracked module is failed closed when cancellation wins, and also
    /// when the ledger operation fails. An already consumed grant returns
    /// `AlreadyConsumed` without terminating an active module.
    pub fn release_grant(
        &self,
        ledger: &GrantLedger,
        request_id: [u8; 16],
        now: Timestamp,
    ) -> Result<CancelVerdict, HostM1Error> {
        let tracked = self.state().grants.remove(&request_id);
        match cancel_approval_grant(ledger, request_id, now) {
            Ok(verdict) => {
                if let Some(tracked) = tracked
                    && matches!(
                        verdict,
                        CancelVerdict::Cancelled { .. } | CancelVerdict::AlreadyCancelled { .. }
                    )
                {
                    self.fail_closed_approval(tracked.session_id, &tracked.binding.module, now);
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

    /// Expires every tracked grant whose `expires_at` is at or before `now`.
    ///
    /// Each expired grant fails its tracked module closed and emits an
    /// [`EnforcementSignal::ApprovalExpired`] signal. The cancellation is
    /// also recorded in `ledger` so the ledger refuses later consumption;
    /// ledger failures are reported in the result while the module remains
    /// failed closed.
    pub fn expire_grants(&self, ledger: &GrantLedger, now: Timestamp) -> GrantExpiryReport {
        let expired: Vec<TrackedGrant> = {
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
        };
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
        self.state().decisions.insert(
            DecisionKey {
                session_id,
                module: module.to_owned(),
            },
            Decision::deny(ReasonCode::ApprovalDenied),
        );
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

    use airhand_approval::{
        ApprovalContext, Clock, Ed25519Crypto, Ed25519Signer, Endpoint, GrantStatus,
        PollNonceSource, RequestId, Sleeper, TimeoutCause,
    };
    use airhand_link::enforcement::{
        ModuleKey, SnapshotAuditError, SnapshotAuditRecord, SnapshotAuditSink, SnapshotSupervisor,
    };
    use airhand_module::decision::{
        ApprovalRequest, Approver, AuditAvailability, EntitlementState, ParamsHash, PeerKeyHash,
        SnapshotExceptionKind,
    };
    use airhand_module::identity::{
        AdminApprovalChannel, OrgId, OrgPin, PublicKey, Signature, derive_device_id, derive_key_id,
        pin_org_key_from_admin_channel,
    };
    use airhand_module::manifest::{ModuleId, catalog};
    use airhand_module::policy::{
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
        bundle.set_module_action(module, action);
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
                "airhand-host-m1-{prefix}-{}-{id}",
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
        let host = HostM1::new(hub.clone());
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
        let temp = TempDir::new("expire");
        let ledger = GrantLedger::open(temp.audit_log()).unwrap();

        let report = host.expire_grants(&ledger, expires_at);
        assert_eq!(report.expired, vec![request_id]);
        assert!(report.ledger_errors.is_empty());
        assert_eq!(
            ledger.status(&request_id).unwrap(),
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

        let second = host.expire_grants(&ledger, expires_at + 50);
        assert!(second.expired.is_empty());
        assert!(second.ledger_errors.is_empty());
    }

    #[test]
    fn expire_grants_ledger_error_still_fails_closed() {
        let hub = Arc::new(EnforcementHub::new());
        let host = HostM1::new(hub.clone());
        let mut signals = hub.subscribe();
        let temp = TempDir::new("expire-error");
        let ledger = GrantLedger::open(temp.audit_log()).unwrap();
        let request_id = [0x77; 16];
        host.track_grant(Some(6), grant_binding(request_id, "media.mic", 200));
        let grants_path = ledger.path().to_path_buf();
        fs::remove_file(&grants_path).unwrap();
        fs::create_dir(&grants_path).unwrap();

        let report = host.expire_grants(&ledger, 200);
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
        let host = HostM1::new(hub.clone());
        let mut signals = hub.subscribe();
        let temp = TempDir::new("release");
        let ledger = GrantLedger::open(temp.audit_log()).unwrap();
        let request_id = [0x55; 16];
        host.track_grant(Some(4), grant_binding(request_id, "terminal", 500));

        let verdict = host.release_grant(&ledger, request_id, 120).unwrap();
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
            ledger.status(&request_id).unwrap(),
            Some(GrantStatus::Cancelled { cancelled_at: 120 })
        );

        // The tracked grant was released; a repeated release is idempotent
        // and does not publish a second signal.
        assert_eq!(
            host.release_grant(&ledger, request_id, 130).unwrap(),
            CancelVerdict::AlreadyCancelled { cancelled_at: 120 }
        );
        assert!(signals.try_recv().is_err());
    }

    #[test]
    fn release_grant_ledger_error_fails_closed() {
        let hub = Arc::new(EnforcementHub::new());
        let host = HostM1::new(hub.clone());
        let mut signals = hub.subscribe();
        let temp = TempDir::new("release-error");
        let ledger = GrantLedger::open(temp.audit_log()).unwrap();
        let request_id = [0x66; 16];
        host.track_grant(Some(5), grant_binding(request_id, "terminal", 500));
        let grants_path = ledger.path().to_path_buf();
        fs::remove_file(&grants_path).unwrap();
        fs::create_dir(&grants_path).unwrap();

        let error = host.release_grant(&ledger, request_id, 150).unwrap_err();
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
    fn approved_outcome_from_fixture_transport_tracks_grant_for_expiry() {
        use airhand_approval::{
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
        let host = HostM1::new(hub.clone());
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

        let temp = TempDir::new("approved-expiry");
        let ledger = GrantLedger::open(temp.audit_log()).unwrap();
        let report = host.expire_grants(&ledger, expires_at);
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
        use airhand_module::manifest::{LifecycleHook, ModuleId};

        let sink = Arc::new(super::super::lifecycle::RecordingSink::default());
        let manifests = super::super::lifecycle::fixture_manifests(&[
            ("terminal", &[LifecycleHook::OnPolicyDeny]),
            ("media.mic", &[LifecycleHook::OnDisable]),
        ]);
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
        let expected = vec![airhand_module::lifecycle::LifecycleHookInvocation {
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
    fn verified_policy_bundle_deny_dispatches_on_policy_deny_hook() {
        use airhand_module::manifest::{LifecycleHook, ModuleId};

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
            vec![airhand_module::lifecycle::LifecycleHookInvocation {
                module: ModuleId::new("terminal"),
                hook: LifecycleHook::OnPolicyDeny,
            }]
        );
    }
}
