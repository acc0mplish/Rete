//! M0-14: SESSION generation negotiation contract tests (PRD-2 section 8).
//!
//! These cover the pure decision table for the 13 generation-combination
//! cells; `crates/airhand-link/src/secure/m0_14.rs` pins the same cells over
//! the real handshake wire.

use airhand_proto::negotiation::{
    SessionAuditEvent, SessionNegotiationError as Err, SessionPolicy, controller_accept,
    host_select, validate_peer_range,
};
use airhand_proto::{SESSION_VERSION, negotiation::SESSION_1, negotiation::SESSION_2};

fn ranged(min: u16, max: u16, floor: u16) -> SessionPolicy {
    SessionPolicy::new(min, max, floor, true)
}

fn scalar_only(version: u16) -> SessionPolicy {
    SessionPolicy::new(version, version, version, false)
}

fn legacy() -> SessionPolicy {
    SessionPolicy::legacy()
}

/// Cell 1: old controller (scalar 1, no range) vs new [2,2] host.
#[test]
fn cell_01_legacy_controller_against_new_host_is_incompatible() {
    assert_eq!(
        host_select(ranged(2, 2, 2), 1, None),
        Err(Err::NoIntersection)
    );
    assert_eq!(
        controller_accept(legacy(), 2, None),
        Err(Err::SelectedOutOfRange {
            selected: 2,
            min: 1,
            max: 1
        })
    );
}

/// Cell 2: new [2,2] controller vs old host.
#[test]
fn cell_02_new_controller_against_legacy_host_is_incompatible() {
    assert_eq!(
        host_select(legacy(), 2, Some([2, 2])),
        Err(Err::NoIntersection)
    );
    assert_eq!(
        controller_accept(ranged(2, 2, 2), 1, None),
        Err(Err::SelectedOutOfRange {
            selected: 1,
            min: 2,
            max: 2
        })
    );
}

/// Cell 3: new [2,3] controller vs new [2,2] host selects 2.
#[test]
fn cell_03_new_23_against_new_22_selects_two() {
    assert_eq!(host_select(ranged(2, 2, 2), 2, Some([2, 3])), Ok(2));
    assert_eq!(controller_accept(ranged(2, 3, 2), 2, Some(2)), Ok(2));
}

/// Cell 4: new [2,3] controller vs range-less SESSION 2 host: missing
/// selected is the scalar value 2.
#[test]
fn cell_04_new_23_against_range_less_session2_host_accepts_missing_selected() {
    assert_eq!(host_select(scalar_only(2), 2, Some([2, 3])), Ok(2));
    // The range-less host omits selected_session_version on the wire.
    assert_eq!(controller_accept(ranged(2, 3, 2), 2, None), Ok(2));
}

/// Cell 5: reverse direction; missing selected is treated as the verdict scalar.
#[test]
fn cell_05_reverse_direction_accepts_missing_selected() {
    // Range-less SESSION 2 controller against a new [2,2] host.
    assert_eq!(host_select(ranged(2, 2, 2), 2, None), Ok(2));
    assert_eq!(controller_accept(scalar_only(2), 2, None), Ok(2));
    assert_eq!(controller_accept(scalar_only(2), 2, Some(2)), Ok(2));
    // Even a ranged controller treats an absent selected as the scalar.
    assert_eq!(controller_accept(ranged(2, 2, 2), 2, None), Ok(2));
}

/// Cell 6: no intersection is incompatible and carries no advertisement.
#[test]
fn cell_06_no_intersection_is_incompatible_without_advertisement() {
    let error = host_select(ranged(2, 3, 2), 4, Some([4, 5])).unwrap_err();
    assert_eq!(error, Err::NoIntersection);
    assert_eq!(error.audit_event(), None);
    // Capability advertisement is independent of the selection fields and is
    // omitted on any refused verdict (pinned on the wire by the link tests).
}

/// Cell 7: invalid range min > max is rejected.
#[test]
fn cell_07_inverted_range_is_rejected() {
    assert_eq!(
        host_select(ranged(2, 3, 2), 2, Some([3, 2])),
        Err(Err::InvalidRange)
    );
    assert_eq!(
        host_select(SessionPolicy::new(3, 2, 2, true), 2, Some([2, 3])),
        Err(Err::InvalidPolicy)
    );
    assert_eq!(validate_peer_range(2, Some([3, 2])), Err(Err::InvalidRange));
}

/// Cell 8: scalar outside its own declared range is an invalid range.
#[test]
fn cell_08_scalar_outside_own_range_is_rejected() {
    assert_eq!(
        host_select(ranged(2, 3, 2), 1, Some([2, 3])),
        Err(Err::InvalidRange)
    );
    assert_eq!(
        host_select(ranged(2, 3, 2), 4, Some([2, 3])),
        Err(Err::InvalidRange)
    );
    assert_eq!(validate_peer_range(1, Some([2, 3])), Err(Err::InvalidRange));
}

