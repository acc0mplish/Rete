//! Per-device policy store: version consumption, last verified bundles and
//! module evaluation with immediate deny/kill integration.
//!
//! A bundle accepted at receipt consumes its audience version and replaces the
//! last verified bundle for that audience even when its apply phase is
//! `next_session`. Rejected bundles consume nothing and replace nothing.

use std::collections::{BTreeMap, BTreeSet};

use crate::decision::{AuditAvailability, EntitlementState};
use crate::identity::{DeviceId, IdentityCrypto};
use crate::manifest::ModuleId;

use super::bundle::PolicyBundle;
use super::evaluate::{
    EvaluationPhase, ImmediateDenyEnforcer, LocalPolicyAction, PolicyCandidate, PolicyError,
    PolicyEvaluationRequest, PolicyKillDirective, PolicyModuleEvaluation, evaluate_policy_module,
    kill_directive_from_evaluation,
};
use super::verify::{
    PolicyRejection, PolicyVerifyContext, RevocationInput, VerifiedPolicyBundle,
    verify_policy_bundle,
};

/// Result of receiving one policy bundle.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ReceiveOutcome {
    /// Bundle verified and accepted; its audience version was consumed and
    /// its bundle stored as the last verified policy for the audience.
    Accepted(VerifiedPolicyBundle),
    /// Bundle rejected; no version was consumed and no stored policy changed.
    Rejected(PolicyRejection),
}

impl ReceiveOutcome {
    /// Returns whether the bundle was accepted.
    pub const fn is_accepted(&self) -> bool {
        matches!(self, ReceiveOutcome::Accepted(_))
    }

    /// Returns the verified bundle when accepted.
    pub const fn accepted(&self) -> Option<&VerifiedPolicyBundle> {
        match self {
            ReceiveOutcome::Accepted(verified) => Some(verified),
            ReceiveOutcome::Rejected(_) => None,
        }
    }

    /// Returns the rejection reason when rejected.
    pub const fn rejection(&self) -> Option<&PolicyRejection> {
        match self {
            ReceiveOutcome::Rejected(rejection) => Some(rejection),
            ReceiveOutcome::Accepted(_) => None,
        }
    }
}

/// Internal version/bundle state shared by the public store and the E-06
/// fixture runner.
#[derive(Clone, Debug, Default)]
pub(crate) struct PolicyWorkspace {
    last_versions: BTreeMap<[u8; 16], u64>,
    last_bundles: BTreeMap<[u8; 16], PolicyBundle>,
    /// Audiences whose last bundle arrived since the running module session
    /// started. During a running session only their deny applies.
    pending_session: BTreeSet<[u8; 16]>,
}

impl PolicyWorkspace {
    pub(crate) fn new() -> Self {
        Self::default()
    }

    pub(crate) fn set_version(&mut self, audience: [u8; 16], version: u64) {
        self.last_versions.insert(audience, version);
    }

    pub(crate) fn last_version(&self, audience: &[u8; 16]) -> u64 {
        self.last_versions.get(audience).copied().unwrap_or(0)
    }

    pub(crate) fn versions(&self) -> &BTreeMap<[u8; 16], u64> {
        &self.last_versions
    }

    pub(crate) fn bundles(&self) -> &BTreeMap<[u8; 16], PolicyBundle> {
        &self.last_bundles
    }

    pub(crate) fn insert_stored(&mut self, bundle: PolicyBundle) {
        self.last_bundles.insert(*bundle.audience(), bundle);
    }

    pub(crate) fn clear_bundles(&mut self) {
        self.last_bundles.clear();
        self.pending_session.clear();
    }

    pub(crate) fn begin_module_session(&mut self) {
        self.pending_session.clear();
    }

    pub(crate) fn apply_revocation(&mut self, device_id: &DeviceId, revocation: &RevocationInput) {
        if revocation.device_revoked(device_id) {
            self.clear_bundles();
            return;
        }
        self.last_bundles
            .retain(|_, bundle| !revocation.issuer_revoked(bundle.issuer()));
        let remaining: BTreeSet<[u8; 16]> = self.last_bundles.keys().copied().collect();
        self.pending_session
            .retain(|audience| remaining.contains(audience));
    }

