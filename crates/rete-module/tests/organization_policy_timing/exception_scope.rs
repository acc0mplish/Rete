use super::common::{NOW, dev_a, group_a_eng, group_a_ops};
use super::exception_review::{Fixture, MODULE, START, start};
use super::fixture::{EXPIRES, bundle};
use rete_module::decision::{AuditAvailability, RISKY_MODULES};
use rete_module::identity::DeviceId;
use rete_module::policy::{BundleAction, LocalPolicyAction, PolicyExceptionReview};

#[test]
fn review_excludes_all_risky_modules_and_local_denies() {
    for module in RISKY_MODULES {
        let fixture = Fixture::new(module);
        let context = fixture.context(module, START);
        assert!(
            fixture
                .store
                .evaluate(&context.evaluation)
                .unwrap()
                .evaluation
                .decision
                .is_deny()
        );
        assert!(start(&context).is_none(), "{module}");
    }

    let fixture = Fixture::new(MODULE);
    let mut context = fixture.context(MODULE, START);
    context.evaluation.local_policy = LocalPolicyAction::Deny;
    assert!(start(&context).is_none());
}

#[test]
fn review_invalidates_on_new_verified_policy_even_before_next_session() {
    let mut fixture = Fixture::new(MODULE);
    let review = start(&fixture.context(MODULE, START)).unwrap();
    let unchecked = start(&fixture.context(MODULE, START)).unwrap();
    let mut policy = bundle(*group_a_eng().as_bytes(), 1, START, START + 60);
    policy.set_module_action(MODULE, BundleAction::Allow);
    fixture.receive(policy, START);

    let context = fixture.context(MODULE, START);
    assert!(
        fixture
            .store
            .evaluate(&context.evaluation)
            .unwrap()
            .evaluation
            .decision
            .is_deny()
    );
    assert!(review.recheck(&context).is_none());
    assert!(start(&context).is_none());

    let after_expiry = fixture.context(MODULE, START + 61);
    assert!(start(&after_expiry).is_some());
    assert!(unchecked.recheck(&after_expiry).is_none());
}

#[test]
fn review_invalidates_on_registration_and_target_changes() {
    let fixture = Fixture::new(MODULE);
    let original = fixture.context(MODULE, START);
    let mut changed = fixture.context(MODULE, START);
    changed.registration_generation += 1;
    assert!(start(&original).unwrap().recheck(&changed).is_none());

    changed.registration_generation = original.registration_generation;
    changed.registration = None;
    assert!(start(&original).unwrap().recheck(&changed).is_none());

    changed.registration = original.registration;
    changed.evaluation.device_id = DeviceId::from_bytes([17; 16]);
    assert!(start(&changed).is_none());
    assert!(start(&original).unwrap().recheck(&changed).is_none());

    changed.evaluation = original.evaluation;
    changed.evaluation.module = "clipboard.text-image";
    assert!(start(&changed).is_none());
    assert!(start(&original).unwrap().recheck(&changed).is_none());

    changed.evaluation = original.evaluation;
    changed.evaluation.peer_id = Some(DeviceId::from_bytes([18; 16]));
    assert!(start(&original).unwrap().recheck(&changed).is_none());
}

#[test]
fn review_uses_verified_audience_and_explicit_deny_evidence() {
    let mut fixture = Fixture::new(MODULE);
    let device = *dev_a().as_bytes();
    fixture.receive(bundle(device, 2, NOW, EXPIRES), NOW);
    assert!(start(&fixture.context(MODULE, START)).is_none());

    let mut group = bundle(*group_a_eng().as_bytes(), 1, NOW, EXPIRES);
    group.set_policy_tag("file-transfer", BundleAction::Deny);
    fixture.receive(group, NOW);
    assert!(start(&fixture.context(MODULE, START)).is_some());

    // Receipt trusts its own group context. Review matches the stored
    // bundle again against the supplied signed registration.
    let mut unmatched_store = Fixture::new(MODULE);
    let mut policy = bundle(*group_a_ops().as_bytes(), 1, NOW, EXPIRES);
    policy.set_module_action(MODULE, BundleAction::Deny);
    let groups = [group_a_ops()];
    let context = rete_module::policy::PolicyVerifyContext::new(
        NOW,
        super::common::org_a(),
        dev_a(),
        &groups,
        &unmatched_store.pin,
    );
    policy.set_signature(super::common::fixture_sign(
        &super::common::pk_b(),
        &policy.signing_input(),
    ));
    assert!(
        unmatched_store
            .store
            .receive(
                &super::common::FixtureCrypto,
                &context,
                &policy.to_cbor(),
                &unmatched_store.revocation,
            )
            .is_accepted()
    );
    assert!(start(&unmatched_store.context(MODULE, START)).is_none());
}

#[test]
fn review_leaves_peer_denies_and_composed_constraints_outside_eligibility() {
    let mut fixture = Fixture::new(MODULE);
    let mut group = bundle(*group_a_eng().as_bytes(), 1, NOW, EXPIRES);
    group.set_module_action(MODULE, BundleAction::TimeLimited);
    group.set_time_limited_secs(MODULE, 30);
    fixture.receive(group, NOW);
    fixture.store.begin_module_session();
    let context = fixture.context(MODULE, START);
    assert!(
        fixture
            .store
            .evaluate(&context.evaluation)
            .unwrap()
            .evaluation
            .decision
            .is_deny()
    );
    assert!(start(&context).is_none());

    let mut group = bundle(*group_a_eng().as_bytes(), 2, NOW, EXPIRES);
    group.set_peer_allowlist(MODULE, vec![[19; 16]]);
    fixture.receive(group, NOW);
    let context = fixture.context(MODULE, START);
    assert!(
        fixture
            .store
            .evaluate(&context.evaluation)
            .unwrap()
            .evaluation
            .decision
            .is_deny()
    );
    assert!(start(&context).is_none());
}

#[test]
fn review_requires_explicit_request_admin_confirmation_and_audit() {
    let fixture = Fixture::new(MODULE);
    let mut context = fixture.context(MODULE, START);
    for (reason, admin, audit) in [
        (" ", true, true),
        ("review", false, true),
        ("review", true, false),
    ] {
        assert!(PolicyExceptionReview::start(&context, reason, admin, audit).is_none());
    }
    let review = start(&context).unwrap();
    context.evaluation.audit = AuditAvailability::Unavailable;
    assert!(start(&context).is_none());
    assert!(review.recheck(&context).is_none());
}
