use super::*;
use crate::host::virtual_display::update_input_protection;

fn status(state: PrivacyState) -> Privacy {
    Privacy {
        state,
        detail: Some("original detail".into()),
        input_epoch: 0,
    }
}

#[test]
fn requirement_is_opt_in_and_scoped_to_desktop_control() {
    assert!(!required_for_desktop(false, false, false));
    assert!(!required_for_desktop(true, true, false));
    assert!(!required_for_desktop(true, false, true));
    assert!(required_for_desktop(true, false, false));
}

#[test]
fn only_confirmed_on_admits_ordinary_input_and_reports_preserve_known_state() {
    for state in [
        PrivacyState::Off,
        PrivacyState::Starting,
        PrivacyState::ScreenOnly,
        PrivacyState::Failed,
        PrivacyState::Unavailable,
        PrivacyState::NotAllowed,
        PrivacyState::Unknown(99),
        PrivacyState::On,
    ] {
        let snapshot = status(state);
        let (_sender, changes) = watch::channel(snapshot.clone());
        assert_eq!(
            admit_input(&changes, &snapshot).is_some(),
            state == PrivacyState::On
        );
        let normal = input_report(snapshot.clone(), false);
        let required = input_report(snapshot, true);
        assert_eq!(normal.state, reportable(state));
        assert_eq!(required.state, normal.state);
        assert_eq!(normal.detail.as_deref(), Some("original detail"));
        assert_eq!(
            required.detail.as_deref(),
            Some(if state == PrivacyState::On {
                "original detail"
            } else {
                REQUIRED_DETAIL
            })
        );
    }
}

#[test]
fn old_snapshot_and_closed_watch_fail_admission() {
    let snapshot = status(PrivacyState::On);
    let (sender, changes) = watch::channel(snapshot.clone());
    sender.send_modify(|old| {
        update_input_protection(old, status(PrivacyState::Starting));
    });
    sender.send_modify(|old| {
        update_input_protection(old, status(PrivacyState::On));
    });
    assert!(admit_input(&changes, &snapshot).is_none());
    let current = changes.borrow().clone();
    assert!(admit_input(&changes, &current).is_some());
    drop(sender);
    assert!(admit_input(&changes, &current).is_none());
}

#[test]
fn confirmed_desktop_can_request_release_with_missing_status() {
    assert!(may_request(true, false, None, false));
    assert!(!may_request(true, false, None, true));
}

fn pressed(pad: u8) -> InputEvent {
    InputEvent::Gamepad {
        pad,
        buttons: 1,
        left_trigger: 0,
        right_trigger: 0,
        left_x: 0,
        left_y: 0,
        right_x: 0,
        right_y: 0,
    }
}

#[test]
fn denied_batch_only_dispatches_each_requested_unplug() {
    let events = [
        pressed(2),
        InputEvent::GamepadRemoved { pad: 1 },
        InputEvent::ReleaseAll,
        pressed(0),
        InputEvent::GamepadRemoved { pad: 3 },
    ];
    let mut sent = Vec::new();
    assert!(!protection_cleanup::dispatch(&events, None, |action| {
        let Action::Gamepad(event) = action else {
            panic!("no active ticket");
        };
        sent.push(event.clone());
    }));
    assert_eq!(
        sent,
        [
            InputEvent::GamepadRemoved { pad: 1 },
            InputEvent::GamepadRemoved { pad: 3 }
        ]
    );
}

fn caller_dispatch(
    events: &[InputEvent],
    ticket: Option<&ProtectedInput>,
    already_released: bool,
) -> (bool, Vec<InputEvent>, bool) {
    let mut sent = Vec::new();
    let mut released = already_released;
    if release_before_dispatch(ticket, released) {
        sent.push(InputEvent::ReleaseAll);
        released = true;
    }
    let admitted = protection_cleanup::dispatch(events, ticket, |action| match action {
        Action::ReleaseHeld => {
            released = true;
            sent.push(InputEvent::ReleaseAll);
        }
        Action::Gamepad(event) => sent.push(event.clone()),
    });
    (admitted, sent, released)
}

fn releases(sent: &[InputEvent]) -> usize {
    sent.iter()
        .filter(|event| matches!(event, InputEvent::ReleaseAll))
        .count()
}

