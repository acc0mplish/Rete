use super::{LocalLayout::*, Plan, RestoreOutcome::*, restore_local};
use std::{cell::RefCell, collections::VecDeque};

#[test]
fn lost_driver_revokes_on_and_retries_even_when_unusable() {
    use super::{isolation_lost, recovery_pending, revoke_isolation};
    use super::super::{PrivacyPolicy, PrivacyState, Wanted, privacy_status};
    use std::time::Instant;

    for (enabled, usable) in [(None, false), (Some(false), true), (None, true)] {
        let mut plan = Plan::new(true);
        let now = Instant::now();
        let mut w = Wanted {
            policy: PrivacyPolicy::Manual,
            running: true,
            usable: true,
            on: true,
            ..Default::default()
        };
        w.holders.insert(1);
        assert!(!isolation_lost(&plan, w.privacy(now), Some(true)));
        assert!(isolation_lost(&plan, w.privacy(now), enabled));
        revoke_isolation(&mut w, usable);
        assert!(!w.on && !w.privacy(now));
        assert_eq!(w.usable, usable);
        assert_ne!(privacy_status(&w, now).state, PrivacyState::On);
        let mut marker = true;
        for layout in [Uncertain, Viable] {
            assert!(recovery_pending(&plan, w.privacy(now)));
            assert!(marker);
            restore_local(
                &mut plan,
                || Ok::<_, &str>(layout),
                None::<fn() -> Result<(), &'static str>>,
                || panic!("unexpected layout write"),
                || marker = false,
            ).unwrap();
        }
        assert!(!marker && !plan.isolated && !w.on);
    }
}

#[test]
fn successful_disable_releases_ownership_before_failed_verification() {
    use super::owned_disable;
    use std::cell::Cell;

    let managed = Cell::new(true);
    let disables = Cell::new(0);
    let mut plan = Plan::new(true);
    let mut marker = true;
    for retry in [false, true] {
        // On retry the operator has enabled the device again.
        let disable = owned_disable(&managed, Some(true), || {
            disables.set(disables.get() + 1);
            Ok(())
        });
        let mut first = true;
        let result = restore_local(
            &mut plan,
            || {
                if std::mem::take(&mut first) {
                    return Ok(NeedsRecovery);
                }
                assert!(!managed.get());
                if retry { Ok(Viable) } else { Err("verify") }
            },
            disable,
            || {
                assert!(retry);
                Ok(())
            },
            || marker = false,
        );
        assert_eq!(result, if retry { Ok(Restored) } else { Err("verify") });
        assert_eq!(marker, !retry);
        assert_eq!(plan.isolated, marker);
        assert_eq!(disables.get(), 1);
        assert!(!managed.get());
    }
}

#[test]
fn recovery_checks_the_live_layout_before_mutating_and_after_applying() {
    for (snapshots, owned, expected, calls) in [
        (vec![Viable], false, Preserved, vec!["inspect", "clear"]),
        (vec![Viable], true, Preserved, vec!["inspect", "clear"]),
        (vec![Uncertain], true, Deferred(Uncertain), vec!["inspect"]),
        (vec![NoPhysical], true, Deferred(NoPhysical), vec!["inspect"]),
        (vec![NeedsRecovery, Viable], true, Preserved,
            vec!["inspect", "disable", "inspect", "clear"]),
        (vec![NeedsRecovery, Uncertain], true, Deferred(Uncertain),
            vec!["inspect", "disable", "inspect"]),
        (vec![NeedsRecovery, NeedsRecovery, Viable], true, Restored,
            vec!["inspect", "disable", "inspect", "apply", "inspect", "clear"]),
        (vec![NeedsRecovery, Viable], false, Restored,
            vec!["inspect", "apply", "inspect", "clear"]),
        (vec![NeedsRecovery, NeedsRecovery], false, Deferred(NeedsRecovery),
            vec!["inspect", "apply", "inspect"]),
    ] {
        let mut plan = Plan::new(true);
        let mut snapshots = VecDeque::from(snapshots);
        let actual = RefCell::new(vec![]);
        let mut marker = true;
        assert_eq!(
            restore_local(
                &mut plan,
                || {
                    actual.borrow_mut().push("inspect");
                    Ok::<_, &str>(snapshots.pop_front().unwrap())
                },
                owned.then_some(|| {
                    actual.borrow_mut().push("disable");
                    Ok(())
                }),
                || {
                    actual.borrow_mut().push("apply");
                    Ok(())
                },
                || {
                    actual.borrow_mut().push("clear");
                    marker = false;
                },
            ),
            Ok(expected),
        );
        assert!(snapshots.is_empty());
        assert_eq!(actual.into_inner(), calls);
        assert_eq!(plan.isolated, matches!(expected, Deferred(_)));
        assert_eq!(marker, plan.isolated);
    }
}