    pub(crate) fn receive(
        &mut self,
        crypto: &impl IdentityCrypto,
        context: &PolicyVerifyContext<'_>,
        payload: &[u8],
        revocation: &RevocationInput,
    ) -> ReceiveOutcome {
        if revocation.device_revoked(&context.device_id) {
            self.clear_bundles();
            return ReceiveOutcome::Rejected(PolicyRejection::DeviceRevoked);
        }
        // A revocation list entry (fresh, or already recorded on a stale
        // list) immediately disqualifies stored bundles from that issuer.
        self.last_bundles
            .retain(|_, bundle| !revocation.issuer_revoked(bundle.issuer()));
        let verified = {
            let versions = &self.last_versions;
            verify_policy_bundle(
                crypto,
                payload,
                context,
                |audience| versions.get(audience).copied().unwrap_or(0),
                revocation,
            )
        };
        match verified {
            Ok(verified) => {
                let audience = *verified.bundle().audience();
                self.last_versions
                    .insert(audience, verified.bundle().version());
                self.last_bundles
                    .insert(audience, verified.bundle().clone());
                self.pending_session.insert(audience);
                ReceiveOutcome::Accepted(verified)
            }
            Err(rejection) => ReceiveOutcome::Rejected(rejection),
        }
    }

    pub(crate) fn candidates(&self, received_now: &[[u8; 16]]) -> Vec<PolicyCandidate<'_>> {
        self.last_bundles
            .iter()
            .map(|(audience, bundle)| PolicyCandidate {
                bundle,
                received_now: received_now.contains(audience)
                    || self.pending_session.contains(audience),
            })
            .collect()
    }

    pub(crate) fn evaluate(
        &self,
        request: &PolicyEvaluationRequest<'_>,
        received_now: &[[u8; 16]],
    ) -> Result<PolicyModuleEvaluation, PolicyError> {
        let candidates = self.candidates(received_now);
        evaluate_policy_module(&candidates, request)
    }
}

/// Per-device policy store.
///
/// The store is pure: it holds consumed versions and last verified bundles
/// and returns decisions; persistence and session termination stay in
/// adapters through [`ImmediateDenyEnforcer`].
#[derive(Clone, Debug, Default)]
pub struct PolicyStore {
    workspace: PolicyWorkspace,
}

impl PolicyStore {
    /// Creates an empty store with no consumed versions or stored bundles.
    pub fn new() -> Self {
        Self::default()
    }

    /// Creates a store initialized with persisted per-audience consumed
    /// versions.
    pub fn with_consumed_versions(versions: impl IntoIterator<Item = ([u8; 16], u64)>) -> Self {
        let mut store = Self::new();
        for (audience, version) in versions {
            store.workspace.set_version(audience, version);
        }
        store
    }

    /// Returns the last consumed version for `audience` (`0` when none).
    pub fn consumed_version(&self, audience: &[u8; 16]) -> u64 {
        self.workspace.last_version(audience)
    }

    /// Returns all consumed versions by audience.
    pub fn consumed_versions(&self) -> &BTreeMap<[u8; 16], u64> {
        self.workspace.versions()
    }

    /// Returns the last verified bundle per audience.
    pub fn stored_bundles(&self) -> &BTreeMap<[u8; 16], PolicyBundle> {
        self.workspace.bundles()
    }

    /// Drops all organization bundle inputs, for example after local device
    /// key revocation turns the device unregistered. Consumed versions stay
    /// recorded so a replayed old bundle is still rejected on re-registration.
    pub fn clear_organization_policy(&mut self) {
        self.workspace.clear_bundles();
    }

    /// Marks the start of the next module session. Bundles received during
    /// the previous running session now apply their constraints and allow in
    /// full; deny already applied immediately at receipt.
    pub fn begin_module_session(&mut self) {
        self.workspace.begin_module_session();
    }

    /// Applies a revocation list to stored policy: a revoked local device key
    /// drops all organization inputs (device becomes unregistered); a revoked
    /// issuer drops stored bundles from that issuer immediately, even when
    /// the list is stale for its recorded entries.
    pub fn apply_revocation(&mut self, device_id: &DeviceId, revocation: &RevocationInput) {
        self.workspace.apply_revocation(device_id, revocation);
    }

    /// Receives and verifies one bundle.
    pub fn receive(
        &mut self,
        crypto: &impl IdentityCrypto,
        context: &PolicyVerifyContext<'_>,
        payload: &[u8],
        revocation: &RevocationInput,
    ) -> ReceiveOutcome {
        self.workspace.receive(crypto, context, payload, revocation)
    }