#[test]
fn missing_ticket_releases_held_input_once_before_dispatch() {
    let events = [pressed(0), InputEvent::GamepadRemoved { pad: 1 }];
    let (admitted, sent, released) = caller_dispatch(&events, None, false);
    assert!(!admitted);
    assert!(released);
    assert_eq!(
        sent,
        [InputEvent::ReleaseAll, InputEvent::GamepadRemoved { pad: 1 }]
    );
}

#[test]
fn missing_ticket_honors_release_all_once_without_duplicate_cleanup() {
    let events = [
        pressed(0),
        InputEvent::ReleaseAll,
        InputEvent::GamepadRemoved { pad: 1 },
        pressed(2),
    ];
    let (admitted, sent, _) = caller_dispatch(&events, None, false);
    assert!(!admitted);
    assert_eq!(
        sent,
        [InputEvent::ReleaseAll, InputEvent::GamepadRemoved { pad: 1 }]
    );
}

#[test]
fn missing_ticket_after_local_stop_releases_held_input_once() {
    let events = [pressed(0), InputEvent::GamepadRemoved { pad: 1 }];
    let (admitted, sent, _) = caller_dispatch(&events, None, false);
    assert!(!admitted);
    assert_eq!(
        sent,
        [InputEvent::ReleaseAll, InputEvent::GamepadRemoved { pad: 1 }]
    );
}

#[test]
fn stale_ticket_releases_once_when_lost_before_dispatch() {
    let snapshot = status(PrivacyState::On);
    let (sender, changes) = watch::channel(snapshot.clone());
    let ticket = admit_input(&changes, &snapshot).unwrap();
    sender.send_modify(|old| {
        update_input_protection(old, status(PrivacyState::ScreenOnly));
    });
    let events = [pressed(0), InputEvent::GamepadRemoved { pad: 1 }];
    let (admitted, sent, released) = caller_dispatch(&events, Some(&ticket), false);
    assert!(!admitted);
    assert!(released);
    assert_eq!(
        sent,
        [InputEvent::ReleaseAll, InputEvent::GamepadRemoved { pad: 1 }]
    );
}

#[test]
fn withdrawn_epoch_and_missing_ticket_release_once_in_one_dispatch() {
    let mut withdrawn = status(PrivacyState::Off);
    withdrawn.input_epoch = 1;
    let (epoch, released) = input_epoch_transition(Some(0), &withdrawn, false, false);
    assert_eq!(epoch, None);
    assert!(released);

    let events = [pressed(0), InputEvent::GamepadRemoved { pad: 1 }];
    let (admitted, sent, already_released) = caller_dispatch(&events, None, released);
    assert!(!admitted);
    assert!(already_released);
    assert_eq!(releases(&sent), 0);
    assert_eq!(sent, [InputEvent::GamepadRemoved { pad: 1 }]);
    assert_eq!(releases(&sent) + usize::from(released), 1);
}

#[test]
fn closed_channel_forgets_epoch_and_releases_at_most_once() {
    let on = status(PrivacyState::On);
    assert_eq!(
        input_epoch_transition(Some(4), &on, true, false),
        (None, true)
    );
    assert_eq!(
        input_epoch_transition(Some(4), &on, true, true),
        (None, false)
    );
    assert_eq!(input_epoch_transition(None, &on, true, false), (None, true));
    assert_eq!(observed_input_epoch(None, &on), (Some(0), false));
}

#[test]
fn late_withdrawal_during_dispatch_is_not_released_again_on_refresh() {
    let snapshot = status(PrivacyState::On);
    let (sender, changes) = watch::channel(snapshot.clone());
    let ticket = admit_input(&changes, &snapshot).unwrap();
    let events = [pressed(0), InputEvent::GamepadRemoved { pad: 1 }];
    let mut sent = Vec::new();
    let mut released = false;
    let admitted = protection_cleanup::dispatch(&events, Some(&ticket), |action| match action {
        Action::Gamepad(event) => {
            sent.push(event.clone());
            sender.send_modify(|old| {
                update_input_protection(old, status(PrivacyState::ScreenOnly));
            });
        }
        Action::ReleaseHeld => {
            released = true;
            sent.push(InputEvent::ReleaseAll);
        }
    });
    assert!(!admitted);
    assert!(released);
    assert_eq!(releases(&sent), 1);

    let current = changes.borrow().clone();
    let (epoch, refresh_release) = input_epoch_transition(Some(0), &current, false, released);
    assert_eq!(epoch, None);
    assert!(!refresh_release);
    assert_eq!(releases(&sent) + usize::from(refresh_release), 1);
}

