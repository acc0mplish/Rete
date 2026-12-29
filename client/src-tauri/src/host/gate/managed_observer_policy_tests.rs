use rete_module::{constraints::Constraints, decision::Decision, reason::ReasonCode};

use super::super::{OBSERVER_MODULE, tests::fixture};
use super::*;

#[test]
fn queued_request_checks_current_desktop_gate_policy() {
    for (decision, denied) in [
        (
            Decision::deny(ReasonCode::PolicyDenied),
            RecheckDenied::Blocked,
        ),
        (
            Decision::allow(Constraints::read_only().with_subsession_limit(1)),
            RecheckDenied::Changed,
        ),
    ] {
        let (gate, evidence) = fixture();
        let session_id = evidence.session_id;
        let admission = SyntheticObserverAdmission::new(&gate);
        admission
            .replace_inputs(Some(evidence), Some(false), Some(true))
            .unwrap();
        let request = admission.enqueue(10).unwrap();
        gate.m1()
            .apply_policy_decision(Some(session_id), OBSERVER_MODULE, decision, 11);
        assert_eq!(
            admission.consume(&request, 11),
            Err(SyntheticObserverError::Recheck(denied))
        );
        assert_eq!(admission.consume(&request, 11), Ok(None));
    }
}

#[test]
fn queued_request_rechecks_lock_and_screen_permission() {
    let (gate, evidence) = fixture();
    let admission = SyntheticObserverAdmission::new(&gate);
    for (locked, screen_allowed) in [(true, true), (false, false)] {
        admission
            .replace_inputs(Some(evidence.clone()), Some(false), Some(true))
            .unwrap();
        let request = admission.enqueue(10).unwrap();
        admission
            .replace_inputs(Some(evidence.clone()), Some(locked), Some(screen_allowed))
            .unwrap();
        assert_eq!(
            admission.consume(&request, 11),
            Err(SyntheticObserverError::Recheck(RecheckDenied::Blocked)),
        );
        assert_eq!(admission.consume(&request, 11), Ok(None));
    }
}

#[test]
fn queued_request_expires_during_wait() {
    let (gate, evidence) = fixture();
    let expiry = evidence.approval.expires_at;
    let admission = SyntheticObserverAdmission::new(&gate);
    admission
        .replace_inputs(Some(evidence), Some(false), Some(true))
        .unwrap();
    let request = admission.enqueue(expiry - 1).unwrap();
    assert_eq!(
        admission.consume(&request, expiry),
        Err(SyntheticObserverError::Recheck(RecheckDenied::Expired)),
    );
    assert_eq!(admission.consume(&request, expiry), Ok(None));
}

#[test]
fn queued_request_rechecks_managed_authority() {
    let (gate, evidence) = fixture();
    let admission = SyntheticObserverAdmission::new(&gate);
    let mut revised = evidence.clone();
    revised.policy_revision += 1;
    let mut re_enrolled = evidence.clone();
    re_enrolled.generation += 1;
    let mut changed_owner = evidence.clone();
    changed_owner.approval.peer_key_hash[0] ^= 1;
    for (authority, denied) in [
        (Some(revised), RecheckDenied::Changed),
        (Some(re_enrolled), RecheckDenied::Changed),
        (Some(changed_owner), RecheckDenied::Changed),
        (None, RecheckDenied::Unknown),
    ] {
        admission
            .replace_inputs(Some(evidence.clone()), Some(false), Some(true))
            .unwrap();
        let request = admission.enqueue(10).unwrap();
        admission
            .replace_inputs(authority, Some(false), Some(true))
            .unwrap();
        assert_eq!(
            admission.consume(&request, 11),
            Err(SyntheticObserverError::Recheck(denied)),
        );
        assert_eq!(admission.consume(&request, 11), Ok(None));
    }
}

#[test]
fn restored_permit_does_not_revive_pending_request() {
    let (gate, evidence) = fixture();
    let session = Some(evidence.session_id);
    let admission = SyntheticObserverAdmission::new(&gate);
    admission.replace_inputs(Some(evidence), Some(false), Some(true)).unwrap();
    let request = admission.enqueue(10).unwrap();
    gate.m1().apply_policy_decision(
        session, OBSERVER_MODULE, Decision::deny(ReasonCode::PolicyDenied), 11,
    );
    gate.m1().apply_policy_decision(
        session, OBSERVER_MODULE, Decision::allow(Constraints::read_only()), 12,
    );
    assert_eq!(
        admission.consume(&request, 13),
        Err(SyntheticObserverError::Recheck(RecheckDenied::Changed))
    );
    assert_eq!(admission.consume(&request, 13), Ok(None));
    let fresh = admission.enqueue(13).unwrap();
    assert!(admission.consume(&fresh, 14).unwrap().is_some());
}

#[test]
fn policy_update_during_capture_rejects_stale_snapshot() {
    let (gate, evidence) = fixture();
    let local = LocalEvidence { locked: Some(false), screen_allowed: Some(true) };
    let update = |at| {
        gate.m1().apply_policy_decision(
            None, OBSERVER_MODULE, Decision::allow(Constraints::read_only()), at,
        );
        Some(at)
    };
    assert!(matches!(
        gate.select_observer_with(|| Some(evidence.clone()), || local, || update(11)),
        Err(RecheckDenied::Changed)
    ));
    let selection = gate
        .select_observer_with(|| Some(evidence.clone()), || local, || Some(12))
        .unwrap();
    assert_eq!(
        selection.check_with(|| Some(evidence), || local, || update(13)),
        Err(RecheckDenied::Changed)
    );
}
