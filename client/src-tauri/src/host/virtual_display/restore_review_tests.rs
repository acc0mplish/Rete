use super::*;

#[test]
fn delayed_departure_preserves_replacement_and_last_release_is_idempotent() {
    let now = Instant::now();
    let mut w = Wanted {
        usable: true,
        running: true,
        ..Wanted::default()
    };
    let old = w.join_session(7);
    w.set_extension(7, true, None, now);
    let replacement = w.join_session(7);
    assert_eq!(w.depart(old, now), None);
    assert!(w.extending());
    assert!(w.idle_since.is_none());
    assert!(!w.extension_departed);
    assert_eq!(w.depart(replacement, now), Some(false));
    assert!(w.sessions.is_empty());
    assert!(!w.extending());
    assert!(w.extension_departed);
    assert_eq!(w.idle_since, Some(now));
    let later = now + std::time::Duration::from_secs(1);
    assert_eq!(w.depart(replacement, later), None);
    assert_eq!(w.idle_since, Some(now));
}

#[test]
fn departure_cleans_up_when_driver_is_unavailable() {
    let now = Instant::now();
    let mut w = Wanted {
        usable: true,
        running: true,
        ..Wanted::default()
    };
    let owner = w.join_session(7);
    w.set_extension(7, true, None, now);
    w.set_usable(false);
    assert_eq!(w.depart(owner, now), Some(false));
    assert!(w.sessions.is_empty());
    assert!(!w.extending());
    assert!(w.extension_departed);
    assert!(!w.owns(owner));
    assert_eq!(w.idle_since, Some(now));
    assert!(!super::super::restore_guard::can_disable_after_departure(
        true,
        None,
        Some(true),
    ));
}

#[test]
fn operator_monitor_swap_leaves_only_virtual_device_cleanup() {
    use super::super::{
        ExtensionState, SESSION_LINGER,
        plan::{Facts, Plan, Step, Wants},
        restore_guard::can_disable_after_departure,
    };

    let now = Instant::now();
    let mut w = Wanted {
        usable: true,
        running: true,
        ..Wanted::default()
    };
    let owner = w.join_session(7);
    w.set_extension(7, true, None, now);
    assert_eq!(w.extension(7, true, now), ExtensionState::On);
    let original = Facts {
        enabled: true,
        virtual_connected: true,
        virtual_active: true,
        extended: true,
        physical_active: true,
        physical_connected: vec![(1, 0)],
        ..Facts::default()
    };
    let mut plan = Plan::new(false);
    let wants = Wants {
        extend: w.extending(),
        sessions: w.sessions(now),
        ..Wants::default()
    };
    assert_eq!(plan.step(wants, &original, now), Step::Idle);
    let operator_layout = Facts {
        physical_connected: vec![(2, 0), (2, 1)],
        ..original
    };
    assert_eq!(plan.step(wants, &operator_layout, now), Step::Idle);

    assert_eq!(w.depart(owner, now), Some(false));
    assert!(w.sessions.is_empty());
    assert!(w.extension_departed);
    assert!(!w.placement_pending);
    let expired = now + SESSION_LINGER;
    let wants = Wants {
        extend: w.extending(),
        sessions: w.sessions(expired),
        ..Wants::default()
    };
    assert_eq!(plan.step(wants, &operator_layout, expired), Step::Disable);
    assert!(can_disable_after_departure(
        true,
        Some(operator_layout.enabled),
        Some(operator_layout.physical_active && !operator_layout.physical_stale),
    ));
    let after_disable = Facts {
        enabled: false,
        virtual_connected: false,
        virtual_active: false,
        extended: false,
        ..operator_layout
    };
    assert_eq!(plan.step(wants, &after_disable, expired), Step::Idle);
}

#[test]
fn privacy_release_restores_independently_of_device_ownership() {
    use super::super::{
        APPEAR_WAIT, ExtensionState, PrivacyPolicy,
        plan::{Facts, Plan, Step, Wants},
        restore_guard::Purpose,
        restore_session_tests::starting_extension,
    };

    for timeout in [false, true] {
        let (mut w, _, _, start) = starting_extension();
        let now = start + APPEAR_WAIT;
        if timeout {
            assert_eq!(w.extension(1, false, now), ExtensionState::Failed);
            assert!(w.extension_departed);
        }
        w.policy = PrivacyPolicy::Manual;
        #[cfg(windows)]
        w.set_privacy(1, true, now);
        #[cfg(not(windows))]
        {
            w.reduce_extensions(|extensions| extensions.clear());
            w.holders.insert(1);
        }
        assert!(w.extension_departed && !w.extending() && w.privacy(now));
        let mut plan = Plan::new(true);
        let facts = Facts {
            enabled: true,
            virtual_active: true,
            virtual_connected: true,
            ..Facts::default()
        };
        let mut wants = Wants {
            sessions: w.sessions(now),
            privacy: w.privacy(now),
            ..Wants::default()
        };
        assert_eq!(plan.step(wants, &facts, now), Step::Idle);
        w.set_privacy(1, false, now);
        wants.privacy = w.privacy(now);
        assert_eq!(plan.step(wants, &facts, now), Step::Disable);
        for (mut managed, enabled, expected, retained) in [
            (false, Some(true), Step::Restore, false),
            (true, None, Step::Restore, true),
            (true, Some(false), Step::Restore, false),
            (true, Some(true), Step::Disable, true),
        ] {
            let action = Purpose::planned(&plan, wants, w.extension_departed).decide(
                &plan,
                wants,
                &mut managed,
                || enabled,
                || panic!("privacy release is not ordinary departure cleanup"),
            );
            assert_eq!(action, expected);
            assert_eq!(managed, retained);
        }
        plan.isolated = false;
        let mut managed = false;
        assert_eq!(
            Purpose::planned(&plan, wants, w.extension_departed).decide(
                &plan,
                wants,
                &mut managed,
                || Some(true),
                || unreachable!(),
            ),
            Step::Idle
        );
    }
}

#[test]
fn startup_recovery_without_departure_keeps_the_planned_disable() {
    use super::super::{plan::{Plan, Step, Wants}, restore_guard::Purpose};
    let plan = Plan::new(true);
    let wants = Wants::default();
    let purpose = Purpose::planned(&plan, wants, false);
    let mut managed = false;
    assert_eq!(
        purpose.decide(&plan, wants, &mut managed, || unreachable!(), || unreachable!()),
        Step::Disable
    );
}
