//! In-memory lifecycle for one device and its current module session.
use super::{
    ImmediateDenyEnforcer, PolicyEvaluationRequest, PolicyModuleEvaluation, PolicyStore,
    PolicyVerifyContext, ReceiveOutcome, RevocationInput,
};
use crate::identity::{
    DeviceId, IdentityCrypto, OrgPin, RegistrationProof, RegistrationVerifyContext,
    VerifiedRegistration, verify_registration_proof,
};
use std::{collections::BTreeMap, sync::Arc};
mod session;

pub use session::ManagedRunningInstance;
use session::{RunningModule, termination};

/// Snapshot marker for cached or pending evaluations. Carries no authority.
#[derive(Clone, Debug)]
pub struct ManagedPolicySnapshot(Arc<()>);
/// Local policy state driven by the trusted registration and session adapters.
pub struct ManagedPolicyLifecycle {
    device: DeviceId,
    generation: u64,
    binding: Option<(VerifiedRegistration, OrgPin)>,
    now: u64,
    revocation: RevocationInput,
    store: PolicyStore,
    running: BTreeMap<String, RunningModule>,
    snapshot: Arc<()>,
}
impl ManagedPolicyLifecycle {
    /// Starts unbound. Restore the generation floor and consumed versions from
    /// the local adapter when reopening an existing device lifecycle.
    pub fn new(device: DeviceId, now: u64, generation_floor: u64, mut store: PolicyStore) -> Self {
        store.clear_organization_policy();
        Self {
            device,
            generation: generation_floor,
            binding: None,
            now,
            revocation: RevocationInput::default(),
            store,
            running: BTreeMap::new(),
            snapshot: Arc::new(()),
        }
    }
    /// Installs an enrollment already committed by the local adapter.
    /// A newer generation supersedes the old one even if its proof fails.
    pub fn replace_binding(
        &mut self,
        generation: u64,
        crypto: &impl IdentityCrypto,
        proof: RegistrationProof,
        pin: OrgPin,
        enforcer: &mut impl ImmediateDenyEnforcer,
    ) -> bool {
        if generation <= self.generation {
            return false;
        }
        self.generation = generation;
        self.invalidate(enforcer);
        let context = RegistrationVerifyContext {
            now: self.now,
            pin: Some(&pin),
            expected_approval_code: None,
        };
        let Ok(registration) = verify_registration_proof(crypto, proof, &context) else {
            return false;
        };
        if registration.device_id() != &self.device || self.is_revoked(&pin) {
            return false;
        }
        self.binding = Some((registration, pin));
        true
    }
    /// Revokes the named current enrollment, retaining its generation floor.
    pub fn revoke(&mut self, generation: u64, enforcer: &mut impl ImmediateDenyEnforcer) {
        if self.generation == generation {
            self.invalidate(enforcer);
        }
    }
    /// Rechecks the running session using trusted time and revocation input
    /// for the current generation. A rollback invalidates that enrollment.
    pub fn tick(
        &mut self,
        generation: u64,
        now: u64,
        revocation: RevocationInput,
        enforcer: &mut impl ImmediateDenyEnforcer,
    ) -> bool {
        if generation != self.generation {
            return false;
        }
        if now < self.now
            || revocation.synced_at > Some(now)
            || revocation.synced_at < self.revocation.synced_at
            || (revocation.synced_at == self.revocation.synced_at
                && self.revocation != RevocationInput::default()
                && revocation != self.revocation)
        {
            self.invalidate(enforcer);
            return false;
        }
        if now != self.now || revocation != self.revocation {
            self.snapshot = Arc::new(());
        }
        self.now = now;
        self.revocation = revocation;
        if self.binding.as_ref().is_some_and(|(registration, pin)| {
            now > registration.expires_at() || self.is_revoked(pin)
        }) {
            self.invalidate(enforcer);
        }
        self.recheck_running(enforcer);
        self.binding.is_some()
    }
    /// Receives a generation-tagged update at the latest trusted tick.
    pub fn receive(
        &mut self,
        generation: u64,
        crypto: &impl IdentityCrypto,
        payload: &[u8],
        enforcer: &mut impl ImmediateDenyEnforcer,
    ) -> Option<ReceiveOutcome> {
        let (registration, pin) = self
            .binding
            .as_ref()
            .filter(|_| generation == self.generation)?;
        let context = PolicyVerifyContext::from_registration(self.now, registration, pin);
        let outcome = self
            .store
            .receive(crypto, &context, payload, &self.revocation);
        if outcome.is_accepted() {
            self.snapshot = Arc::new(());
            self.recheck_running(enforcer);
        }
        Some(outcome)
    }
    /// Starts policy activation for the next session after all modules stop.
    pub fn begin_module_session(&mut self, generation: u64) -> bool {
        if !self.active(generation) || !self.running.is_empty() {
            return false;
        }
        self.store.begin_module_session();
        self.snapshot = Arc::new(());
        true
    }
    /// Evaluates against current trusted inputs and returns a snapshot marker.
    pub fn evaluate(
        &self,
        generation: u64,
        request: &PolicyEvaluationRequest<'_>,
    ) -> Option<(PolicyModuleEvaluation, ManagedPolicySnapshot)> {
        if !self.active(generation) || !self.matches(request) {
            return None;
        }
        Some((
            self.store.evaluate(request).ok()?,
            ManagedPolicySnapshot(self.snapshot.clone()),
        ))
    }
    /// Consumed versions for the local adapter to persist.
    pub fn consumed_versions(&self) -> &BTreeMap<[u8; 16], u64> {
        self.store.consumed_versions()
    }
    /// Returns whether the snapshot still matches the current lifecycle inputs.
    pub fn is_current(&self, snapshot: &ManagedPolicySnapshot) -> bool {
        self.binding.is_some() && Arc::ptr_eq(&self.snapshot, &snapshot.0)
    }
    fn active(&self, generation: u64) -> bool {
        self.binding.is_some() && self.generation == generation
    }
    fn matches(&self, request: &PolicyEvaluationRequest<'_>) -> bool {
        request.device_id == self.device
            && request.now == self.now
            && request.revocation == &self.revocation
            && !session::peer_revoked(request)
    }
    fn is_revoked(&self, pin: &OrgPin) -> bool {
        self.revocation.device_revoked(&self.device) || self.revocation.issuer_revoked(pin.key_id())
    }
    fn invalidate(&mut self, enforcer: &mut impl ImmediateDenyEnforcer) {
        self.binding = None;
        self.store.clear_organization_policy();
        self.snapshot = Arc::new(());
        for (module, _) in std::mem::take(&mut self.running) {
            enforcer.terminate_module_subsession(&termination(&module));
        }
    }
}