#[test]
fn stale_ticket_cleanup_runs_for_desktop_only_input_and_blocks_reuse() {
    let snapshot = status(PrivacyState::On);
    let (sender, changes) = watch::channel(snapshot.clone());
    let stale = admit_input(&changes, &snapshot).unwrap();
    sender.send_modify(|old| {
        update_input_protection(old, status(PrivacyState::Off));
    });
    sender.send_modify(|old| {
        update_input_protection(old, status(PrivacyState::On));
    });

    let mut releases = 0;
    let admitted = protection_cleanup::dispatch(
        &[InputEvent::Text { text: "sample".into() }],
        Some(&stale),
        |action| {
            assert!(matches!(action, Action::ReleaseHeld));
            releases += 1;
        },
    );
    assert!(!admitted);
    assert_eq!(releases, 1);

    let fresh = {
        let current = changes.borrow().clone();
        admit_input(&changes, &current).unwrap()
    };
    let mut fresh_releases = 0;
    let admitted = protection_cleanup::dispatch(
        &[InputEvent::Text { text: "sample".into() }],
        Some(&fresh),
        |action| {
            assert!(matches!(action, Action::ReleaseHeld));
            fresh_releases += 1;
        },
    );
    assert!(admitted);
    assert_eq!(fresh_releases, 0);
}

#[test]
fn observing_withdrawn_or_restored_protection_releases_once() {
    let on = status(PrivacyState::On);
    let (epoch, released) = observed_input_epoch(None, &on);
    assert_eq!(epoch, Some(0));
    assert!(!released);

    let off = status(PrivacyState::Off);
    let (epoch, released) = observed_input_epoch(epoch, &off);
    assert_eq!(epoch, None);
    assert!(released);

    let (epoch, released) = observed_input_epoch(epoch, &off);
    assert_eq!(epoch, None);
    assert!(!released);

    let mut restored = status(PrivacyState::On);
    restored.input_epoch = 1;
    let (epoch, released) = observed_input_epoch(Some(0), &restored);
    assert_eq!(epoch, Some(1));
    assert!(released);

    let (epoch, released) = observed_input_epoch(epoch, &restored);
    assert_eq!(epoch, Some(1));
    assert!(!released);

    let (epoch, released) = observed_input_epoch(None, &restored);
    assert_eq!(epoch, Some(1));
    assert!(!released);
}

#[test]
fn repeated_denials_and_refreshes_release_once_until_fresh_admission() {
    let snapshot = status(PrivacyState::On);
    let (sender, changes) = watch::channel(snapshot.clone());
    let mut cleanup = InputCleanup::default();
    let mut epoch = None;

    let ticket = admit_input(&changes, &snapshot).unwrap();
    let (next, released) = cleanup.observe(epoch, &snapshot, false, false);
    epoch = next;
    assert!(!released);
    assert!(!cleanup.missing_ticket(Some(&ticket), released));
    cleanup.admitted();
    assert_eq!(epoch, Some(0));

    sender.send_modify(|old| {
        update_input_protection(old, status(PrivacyState::Off));
    });
    let withdrawn = changes.borrow().clone();
    let (next, released) = cleanup.observe(epoch, &withdrawn, false, false);
    epoch = next;
    assert!(released);
    assert!(!cleanup.missing_ticket(None, released));
    assert_eq!(epoch, None);

    for _ in 0..3 {
        let denied = changes.borrow().clone();
        let (next, released) = cleanup.observe(epoch, &denied, false, false);
        epoch = next;
        assert!(!released);
        assert!(!cleanup.missing_ticket(None, released));
    }
    for _ in 0..3 {
        let (next, released) = cleanup.observe(epoch, &snapshot, true, false);
        epoch = next;
        assert!(!released);
        assert!(!cleanup.missing_ticket(None, released));
    }

    sender.send_modify(|old| {
        update_input_protection(old, status(PrivacyState::On));
    });
    let current = changes.borrow().clone();
    assert_eq!(current.state, PrivacyState::On);
    let fresh = admit_input(&changes, &current).unwrap();
    let (next, released) = cleanup.observe(epoch, &current, false, false);
    epoch = next;
    assert!(!released);
    assert!(!cleanup.missing_ticket(Some(&fresh), released));
    cleanup.admitted();

    sender.send_modify(|old| {
        update_input_protection(old, status(PrivacyState::Off));
    });
    let withdrawn_again = changes.borrow().clone();
    let (next, released) = cleanup.observe(epoch, &withdrawn_again, false, false);
    assert!(released);
    assert_eq!(next, None);
    assert!(!cleanup.missing_ticket(None, released));
}

