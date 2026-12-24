//! M1 snapshot execution input tests for the pure core.
//!
//! M0-07 freezes the five snapshot exception outcomes. This file pins the
//! live input signals an M1 execution owner converts into those exceptions:
//! policy immediate deny, time_limited expiry, approval expiry, local runtime
//! disable and policy TTL expiry.

use airhand_module::constraints::Constraints;
use airhand_module::decision::{
    ApprovalRequest, Approver, Decision, ParamsHash, PeerKeyHash, Snapshot, SnapshotExceptionKind,
    SnapshotSignals, StalePolicyState,
};
use airhand_module::manifest::ModuleId;
use airhand_module::reason::ReasonCode;

fn approval(expires_at: u64) -> ApprovalRequest {
    ApprovalRequest {
        approver: Approver::HostUser,
        module: ModuleId::new("terminal"),
        peer: PeerKeyHash::zero(),
        params_hash: ParamsHash::zero(),
        expires_at,
    }
}

#[test]
fn all_five_snapshot_exceptions_are_derived_from_live_signals() {
    let allow = Snapshot::capture(
        "terminal",
        Decision::allow(Constraints::unconstrained()),
        10,
    );

    assert_eq!(
        allow.due_exception(SnapshotSignals {
            policy_immediate_deny: true,
            ..SnapshotSignals::at(20)
        }),
        Some(SnapshotExceptionKind::PolicyImmediateDeny)
    );

    let timed = Snapshot::capture(
        "terminal",
        Decision::allow(Constraints::time_limited(100)),
        10,
    );
    assert_eq!(timed.due_exception(SnapshotSignals::at(99)), None);
    assert_eq!(
        timed.due_exception(SnapshotSignals::at(100)),
        Some(SnapshotExceptionKind::TimeLimitedExpired)
    );

    let pending = Snapshot::capture("terminal", Decision::pending(approval(200)), 10);
    assert_eq!(pending.due_exception(SnapshotSignals::at(199)), None);
    assert_eq!(
        pending.due_exception(SnapshotSignals::at(200)),
        Some(SnapshotExceptionKind::ApprovalExpired)
    );
    assert_eq!(
        pending.due_exception(SnapshotSignals {
            approval_expired: true,
            ..SnapshotSignals::at(150)
        }),
        Some(SnapshotExceptionKind::ApprovalExpired)
    );

    assert_eq!(
        allow.due_exception(SnapshotSignals {
            local_runtime_disabled: true,
            ..SnapshotSignals::at(20)
        }),
        Some(SnapshotExceptionKind::LocalRuntimeDisabled)
    );

    assert_eq!(
        allow.due_exception(SnapshotSignals {
            policy_stale: StalePolicyState::ExpiredWithinRetention,
            ..SnapshotSignals::at(20)
        }),
        None
    );
    for stale in [
        StalePolicyState::ExpiredBeyondRetention,
        StalePolicyState::RevocationStale,
    ] {
        assert_eq!(
            allow.due_exception(SnapshotSignals {
                policy_stale: stale,
                ..SnapshotSignals::at(20)
            }),
            Some(SnapshotExceptionKind::PolicyTtlExpired)
        );
    }
}

#[test]
fn snapshot_due_exception_respects_module_and_constraint_applicability() {
    let non_risky = Snapshot::capture(
        "session.diagnostics",
        Decision::allow(Constraints::unconstrained()),
        0,
    );
    assert_eq!(
        non_risky.due_exception(SnapshotSignals {
            policy_stale: StalePolicyState::ExpiredBeyondRetention,
            ..SnapshotSignals::at(1)
        }),
        None
    );

    let constrained = Snapshot::capture("terminal", Decision::allow(Constraints::read_only()), 0);
    assert_eq!(
        constrained.due_exception(SnapshotSignals {
            policy_stale: StalePolicyState::ExpiredBeyondRetention,
            ..SnapshotSignals::at(1)
        }),
        None
    );

    let allow = Snapshot::capture("terminal", Decision::allow(Constraints::unconstrained()), 0);
    assert_eq!(
        allow.due_exception(SnapshotSignals {
            approval_expired: true,
            ..SnapshotSignals::at(1)
        }),
        None
    );
    assert_eq!(allow.due_exception(SnapshotSignals::at(1)), None);
}

#[test]
fn snapshot_evaluate_due_uses_m0_outcome_contract() {
    let signed = Snapshot::capture(
        "terminal",
        Decision::allow(Constraints::time_limited(50)),
        10,
    );
    let outcome = signed
        .evaluate_due(SnapshotSignals::at(50))
        .expect("deadline fires")
        .expect("outcome is applicable");
    assert_eq!(outcome.kind, SnapshotExceptionKind::TimeLimitedExpired);
    assert_eq!(outcome.decision, Decision::deny(ReasonCode::PolicyDenied));
    assert!(outcome.terminate_subsession);
    assert!(outcome.audit_required);
    assert_eq!(outcome.audit_reason, ReasonCode::PolicyDenied);
    assert!(outcome.core_session_continues);

    let pending = Snapshot::capture("terminal", Decision::pending(approval(70)), 10);
    assert_eq!(pending.next_deadline(), Some(70));
    let outcome = pending
        .evaluate_due(SnapshotSignals::at(70))
        .expect("approval deadline fires")
        .expect("outcome is applicable");
    assert_eq!(outcome.kind, SnapshotExceptionKind::ApprovalExpired);
    assert_eq!(outcome.audit_reason, ReasonCode::ApprovalDenied);
}

#[test]
fn next_deadline_tracks_earliest_applicable_instant() {
    assert_eq!(
        Snapshot::capture("terminal", Decision::allow(Constraints::unconstrained()), 0)
            .next_deadline(),
        None
    );
    assert_eq!(
        Snapshot::capture("terminal", Decision::deny(ReasonCode::PolicyDenied), 0).next_deadline(),
        None
    );
    assert_eq!(
        Snapshot::capture(
            "terminal",
            Decision::allow(Constraints::time_limited(90)),
            0
        )
        .next_deadline(),
        Some(90)
    );
    assert_eq!(
        Snapshot::capture("terminal", Decision::pending(approval(60)), 0).next_deadline(),
        Some(60)
    );
}
