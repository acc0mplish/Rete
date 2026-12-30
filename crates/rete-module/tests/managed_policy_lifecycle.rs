mod common;

#[path = "managed_policy_lifecycle/deadline.rs"]
mod deadline;
#[path = "managed_policy_lifecycle/revocation.rs"]
mod revocation;
#[path = "managed_policy_lifecycle/session.rs"]
mod session;

use common::{
    FixtureCrypto, ISSUED_AT, NOW, approval_hash_a, dev_a, fixture_sign, group_a_eng, org_a,
    org_key_id, pin_for, pk_a, pk_b, revocation_id_a,
};
use rete_module::decision::{AuditAvailability, EntitlementState};
use rete_module::identity::{DeviceRole, RegistrationProof, Signature};
use rete_module::policy::{
    ApplyPhase, BundleAction, EvaluationPhase, ImmediateDenyEnforcer, LocalPolicyAction,
    ManagedPolicyLifecycle, POLICY_TTL_RETENTION_SECS, PolicyBundle, PolicyEvaluationRequest,
    PolicyKillDirective, PolicyRejection, PolicyStore, REVOCATION_MAX_STALE_SECS, ReceiveOutcome,
    RevocationInput,
};
use rete_module::reason::ReasonCode;

#[derive(Default)]
struct Kills(Vec<PolicyKillDirective>);

impl ImmediateDenyEnforcer for Kills {
    fn terminate_module_subsession(&mut self, directive: &PolicyKillDirective) {
        self.0.push(directive.clone());
    }
}

fn bind(lifecycle: &mut ManagedPolicyLifecycle, generation: u64, kills: &mut Kills) -> bool {
    let proof = RegistrationProof::new(
        org_a(),
        dev_a(),
        pk_a(),
        DeviceRole::Both,
        ISSUED_AT,
        NOW + 1_000_000,
        revocation_id_a(),
        approval_hash_a(),
        vec![group_a_eng()],
        Signature::from_bytes([0; 64]),
    );
    let signature = fixture_sign(&pk_b(), &proof.signing_input());
    let signed = RegistrationProof::new(
        org_a(),
        dev_a(),
        pk_a(),
        DeviceRole::Both,
        ISSUED_AT,
        NOW + 1_000_000,
        revocation_id_a(),
        approval_hash_a(),
        vec![group_a_eng()],
        signature,
    );
    lifecycle.replace_binding(
        generation,
        &FixtureCrypto,
        signed,
        pin_for(org_a(), pk_b()),
        kills,
    )
}

fn setup() -> (ManagedPolicyLifecycle, Kills) {
    let mut lifecycle = ManagedPolicyLifecycle::new(dev_a(), NOW, 0, PolicyStore::new());
    let mut kills = Kills::default();
    assert!(bind(&mut lifecycle, 1, &mut kills));
    (lifecycle, kills)
}

fn payload(version: u64, action: BundleAction, expires: u64) -> Vec<u8> {
    let mut bundle = PolicyBundle::new(
        org_a(),
        *group_a_eng().as_bytes(),
        version,
        NOW,
        expires,
        org_key_id(&pk_b()),
        ApplyPhase::NextSession,
    );
    bundle.set_module_action("terminal", action);
    bundle.set_signature(fixture_sign(&pk_b(), &bundle.signing_input()));
    bundle.to_cbor()
}

fn request(revocation: &RevocationInput) -> PolicyEvaluationRequest<'_> {
    PolicyEvaluationRequest {
        now: NOW,
        device_id: dev_a(),
        module: "terminal",
        phase: EvaluationPhase::DuringSession,
        local_policy: LocalPolicyAction::Allow,
        peer_id: None,
        revocation,
        audit: AuditAvailability::Available,
        entitlement: EntitlementState::Valid,
    }
}

fn assert_kills(kills: &Kills, count: usize) {
    assert_eq!(kills.0.len(), count);
    for kill in &kills.0 {
        assert_eq!(kill.module.as_str(), "terminal");
        assert_eq!(kill.reason, ReasonCode::PolicyDenied);
        assert!(kill.terminate_subsession && kill.audit_required && kill.core_session_continues);
    }
}

#[test]
fn replacement_and_revocation_invalidate_running_and_pending_work() {
    let (mut lifecycle, mut kills) = setup();
    let revocation = RevocationInput::default();
    let input = request(&revocation);
    assert!(lifecycle.module_started(1, &input, &mut kills).is_some());
    let pending = payload(7, BundleAction::ApprovalRequired, NOW + 100);
    assert!(
        lifecycle
            .receive(1, &FixtureCrypto, &pending, &mut kills)
            .unwrap()
            .is_accepted()
    );
    let next = PolicyEvaluationRequest {
        phase: EvaluationPhase::NextSession,
        ..input
    };
    let (evaluation, snapshot) = lifecycle.evaluate(1, &next).unwrap();
    assert!(matches!(
        evaluation.verdict,
        rete_module::policy::PolicyVerdict::Pending { .. }
    ));
    assert!(bind(&mut lifecycle, 2, &mut kills));
    assert_kills(&kills, 1);
    assert!(!lifecycle.is_current(&snapshot));
    assert!(lifecycle.evaluate(1, &input).is_none());
    let delayed = payload(8, BundleAction::Deny, NOW + 100);
    assert!(
        lifecycle
            .receive(1, &FixtureCrypto, &delayed, &mut kills)
            .is_none()
    );
    assert!(matches!(
        lifecycle.receive(2, &FixtureCrypto, &pending, &mut kills),
        Some(ReceiveOutcome::Rejected(
            PolicyRejection::VersionRollback { .. }
        ))
    ));
    assert!(lifecycle.begin_module_session(2));
    let (evaluation, snapshot) = lifecycle.evaluate(2, &input).unwrap();
    assert!(evaluation.evaluation.decision.is_allow());
    assert!(lifecycle.module_started(2, &input, &mut kills).is_some());
    lifecycle.revoke(1, &mut kills);
    assert_kills(&kills, 1);
    lifecycle.revoke(2, &mut kills);
    assert_kills(&kills, 2);
    assert!(!lifecycle.is_current(&snapshot));
    assert!(!bind(&mut lifecycle, 2, &mut kills));
    assert!(
        lifecycle
            .receive(2, &FixtureCrypto, &delayed, &mut kills)
            .is_none()
    );
}

#[test]
fn trusted_tick_uses_existing_retention_and_revocation_age_boundaries() {
    for boundary in [POLICY_TTL_RETENTION_SECS + 10, REVOCATION_MAX_STALE_SECS] {
        let (mut lifecycle, mut kills) = setup();
        let revocation = if boundary == REVOCATION_MAX_STALE_SECS {
            RevocationInput {
                synced_at: Some(NOW),
                ..RevocationInput::default()
            }
        } else {
            RevocationInput::default()
        };
        assert!(lifecycle.tick(1, NOW, revocation.clone(), &mut kills));
        let allow = payload(1, BundleAction::Allow, NOW + 10);
        assert!(
            lifecycle
                .receive(1, &FixtureCrypto, &allow, &mut kills)
                .unwrap()
                .is_accepted()
        );
        assert!(lifecycle.begin_module_session(1));
        assert!(
            lifecycle
                .module_started(1, &request(&revocation), &mut kills)
                .is_some()
        );
        assert!(lifecycle.tick(1, NOW + boundary, revocation.clone(), &mut kills));
        assert_kills(&kills, 0);
        assert!(lifecycle.tick(1, NOW + boundary + 1, revocation, &mut kills));
        assert_kills(&kills, 1);
    }
}
