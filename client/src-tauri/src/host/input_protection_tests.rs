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
    gamepad_active: bool,
    state: PrivacyState,
) -> (bool, Vec<InputEvent>) {
    let mut sent = Vec::new();
    if release_before_dispatch(ticket, gamepad_active, state, events) {
        sent.push(InputEvent::ReleaseAll);
    }
    let admitted = protection_cleanup::dispatch(events, ticket, |action| match action {
        Action::ReleaseHeld => sent.push(InputEvent::ReleaseAll),
        Action::Gamepad(event) => sent.push(event.clone()),
    });
    (admitted, sent)
}

#[test]
fn missing_ticket_releases_held_input_once_before_dispatch() {
    let events = [pressed(0), InputEvent::GamepadRemoved { pad: 1 }];
    for (gamepad_active, state) in [
        (true, PrivacyState::Off),
        (false, PrivacyState::On),
    ] {
        let (admitted, sent) = caller_dispatch(&events, None, gamepad_active, state);
        assert!(!admitted);
        assert_eq!(
            sent,
            [InputEvent::ReleaseAll, InputEvent::GamepadRemoved { pad: 1 }]
        );
    }
}

#[test]
fn missing_ticket_honors_release_all_once_without_duplicate_cleanup() {
    let events = [
        pressed(0),
        InputEvent::ReleaseAll,
        InputEvent::GamepadRemoved { pad: 1 },
        pressed(2),
    ];
    let (admitted, sent) = caller_dispatch(&events, None, false, PrivacyState::Off);
    assert!(!admitted);
    assert_eq!(
        sent,
        [InputEvent::ReleaseAll, InputEvent::GamepadRemoved { pad: 1 }]
    );
}

#[test]
fn missing_ticket_without_held_input_skips_release() {
    let events = [pressed(0), InputEvent::GamepadRemoved { pad: 1 }];
    let (admitted, sent) = caller_dispatch(&events, None, false, PrivacyState::Off);
    assert!(!admitted);
    assert_eq!(sent, [InputEvent::GamepadRemoved { pad: 1 }]);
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
    let (admitted, sent) =
        caller_dispatch(&events, Some(&ticket), true, PrivacyState::ScreenOnly);
    assert!(!admitted);
    assert_eq!(
        sent,
        [InputEvent::ReleaseAll, InputEvent::GamepadRemoved { pad: 1 }]
    );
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
