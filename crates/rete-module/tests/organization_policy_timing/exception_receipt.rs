use super::common::{NOW, dev_a};
use super::exception_review::{Fixture, MODULE, START};
use super::fixture::{EXPIRES, bundle};
use rete_module::decision::{AuditAvailability, RISKY_MODULES};
use rete_module::identity::DeviceId;
use rete_module::policy::{
    BundleAction, PolicyExceptionReview as Review, RevocationInput,
};

const REASON: &str = "Synthetic review request";
const DAY: u64 = 24 * 60 * 60;

#[test]
fn binds_confirmation_and_audit_to_the_same_request_and_target() {
    let fixture = Fixture::new(MODULE);
    let mut context = fixture.context(MODULE, START);
    let peer = DeviceId::from_bytes([18; 16]);
    context.evaluation.peer_id = Some(peer);
    let before = fixture.store.evaluate(&context.evaluation).unwrap();
    assert!(before.evaluation.decision.is_deny());

    let first = Review::request(&context, REASON).unwrap();
    let second = Review::request(&context, REASON).unwrap();
    let mut previous_id = None;
    for pending in [first, second] {
        let mut request_id = None;
        let confirmed = Review::confirm(pending, &context, |event| {
            assert_ne!(Some(event.request_id), previous_id);
            assert_eq!(event.reason, REASON);
            assert_eq!(event.context.evaluation.module, MODULE);
            assert_eq!(event.context.evaluation.peer_id, Some(peer));
            request_id = Some(event.request_id);
            Ok::<_, ()>(())
        })
        .unwrap();
        let recorded = Review::record(confirmed, &context, |event| {
            assert_eq!(Some(event.request_id), request_id);
            assert_eq!(event.reason, REASON);
            assert_eq!(event.context.evaluation.device_id, dev_a());
            assert_eq!(event.context.evaluation.peer_id, Some(peer));
            Ok::<_, ()>(())
        })
        .unwrap();
        assert!(Review::finish(recorded, &context).is_some());
        assert_eq!(fixture.store.evaluate(&context.evaluation).unwrap(), before);
        previous_id = request_id;
    }
}

#[test]
fn rejects_invalid_reason_failed_confirmation_and_failed_audit() {
    let fixture = Fixture::new(MODULE);
    let context = fixture.context(MODULE, START);
    for reason in ["", " \t\n", &"x".repeat(1025), &"é".repeat(513)] {
        assert!(Review::request(&context, reason).is_none());
    }
    assert!(Review::request(&context, &"x".repeat(1024)).is_some());

    let pending = Review::request(&context, REASON).unwrap();
    assert!(Review::confirm(pending, &context, |_| Err(())).is_none());

    let pending = Review::request(&context, REASON).unwrap();
    let confirmed = Review::confirm(pending, &context, |_| Ok::<_, ()>(())).unwrap();
    assert!(Review::record(confirmed, &context, |_| Err(())).is_none());

    for module in RISKY_MODULES {
        let risky = Fixture::new(module);
        assert!(Review::request(&risky.context(module, START), REASON).is_none());
    }
}

#[test]
fn checks_current_context_at_each_transition() {
    let fixture = Fixture::new(MODULE);
    let original = fixture.context(MODULE, START);
    let mut changed = fixture.context(MODULE, START);
    changed.registration_generation += 1;
    let pending = Review::request(&original, REASON).unwrap();
    assert!(Review::confirm(pending, &changed, |_| -> Result<(), ()> {
        panic!("confirmation called after re-registration")
    })
    .is_none());

    let pending = Review::request(&original, REASON).unwrap();
    let confirmed = Review::confirm(pending, &original, |_| Ok::<_, ()>(())).unwrap();
    changed.registration_generation = original.registration_generation;
    changed.evaluation.peer_id = Some(DeviceId::from_bytes([18; 16]));
    assert!(Review::record(confirmed, &changed, |_| -> Result<(), ()> {
        panic!("audit called for a different peer")
    })
    .is_none());

    assert!(Review::request(&changed, REASON).is_some());
    let pending = Review::request(&original, REASON).unwrap();
    let confirmed = Review::confirm(pending, &original, |_| Ok::<_, ()>(())).unwrap();
    let recorded = Review::record(confirmed, &original, |_| Ok::<_, ()>(())).unwrap();
    assert!(Review::finish(recorded, &changed).is_none());
}

#[test]
fn rejects_replaced_policy_even_after_replacement_expires() {
    let mut fixture = Fixture::new(MODULE);
    let original = fixture.context(MODULE, START);
    let pending = Review::request(&original, REASON).unwrap();
    let confirmed = Review::confirm(pending, &original, |_| Ok::<_, ()>(())).unwrap();
    let recorded = Review::record(confirmed, &original, |_| Ok::<_, ()>(())).unwrap();

    let mut replacement = bundle(*dev_a().as_bytes(), 2, START, START + 60);
    replacement.set_module_action(MODULE, BundleAction::Deny);
    fixture.receive(replacement, START);
    let current = fixture.context(MODULE, START + 61);
    assert!(Review::request(&current, REASON).is_some());
    assert!(Review::finish(recorded, &current).is_none());
}

#[test]
fn checks_expiry_revocation_and_clock_at_final_review() {
    let fixture = Fixture::new(MODULE);
    let peer = DeviceId::from_bytes([18; 16]);
    let mut initial = fixture.context(MODULE, START);
    initial.evaluation.peer_id = Some(peer);
    let mut later = fixture.context(MODULE, START + 1);
    later.evaluation.peer_id = Some(peer);
    let revoked_peer = RevocationInput {
        synced_at: Some(START + 1),
        revoked_device_keys: vec![peer],
        ..RevocationInput::default()
    };
    let mut revoked = fixture.context(MODULE, START + 1);
    revoked.evaluation.revocation = &revoked_peer;
    let mut reregistered = fixture.context(MODULE, START + 1);
    reregistered.registration_generation += 1;
    let mut unavailable = fixture.context(MODULE, START + 1);
    unavailable.evaluation.audit = AuditAvailability::Unavailable;

    for mut current in [
        fixture.context(MODULE, START + DAY),
        fixture.context(MODULE, START),
        fixture.context(MODULE, EXPIRES),
        revoked,
        reregistered,
        unavailable,
    ] {
        current.evaluation.peer_id = Some(peer);
        let pending = Review::request(&initial, REASON).unwrap();
        let confirmed = Review::confirm(pending, &initial, |_| Ok::<_, ()>(())).unwrap();
        let recorded = Review::record(confirmed, &later, |_| Ok::<_, ()>(())).unwrap();
        assert!(Review::finish(recorded, &current).is_none());
    }
}