    /// Evaluates one module against the stored last verified bundles.
    pub fn evaluate(
        &self,
        request: &PolicyEvaluationRequest<'_>,
    ) -> Result<PolicyModuleEvaluation, PolicyError> {
        self.workspace.evaluate(request, &[])
    }

    /// Receives one bundle and immediately terminates running module
    /// subsessions that become denied by the newly received policy.
    ///
    /// Both apply phases enforce deny immediately for running sessions; only
    /// deny from the newly received bundle is considered during the running
    /// session (E-05 rule 4). Constraints and allow wait for the next module
    /// session.
    pub fn receive_and_enforce(
        &mut self,
        crypto: &impl IdentityCrypto,
        context: &PolicyVerifyContext<'_>,
        payload: &[u8],
        enforcement: &PolicyEnforcementRequest<'_>,
        enforcer: &mut impl ImmediateDenyEnforcer,
    ) -> ReceiveOutcome {
        let before: BTreeMap<&str, bool> = enforcement
            .running_modules
            .iter()
            .map(|module| {
                let request = PolicyEvaluationRequest {
                    now: enforcement.now,
                    device_id: enforcement.device_id,
                    module,
                    phase: EvaluationPhase::DuringSession,
                    local_policy: enforcement.local_policy,
                    peer_id: enforcement.peer_id,
                    revocation: enforcement.revocation,
                    audit: enforcement.audit,
                    entitlement: enforcement.entitlement,
                };
                let denied = self
                    .workspace
                    .evaluate(&request, &[])
                    .map(|result| result.evaluation.decision.is_deny())
                    .unwrap_or(false);
                (*module, denied)
            })
            .collect();

        let outcome = self
            .workspace
            .receive(crypto, context, payload, enforcement.revocation);
        if let ReceiveOutcome::Accepted(verified) = &outcome {
            let received = [*verified.bundle().audience()];
            let mut emitted = BTreeSet::new();
            for module in enforcement.running_modules {
                if !emitted.insert(*module) {
                    continue;
                }
                let request = PolicyEvaluationRequest {
                    now: enforcement.now,
                    device_id: enforcement.device_id,
                    module,
                    phase: EvaluationPhase::DuringSession,
                    local_policy: enforcement.local_policy,
                    peer_id: enforcement.peer_id,
                    revocation: enforcement.revocation,
                    audit: enforcement.audit,
                    entitlement: enforcement.entitlement,
                };
                let Ok(after) = self.workspace.evaluate(&request, &received) else {
                    continue;
                };
                let was_denied = before.get(module).copied().unwrap_or(false);
                if !was_denied
                    && let Some(directive) =
                        kill_directive_from_evaluation(module, &after.evaluation)
                {
                    enforcer.terminate_module_subsession(&directive);
                }
            }
        }
        outcome
    }
}

/// Inputs for receiving a bundle while running module sessions may exist.
#[derive(Clone, Copy, Debug)]
pub struct PolicyEnforcementRequest<'a> {
    /// Evaluation instant (Unix seconds).
    pub now: u64,
    /// Local device identifier.
    pub device_id: DeviceId,
    /// Modules with running subsessions that must be terminated on deny.
    pub running_modules: &'a [&'a str],
    /// Host local policy action.
    pub local_policy: LocalPolicyAction,
    /// Controller peer device ID; `None` means unregistered.
    pub peer_id: Option<DeviceId>,
    /// Revocation state used for both receipt and evaluation.
    pub revocation: &'a RevocationInput,
    /// Audit log availability input.
    pub audit: AuditAvailability,
    /// Product entitlement input.
    pub entitlement: EntitlementState,
}

/// Convenience wrapper for adapters that only need the enforced directives.
pub fn enforce_directives(
    enforcer: &mut impl ImmediateDenyEnforcer,
    directives: &[PolicyKillDirective],
) {
    for directive in directives {
        enforcer.terminate_module_subsession(directive);
    }
}

/// Returns the running module list as manifest module IDs (helper for
/// adapters bridging session tables into [`PolicyEnforcementRequest`]).
pub fn running_module_ids(modules: &[&str]) -> Vec<ModuleId> {
    modules
        .iter()
        .map(|module| ModuleId::new(*module))
        .collect()
}
