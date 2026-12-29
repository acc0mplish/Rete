use rete_module::{constraints::Constraints, reason::ReasonCode};

use super::{
    super::tests::{READY, fixture},
    *,
};

#[test]
fn local_preflight_refuses_blocked_and_unknown_evidence() {
    let (gate, evidence) = fixture();
    for (locked, screen_allowed, reason) in [
        (Some(true), Some(true), RecheckDenied::Blocked),
        (Some(false), Some(false), RecheckDenied::Blocked),
        (None, Some(true), RecheckDenied::Unknown),
        (Some(false), None, RecheckDenied::Unknown),
    ] {
        assert_eq!(
            HostEvidence::capture(
                &gate,
                || Some(evidence.clone()),
                || LocalEvidence {
                    locked,
                    screen_allowed
                },
                || Some(10),
            )
            .err(),
            Some(reason),
        );
    }
}

#[test]
fn expired_approval_authority_and_policy_are_refused_at_the_boundary() {
    let (gate, evidence) = fixture();
    let mut authority_expiring = evidence.clone();
    authority_expiring.valid_until = 20;
    for (evidence, expires) in [(authority_expiring, 20), (evidence.clone(), 30)] {
        assert_eq!(
            HostEvidence::capture(&gate, || Some(evidence), || READY, || Some(expires)).err(),
            Some(RecheckDenied::Expired),
        );
    }
    gate.m1().apply_policy_decision(
        None,
        OBSERVER_MODULE,
        Decision::allow(Constraints {
            expires_at: Some(20),
            ..Constraints::read_only()
        }),
        11,
    );
    assert_eq!(
        HostEvidence::capture(&gate, || Some(evidence), || READY, || Some(20)).err(),
        Some(RecheckDenied::Expired),
    );
}

#[test]
fn host_policy_must_explicitly_allow_read_only() {
    let (gate, evidence) = fixture();
    for (at, decision) in [
        (11, Decision::allow(Constraints::unconstrained())),
        (12, Decision::deny(ReasonCode::PolicyDenied)),
        (
            13,
            Decision::allow(Constraints::read_only().with_subsession_limit(0)),
        ),
    ] {
        gate.m1()
            .apply_policy_decision(None, OBSERVER_MODULE, decision, at);
        assert_eq!(
            HostEvidence::capture(&gate, || Some(evidence.clone()), || READY, || Some(at)).err(),
            Some(RecheckDenied::Blocked),
        );
    }
}

#[test]
fn unknown_lock_at_dispatch_consumes_selection() {
    let (gate, evidence) = fixture();
    let selection = gate
        .select_observer_with(|| Some(evidence.clone()), || READY, || Some(10))
        .unwrap();
    for (locked, reason) in [
        (None, RecheckDenied::Unknown),
        (Some(false), RecheckDenied::AlreadyUsed),
    ] {
        assert_eq!(
            selection.check_with(
                || Some(evidence.clone()),
                || LocalEvidence { locked, ..READY },
                || Some(11)
            ),
            Err(reason)
        );
    }
}
