use super::*;

#[test]
fn departure_disable_requires_owned_device_and_known_active_local_display() {
    assert!(can_disable_after_departure(true, Some(true), Some(true)));
    for (managed, enabled, local) in [
        (false, Some(true), Some(true)),
        (true, None, Some(true)),
        (true, Some(false), Some(true)),
        (true, Some(true), None),
        (true, Some(true), Some(false)),
    ] {
        assert!(!can_disable_after_departure(managed, enabled, local));
    }
}

#[test]
fn unknown_topology_and_remaining_owner_keep_the_shared_extension() {
    use super::super::{
        ExtensionState, SESSION_LINGER,
        plan::{Plan, Step, Wants},
        restore_session_tests::starting_extension,
    };

    let (mut w, first, extension, now) = starting_extension();
    let second = w.join_session(2);
    w.set_extension(2, true, Some(extension), now);
    assert!(w.finish_placement(extension));
    assert_eq!(w.extension(2, true, now), ExtensionState::On);
    assert_eq!(w.depart(first, now), Some(true));

    let wants = Wants {
        extend: w.extending(),
        sessions: w.sessions(now),
        ..Wants::default()
    };
    let mut plan = Plan::new(false);
    assert_eq!(plan.without_topology(wants, true, now), None);
    assert!(w.owns(second));
    assert_eq!(w.extension(2, true, now), ExtensionState::On);
    assert_eq!(w.extension_layout, Some(extension));
    assert!(!w.extension_departed);
    assert_eq!(w.idle_since, None);

    assert_eq!(w.depart(second, now), Some(false));
    let expired = now + SESSION_LINGER;
    let wants = Wants {
        extend: w.extending(),
        sessions: w.sessions(expired),
        ..Wants::default()
    };
    assert_eq!(
        plan.without_topology(wants, true, expired),
        Some(Step::Disable)
    );
    assert!(w.extension_departed);
    assert!(!can_disable_after_departure(true, Some(true), None));
}

#[test]
fn unknown_driver_suspends_ownership_until_confirmed() {
    let mut managed = true;
    assert!(!observe_owned(&mut managed, None));
    assert!(managed);
    assert!(observe_owned(&mut managed, Some(true)));
    assert!(!observe_owned(&mut managed, Some(false)));
    assert!(!observe_owned(&mut managed, Some(true)));
}

#[test]
fn status_loss_before_replacement_keeps_cleanup_conditional() {
    use super::super::{ExtensionState, restore_session_tests::starting_extension};

    for replace in [false, true] {
        let (mut w, owner, _, now) = starting_extension();
        w.set_usable(false);
        assert_eq!(w.extension(1, false, now), ExtensionState::Unavailable);
        assert!(!w.extending());
        let current = if replace {
            let replacement = w.join_session(1);
            assert_eq!(w.depart(owner, now), None);
            assert!(w.owns(replacement));
            replacement
        } else {
            owner
        };
        assert_eq!(w.depart(current, now), Some(false));
        assert!(w.extension_departed);
        assert!(!can_disable_after_departure(true, Some(true), None));
    }
}

#[test]
fn headless_purpose_matrix_after_release() {
    use super::super::restore_session_tests::starting_extension;
    let (mut w, _, _, now) = starting_extension();
    w.release_requests(1);
    assert!(w.extension_departed);
    let plan = Plan::new(false);
    let mut wants = Wants { sessions: w.sessions(now), ..Wants::default() };
    assert_eq!(Purpose::for_rebuild(wants), None);
    let mut facts = Facts { enabled: true, virtual_active: true, ..Facts::default() };
    for (purpose, expected) in [
        (Purpose::planned(&plan, wants, w.extension_departed), Step::Idle),
        (Purpose::Resolution, Step::Disable),
        (Purpose::for_rebuild(Wants { layout: true, ..wants }).unwrap(), Step::Disable),
        (Purpose::Extension, Step::Disable),
    ] {
        wants.layout = purpose == Purpose::ManualLayout;
        wants.extend = purpose == Purpose::Extension;
        for (mut managed, enabled, action) in [
            (true, Some(true), expected),
            (false, Some(true), Step::Idle),
            (true, Some(false), Step::Idle),
            (true, None, Step::Idle),
        ] {
            assert_eq!(
                purpose.decide(&plan, wants, &mut managed, || enabled, || Some(facts.clone())),
                action, "{purpose:?}"
            );
        }
        if matches!(purpose, Purpose::Resolution | Purpose::ManualLayout) {
            let mut owned = true;
            let mut check = |f| purpose.decide(&plan, wants, &mut owned, || Some(true), || f);
            assert_eq!(check(None), Step::Idle);
            facts.physical_connected.push((1, 0));
            assert_eq!(check(Some(facts.clone())), Step::Idle);
            facts.physical_connected.clear();
            facts.physical_stale = true;
            assert_eq!(check(Some(facts.clone())), Step::Idle);
            facts.physical_stale = false;
            facts.physical_active = true;
            let local = if wants.layout { Step::Disable } else { Step::Idle };
            assert_eq!(check(Some(facts.clone())), local);
            facts.physical_active = false;
        }
    }
}

#[test]
fn last_demand_loss_fences_cleanup_before_lease_drop() {
    use super::super::{APPEAR_WAIT, ExtensionState, restore_session_tests::starting_extension};

    for transition in ["off", "release", "timeout", "reject", "driver", "clear"] {
        let (mut w, owner, _, now) = starting_extension();
        let generation = w.restore_generation;
        match transition {
            "off" => w.set_extension(1, false, None, now),
            "release" => w.release_requests(1),
            "timeout" => {
                assert_eq!(w.extension(1, false, now + APPEAR_WAIT), ExtensionState::Failed);
            }
            "reject" => w.reject_extension(1),
            "driver" => w.fail_extensions(),
            "clear" => w.reduce_extensions(|extensions| extensions.clear()),
            _ => unreachable!(),
        }
        assert!(!w.extending());
        assert!(w.extension_departed && w.restore_generation > generation);
        assert!(w.owns(owner));
        assert!(!can_disable_after_departure(false, Some(true), Some(true)));
        assert_eq!(w.depart(owner, now), Some(false));
        assert!(w.extension_departed);
    }
}

#[test]
fn partial_release_and_timeout_leave_other_demand_intact() {
    use super::super::{APPEAR_WAIT, ExtensionState, restore_session_tests::starting_extension};

    let (mut w, _, layout, now) = starting_extension();
    w.join_session(2);
    w.set_extension(2, true, Some(layout), now);
    assert_eq!(w.extension(1, false, now + APPEAR_WAIT), ExtensionState::Failed);
    w.release_requests(1);
    assert!(w.extending() && !w.extension_departed);
    w.release_requests(2);
    assert!(!w.extending() && w.extension_departed);
}

#[test]
fn failed_physical_restore_preserves_marker_and_retries() {
    let mut plan = Plan::new(true);
    let mut marker = true;
    let wants = Wants::default();
    let mut managed = false;
    for result in [Err("unavailable"), Ok(())] {
        let purpose = Purpose::planned(&plan, wants, true);
        assert_eq!(purpose, Purpose::RestorePrivacy);
        assert_eq!(
            purpose.decide(&plan, wants, &mut managed, || Some(true), || unreachable!()),
            Step::Restore
        );
        assert_eq!(restore_local(&mut plan, || result, || marker = false), result);
        assert_eq!(plan.isolated, result.is_err());
        assert_eq!(marker, result.is_err());
    }
}
