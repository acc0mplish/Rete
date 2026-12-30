use super::common::{
    FixtureCrypto, NOW, approval_hash_a, dev_a, fixture_sign, group_a_eng, org_a, pin_for, pk_a,
    pk_b, revocation_id_a,
};
use super::fixture::{EXPIRES, RecordingEnforcer, bundle, receive};
use rete_module::decision::{AuditAvailability, Decision, EntitlementState};
use rete_module::identity::{
    DeviceRole, OrgPin, RegistrationProof, RegistrationVerifyContext, Signature,
    VerifiedRegistration, verify_registration_proof,
};
use rete_module::policy::{
    BundleAction, EvaluationPhase, LocalPolicyAction, PolicyBundle, PolicyEvaluationRequest,
    PolicyExceptionReview, PolicyExceptionReviewContext, PolicyStore, RevocationInput,
};
use rete_module::reason::ReasonCode;

pub(super) const MODULE: &str = "clipboard.files";
pub(super) const START: u64 = EXPIRES + 1;
const DAY: u64 = 24 * 60 * 60;

pub(super) struct Fixture {
    pub(super) store: PolicyStore,
    pub(super) registration: VerifiedRegistration,
    pub(super) pin: OrgPin,
    pub(super) revocation: RevocationInput,
}

impl Fixture {
    pub(super) fn new(module: &str) -> Self {
        let pin = pin_for(org_a(), pk_b());
        let proof = |signature| {
            RegistrationProof::new(
                org_a(),
                dev_a(),
                pk_a(),
                DeviceRole::Both,
                NOW,
                START + 4 * DAY,
                revocation_id_a(),
                approval_hash_a(),
                vec![group_a_eng()],
                signature,
            )
        };
        let unsigned = proof(Signature::from_bytes([0; 64]));
        let registration = verify_registration_proof(
            &FixtureCrypto,
            proof(fixture_sign(&pk_b(), &unsigned.signing_input())),
            &RegistrationVerifyContext {
                now: NOW,
                pin: Some(&pin),
                expected_approval_code: None,
            },
        )
        .unwrap();
        let mut fixture = Self {
            store: PolicyStore::new(),
            registration,
            pin,
            revocation: RevocationInput {
                synced_at: Some(NOW),
                ..RevocationInput::default()
            },
        };
        let mut policy = bundle(*dev_a().as_bytes(), 1, NOW, EXPIRES);
        policy.set_module_action(module, BundleAction::Deny);
        fixture.receive(policy, NOW);
        fixture
    }

    pub(super) fn receive(&mut self, policy: PolicyBundle, now: u64) {
        assert!(
            receive(
                &mut self.store,
                policy,
                now,
                &self.revocation,
                &mut RecordingEnforcer::default(),
            )
            .is_accepted()
        );
    }

    pub(super) fn context(
        &self,
        module: &'static str,
        now: u64,
    ) -> PolicyExceptionReviewContext<'_> {
        PolicyExceptionReviewContext {
            store: &self.store,
            registration: Some(&self.registration),
            registration_generation: 1,
            pin: &self.pin,
            evaluation: PolicyEvaluationRequest {
                now,
                device_id: dev_a(),
                module,
                phase: EvaluationPhase::DuringSession,
                local_policy: LocalPolicyAction::Allow,
                peer_id: None,
                revocation: &self.revocation,
                audit: AuditAvailability::Available,
                entitlement: EntitlementState::Valid,
            },
        }
    }
}

pub(super) fn start(context: &PolicyExceptionReviewContext<'_>) -> Option<PolicyExceptionReview> {
    PolicyExceptionReview::start(context, "Synthetic review request", true, true)
}

#[test]
fn review_time_boundaries_preserve_existing_deny() {
    let fixture = Fixture::new(MODULE);
    assert!(start(&fixture.context(MODULE, EXPIRES)).is_none());
    let context = fixture.context(MODULE, START);
    let before = fixture.store.evaluate(&context.evaluation).unwrap();
    let review = start(&context).unwrap();
    assert_eq!(
        before.evaluation.decision,
        Decision::Deny {
            reason: ReasonCode::PolicyDenied
        }
    );
    assert_eq!(fixture.store.evaluate(&context.evaluation).unwrap(), before);
    let review = review
        .recheck(&fixture.context(MODULE, START + DAY - 1))
        .unwrap();
    assert!(
        review
            .recheck(&fixture.context(MODULE, START + DAY))
            .is_none()
    );
    assert!(
        start(&context)
            .unwrap()
            .recheck(&fixture.context(MODULE, START - 1))
            .is_none()
    );
    let review = start(&context)
        .unwrap()
        .recheck(&fixture.context(MODULE, START + 2))
        .unwrap();
    assert!(
        review
            .recheck(&fixture.context(MODULE, START + 1))
            .is_none()
    );
}

#[test]
fn review_rejects_revoked_device_or_issuer_and_regressed_sync() {
    let fixture = Fixture::new(MODULE);
    let mut context = fixture.context(MODULE, START);
    for revocation in [
        RevocationInput {
            revoked_device_keys: vec![dev_a()],
            ..fixture.revocation.clone()
        },
        RevocationInput {
            revoked_issuers: vec![*fixture.pin.key_id()],
            ..fixture.revocation.clone()
        },
        RevocationInput::default(),
        RevocationInput {
            synced_at: Some(START + 1),
            ..RevocationInput::default()
        },
    ] {
        let mut current = fixture.context(MODULE, START);
        current.evaluation.revocation = &revocation;
        assert!(start(&current).is_none());
        assert!(start(&context).unwrap().recheck(&current).is_none());
    }
    let newer = RevocationInput {
        synced_at: Some(START),
        ..RevocationInput::default()
    };
    let review = start(&context).unwrap();
    context.evaluation.revocation = &newer;
    let review = review.recheck(&context).unwrap();
    assert!(
        review
            .recheck(&fixture.context(MODULE, START + 1))
            .is_none()
    );
    assert!(start(&fixture.context(MODULE, NOW + 3 * DAY + 1)).is_none());
}
