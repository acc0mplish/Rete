use super::common::{FixtureCrypto, NOW, dev_a, fixture_sign, group_a_eng, org_a, pin_for, pk_b};
use rete_module::decision::{AuditAvailability, Decision, EntitlementState};
use rete_module::identity::derive_key_id;
use rete_module::policy::{
    ApplyPhase, EvaluationPhase, ImmediateDenyEnforcer, LocalPolicyAction, PolicyBundle,
    PolicyEnforcementRequest, PolicyEvaluationRequest, PolicyKillDirective, PolicyModuleEvaluation,
    PolicyStore, PolicyVerifyContext, ReceiveOutcome, RevocationInput,
};
use rete_module::reason::ReasonCode;

pub(super) const RETENTION: u64 = 72 * 60 * 60;
pub(super) const EXPIRES: u64 = NOW + 60;
pub(super) const RUNNING: &[&str] = &["media.mic", "files.manager", "terminal"];

#[derive(Default)]
pub(super) struct RecordingEnforcer(Vec<PolicyKillDirective>);

impl RecordingEnforcer {
    pub(super) fn assert_mic_kill(&self) {
        let [directive] = self.0.as_slice() else {
            panic!("expected one kill, got {:?}", self.0);
        };
        assert_eq!(directive.module.as_str(), "media.mic");
        assert_eq!(directive.reason, ReasonCode::PolicyDenied);
        assert!(
            directive.terminate_subsession
                && directive.audit_required
                && directive.core_session_continues
        );
    }

    pub(super) fn assert_kill_count(&self, expected: usize) {
        assert_eq!(self.0.len(), expected);
    }
}

impl ImmediateDenyEnforcer for RecordingEnforcer {
    fn terminate_module_subsession(&mut self, directive: &PolicyKillDirective) {
        self.0.push(directive.clone());
    }
}

pub(super) fn bundle(audience: [u8; 16], version: u64, issued: u64, expires: u64) -> PolicyBundle {
    PolicyBundle::new(
        org_a(),
        audience,
        version,
        issued,
        expires,
        derive_key_id(&FixtureCrypto, &pk_b()),
        ApplyPhase::NextSession,
    )
}

fn signed_bytes(mut bundle: PolicyBundle) -> Vec<u8> {
    let signature = fixture_sign(&pk_b(), &bundle.signing_input());
    bundle.set_signature(signature);
    bundle.to_cbor()
}

pub(super) fn receive(
    store: &mut PolicyStore,
    bundle: PolicyBundle,
    now: u64,
    revocation: &RevocationInput,
    enforcer: &mut RecordingEnforcer,
) -> ReceiveOutcome {
    let pin = pin_for(org_a(), pk_b());
    let groups = [group_a_eng()];
    let context = PolicyVerifyContext::new(now, org_a(), dev_a(), &groups, &pin);
    let enforcement = PolicyEnforcementRequest {
        now,
        device_id: dev_a(),
        running_modules: RUNNING,
        local_policy: LocalPolicyAction::Allow,
        peer_id: None,
        revocation,
        audit: AuditAvailability::Available,
        entitlement: EntitlementState::Valid,
    };
    store.receive_and_enforce(
        &FixtureCrypto,
        &context,
        &signed_bytes(bundle),
        &enforcement,
        enforcer,
    )
}

pub(super) fn during(
    store: &PolicyStore,
    module: &str,
    now: u64,
    revocation: &RevocationInput,
) -> PolicyModuleEvaluation {
    store
        .evaluate(&PolicyEvaluationRequest {
            now,
            device_id: dev_a(),
            module,
            phase: EvaluationPhase::DuringSession,
            local_policy: LocalPolicyAction::Allow,
            peer_id: None,
            revocation,
            audit: AuditAvailability::Available,
            entitlement: EntitlementState::Valid,
        })
        .unwrap()
}

pub(super) fn assert_retention_edges(
    store: &PolicyStore,
    fresh: &RevocationInput,
    revocation: &RevocationInput,
    allow: &Decision,
    deny: &Decision,
    read_only: &Decision,
) {
    for (edge, input) in [(EXPIRES + RETENTION, fresh), (NOW + RETENTION, revocation)] {
        assert_eq!(
            during(store, "terminal", edge, input).evaluation.decision,
            *allow
        );
        assert_eq!(
            during(store, "terminal", edge + 1, input)
                .evaluation
                .decision,
            *deny
        );
        assert_eq!(
            during(store, "media.mic", edge + 1, input)
                .evaluation
                .decision,
            *deny
        );
        assert_eq!(
            during(store, "files.manager", edge + 1, input)
                .evaluation
                .decision,
            *read_only
        );
    }
}

pub(super) fn assert_terminal_fixed_setting(terminal: &PolicyModuleEvaluation) {
    assert_eq!(
        terminal
            .applied_fixed_settings
            .get("remote_terminal")
            .map(String::as_str),
        Some("true")
    );
}