#[test]
fn errors_keep_isolation_pending_until_a_retry_proves_viability() {
    for (snapshots, disable, apply, error) in [
        (vec![Err("query")], None, Ok(()), "query"),
        (vec![Ok(NeedsRecovery)], Some(Err("disable")), Ok(()), "disable"),
        (vec![Ok(NeedsRecovery)], None, Err("apply"), "apply"),
        (vec![Ok(NeedsRecovery), Err("verify")], None, Ok(()), "verify"),
    ] {
        let mut plan = Plan::new(true);
        let mut snapshots = VecDeque::from(snapshots);
        assert_eq!(
            restore_local(
                &mut plan,
                || snapshots.pop_front().unwrap(),
                disable.map(|result| move || result),
                || apply,
                || panic!("cleared marker without proof"),
            ),
            Err(error),
        );
        assert!(snapshots.is_empty());
        assert!(plan.isolated);
        let mut cleared = false;
        assert_eq!(
            restore_local(
                &mut plan,
                || Ok::<_, &str>(Viable),
                None::<fn() -> Result<(), &'static str>>,
                || panic!("overwrote layout after retry"),
                || cleared = true,
            ),
            Ok(Preserved),
        );
        assert!(cleared);
        assert!(!plan.isolated);
    }
}

#[test]
fn pending_recovery_fills_an_empty_desktop_until_physical_return() {
    use super::{Facts, Step, Wants, pending_step};
    use super::super::plan::Capture;
    use std::time::{Duration, Instant};

    let now = Instant::now();
    let mut fill = Plan::default();
    let mut f = Facts::default();
    let mut w = Wants { sessions: true, capture: Capture::Empty, ..Wants::default() };
    assert_eq!(pending_step(&mut fill, w, &f, Uncertain, now), Step::Restore);
    assert_eq!(pending_step(&mut fill, w, &f, NoPhysical, now), Step::Enable);
    fill.fill_attempted(now);
    assert_eq!(pending_step(&mut fill, w, &f, NoPhysical, now), Step::Backoff);
    f.enabled = true;
    assert_eq!(pending_step(&mut fill, w, &f, NoPhysical, now), Step::Wait);
    f.virtual_connected = true;
    assert_eq!(pending_step(&mut fill, w, &f, NoPhysical, now), Step::Attach);
    let later = now + Duration::from_secs(20);
    assert_eq!(pending_step(&mut fill, w, &f, NoPhysical, later), Step::Wait);
    f.virtual_active = true;
    w.capture = Capture::VirtualOnly;
    assert_eq!(pending_step(&mut fill, w, &f, NoPhysical, later), Step::Idle);
    for layout in [Uncertain, NeedsRecovery, Viable] {
        assert_eq!(pending_step(&mut fill, w, &f, layout, later), Step::Restore);
    }
    f.physical_connected.push((1, 0));
    assert_eq!(pending_step(&mut fill, w, &f, NoPhysical, later), Step::Restore);
}
