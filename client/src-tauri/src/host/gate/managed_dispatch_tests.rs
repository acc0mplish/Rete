use std::sync::Barrier;
use std::thread;

use rete_module::{decision::Decision, reason::ReasonCode};

use super::{
    tests::{READY, fixture},
    *,
};

#[test]
fn lock_after_selection_denies_dispatch_and_unlock_does_not_restore_selection() {
    let (gate, evidence) = fixture();
    let selection = gate
        .select_observer_with(|| Some(evidence.clone()), || READY, || Some(10))
        .unwrap();
    assert_eq!(
        selection.check_with(
            || Some(evidence.clone()),
            || LocalEvidence {
                locked: Some(true),
                ..READY
            },
            || Some(11),
        ),
        Err(RecheckDenied::Blocked),
    );
    assert_eq!(
        selection.check_with(|| Some(evidence), || READY, || Some(12)),
        Err(RecheckDenied::AlreadyUsed),
    );
}

#[test]
fn host_policy_revocation_after_selection_denies_dispatch() {
    let (gate, evidence) = fixture();
    let selection = gate
        .select_observer_with(|| Some(evidence.clone()), || READY, || Some(10))
        .unwrap();
    gate.m1().apply_policy_decision(
        None,
        OBSERVER_MODULE,
        Decision::deny(ReasonCode::PolicyDenied),
        11,
    );
    assert_eq!(
        selection.check_with(|| Some(evidence), || READY, || Some(11)),
        Err(RecheckDenied::Blocked),
    );
}

#[test]
fn competing_dispatches_can_consume_a_selection_only_once() {
    let (gate, evidence) = fixture();
    let selection = gate
        .select_observer_with(|| Some(evidence.clone()), || READY, || Some(10))
        .unwrap();
    let start = Barrier::new(2);
    let attempt = || {
        start.wait();
        selection.check_with(|| Some(evidence.clone()), || READY, || Some(11))
    };
    let (a, b) = thread::scope(|scope| {
        let other = scope.spawn(&attempt);
        (attempt(), other.join().unwrap())
    });
    assert!(matches!(
        (a, b),
        (Ok(()), Err(RecheckDenied::AlreadyUsed)) | (Err(RecheckDenied::AlreadyUsed), Ok(())),
    ));
}

#[test]
fn changed_host_constraints_reject_even_when_still_read_only() {
    use rete_module::constraints::Constraints;

    let (gate, evidence) = fixture();
    let selection = gate
        .select_observer_with(|| Some(evidence.clone()), || READY, || Some(10))
        .unwrap();
    gate.m1().apply_policy_decision(
        None,
        OBSERVER_MODULE,
        Decision::allow(Constraints::read_only().with_subsession_limit(1)),
        11,
    );
    assert_eq!(
        selection.check_with(|| Some(evidence), || READY, || Some(11)),
        Err(RecheckDenied::Changed),
    );
}