/// Cell 9: intro scalar outside the host range, but the ranges intersect.
#[test]
fn cell_09_scalar_outside_host_range_but_intersection_selects_highest() {
    assert_eq!(host_select(ranged(3, 3, 3), 2, Some([2, 3])), Ok(3));
    assert_eq!(controller_accept(ranged(2, 3, 2), 3, Some(3)), Ok(3));
}

/// Cell 10: controller [3,4] vs host [2,3] selects 3; verdict scalar differs
/// from selected and that is not a contradiction.
#[test]
fn cell_10_controller_34_against_host_23_selects_three() {
    assert_eq!(host_select(ranged(2, 3, 2), 3, Some([3, 4])), Ok(3));
    assert_eq!(controller_accept(ranged(3, 4, 3), 2, Some(3)), Ok(3));
}

/// Cell 11: selected outside the controller range or below the verdict scalar
/// is rejected by the controller.
#[test]
fn cell_11_selected_outside_range_or_below_scalar_is_rejected() {
    assert_eq!(
        controller_accept(ranged(3, 4, 3), 2, Some(2)),
        Err(Err::SelectedOutOfRange {
            selected: 2,
            min: 3,
            max: 4
        })
    );
    assert_eq!(
        controller_accept(ranged(3, 4, 3), 2, Some(5)),
        Err(Err::SelectedOutOfRange {
            selected: 5,
            min: 3,
            max: 4
        })
    );
    assert_eq!(
        controller_accept(ranged(2, 4, 2), 3, Some(2)),
        Err(Err::SelectedBelowScalar {
            selected: 2,
            scalar: 3
        })
    );
    // Missing selected falls back to the verdict scalar, so it is coherent.
    assert_eq!(controller_accept(ranged(2, 4, 2), 3, None), Ok(3));
}

/// Cell 12: controller floor exceeded terminates locally with an audit-only reason.
#[test]
fn cell_12_controller_floor_exceeded_is_audited_locally() {
    let error = controller_accept(ranged(2, 3, 3), 2, Some(2)).unwrap_err();
    assert_eq!(
        error,
        Err::ControllerFloorExceeded {
            selected: 2,
            floor: 3
        }
    );
    assert_eq!(
        error.audit_event(),
        Some(SessionAuditEvent::ControllerFloorExceeded {
            selected: 2,
            floor: 3
        })
    );
    assert_eq!(
        error.audit_event().unwrap().name(),
        "session_floor_exceeded"
    );
}

/// Cell 13: host floor above the intersection maximum is incompatible and no
/// pairing may be stored (pairing storage is pinned in the link tests).
#[test]
fn cell_13_host_floor_above_intersection_is_incompatible() {
    assert_eq!(
        host_select(ranged(2, 3, 3), 2, Some([2, 2])),
        Err(Err::HostFloorAboveSelection {
            selected: 2,
            floor: 3
        })
    );
    assert_eq!(
        host_select(ranged(2, 3, 3), 2, Some([2, 3])),
        Ok(3),
        "floor 3 is reachable when the intersection includes 3"
    );
}

#[test]
fn floor_above_max_is_invalid_policy_including_the_legacy_fast_path() {
    let bad = SessionPolicy::new(1, 1, 2, false);
    assert!(bad.is_legacy_session1());
    assert_eq!(host_select(bad, 1, None), Err(Err::InvalidPolicy));
    assert_eq!(controller_accept(bad, 1, None), Err(Err::InvalidPolicy));

    // The non-legacy path rejects the same invalid policy too.
    let bad = SessionPolicy::new(2, 2, 3, true);
    assert_eq!(host_select(bad, 2, Some([2, 2])), Err(Err::InvalidPolicy));
    assert_eq!(controller_accept(bad, 2, Some(2)), Err(Err::InvalidPolicy));

    // floor == max is valid and still negotiates.
    let ok = SessionPolicy::new(2, 2, 2, true);
    assert_eq!(host_select(ok, 2, Some([2, 2])), Ok(2));
    assert_eq!(controller_accept(ok, 2, Some(2)), Ok(2));
}

#[test]
fn release_policy_follows_the_default_off_session2_build_flag() {
    assert_eq!(SESSION_1, 1);
    assert_eq!(SESSION_2, 2);
    assert_eq!(SessionPolicy::release().min, SESSION_VERSION);
    #[cfg(not(feature = "session2"))]
    {
        assert_eq!(SESSION_VERSION, 1);
        assert_eq!(SessionPolicy::release(), SessionPolicy::legacy());
        assert_eq!(SessionPolicy::release().range_wire(), None);
        assert!(SessionPolicy::release().is_legacy_session1());
    }
    #[cfg(feature = "session2")]
    {
        assert_eq!(SESSION_VERSION, 2);
        assert_eq!(SessionPolicy::release().max, SESSION_2);
        assert_eq!(SessionPolicy::release().range_wire(), Some([2, 2]));
        assert!(!SessionPolicy::release().is_legacy_session1());
    }
}