#[test]
fn closed_channel_release_is_tracked_and_unprotected_control_resets_it() {
    let on = status(PrivacyState::On);
    let mut cleanup = InputCleanup::default();
    let (epoch, released) = cleanup.observe(Some(0), &on, true, false);
    assert_eq!((epoch, released), (None, true));
    for _ in 0..2 {
        let (epoch, released) = cleanup.observe(Some(0), &on, true, false);
        assert_eq!((epoch, released), (None, false));
    }
    assert!(!cleanup.missing_ticket(None, false));

    cleanup.unprotected();
    assert!(cleanup.missing_ticket(None, false));
    assert!(!cleanup.missing_ticket(None, false));
}

#[test]
fn epoch_change_releases_once_with_cleanup_and_stale_ticket_stays_clean() {
    let snapshot = status(PrivacyState::On);
    let (sender, changes) = watch::channel(snapshot.clone());
    let mut cleanup = InputCleanup::default();
    let (epoch, released) = cleanup.observe(None, &snapshot, false, false);
    assert_eq!((epoch, released), (Some(0), false));
    let ticket = admit_input(&changes, &snapshot).unwrap();
    assert!(protection_cleanup::dispatch(&[pressed(0)], Some(&ticket), |_| {}));
    cleanup.admitted();

    sender.send_modify(|old| {
        update_input_protection(old, status(PrivacyState::ScreenOnly));
    });
    sender.send_modify(|old| {
        update_input_protection(old, status(PrivacyState::On));
    });
    let changed = changes.borrow().clone();
    let (next, released) = cleanup.observe(epoch, &changed, false, false);
    assert!(next.is_some());
    assert_eq!(next, Some(changed.input_epoch));
    assert!(released);
    assert!(!cleanup.missing_ticket(None, released));
    let (_, released) = cleanup.observe(next, &changed, false, false);
    assert!(!released);

    let fresh = admit_input(&changes, &changed).unwrap();
    sender.send_modify(|old| {
        update_input_protection(old, status(PrivacyState::ScreenOnly));
    });
    let mut held_releases = 0;
    let admitted = protection_cleanup::dispatch(&[pressed(1)], Some(&fresh), |action| {
        if matches!(action, Action::ReleaseHeld) {
            cleanup.released_here();
            held_releases += 1;
        }
    });
    assert!(!admitted);
    assert_eq!(held_releases, 1);
    assert!(!cleanup.missing_ticket(None, false));
}

#[test]
fn loss_during_gamepad_write_requires_release_and_keeps_later_unplugs() {
    for trailing in [false, true] {
        let snapshot = status(PrivacyState::On);
        let (sender, changes) = watch::channel(snapshot.clone());
        let ticket = admit_input(&changes, &snapshot).unwrap();
        let mut events = vec![pressed(0)];
        if trailing {
            events.extend([
                pressed(1),
                InputEvent::GamepadRemoved { pad: 0 },
                pressed(2),
                InputEvent::GamepadRemoved { pad: 3 },
            ]);
        }
        let mut sent = Vec::new();
        let admitted = protection_cleanup::dispatch(&events, Some(&ticket), |action| {
            let Action::Gamepad(event) = action else {
                sent.push(InputEvent::ReleaseAll);
                return;
            };
            sent.push(event.clone());
            if sent.len() == 1 {
                for state in [PrivacyState::ScreenOnly, PrivacyState::On] {
                    sender.send_modify(|old| {
                        update_input_protection(old, status(state));
                    });
                }
            }
        });
        assert!(!admitted);
        let mut expected = vec![pressed(0), InputEvent::ReleaseAll];
        if trailing {
            expected.extend([
                InputEvent::GamepadRemoved { pad: 0 },
                InputEvent::GamepadRemoved { pad: 3 },
            ]);
        }
        assert_eq!(sent, expected);
    }
}
