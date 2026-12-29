use std::cell::{Cell, RefCell};

use zeroize::Zeroizing;

use self::Call::{Audit, Clock, Consume, Display, Load};
use super::read_with;

const PROFILE: [u8; 16] = [1; 16];
const PAYLOAD: [u8; 64] = [0xa5; 64];
const CODE: [u8; 6] = *b"000000";

struct Fixture {
    profile: [u8; 16],
    policy: Option<&'static str>,
    initially_unlocked: bool,
    length: i32,
    audit_allowed: bool,
    relock_during_audit: bool,
    relock_on_final_clock: bool,
    times: [Option<u64>; 2],
    consume_result: bool,
}

impl Default for Fixture {
    fn default() -> Self {
        Self {
            profile: PROFILE,
            policy: Some("allow"),
            initially_unlocked: true,
            length: 20,
            audit_allowed: true,
            relock_during_audit: false,
            relock_on_final_clock: false,
            times: [Some(30), Some(31)],
            consume_result: true,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Call {
    Load,
    Display,
    Audit,
    Clock,
    Consume,
}

fn check(fixture: Fixture, expected_result: bool, expected_calls: &[Call]) {
    let unlocked = Cell::new(fixture.initially_unlocked);
    let calls = RefCell::new(Vec::new());
    let mut times = fixture.times.into_iter();

    let result = read_with(
        &fixture.profile,
        fixture.policy,
        || unlocked.get(),
        |profile, buffer| {
            calls.borrow_mut().push(Load);
            assert!(profile == &PROFILE);
            buffer.copy_from_slice(&PAYLOAD);
            fixture.length
        },
        |payload, is_unlocked| {
            calls.borrow_mut().push(Display);
            assert!(payload == &PAYLOAD[..fixture.length as usize]);
            if !is_unlocked() {
                return None;
            }
            calls.borrow_mut().push(Audit);
            if fixture.relock_during_audit {
                unlocked.set(false);
            }
            if !fixture.audit_allowed || !is_unlocked() {
                return None;
            }
            Some(Zeroizing::new(CODE))
        },
        || {
            let instant = times.next().expect("unexpected clock call");
            calls.borrow_mut().push(Clock);
            if times.as_slice().is_empty() && fixture.relock_on_final_clock {
                unlocked.set(false);
            }
            instant
        },
        |code| {
            calls.borrow_mut().push(Consume);
            assert!(code == &CODE);
            fixture.consume_result
        },
    );

    assert_eq!(result, expected_result);
    assert_eq!(calls.into_inner().as_slice(), expected_calls);
}

#[test]
fn reads_at_both_length_limits_even_when_registration_is_denied() {
    for policy in [Some("allow"), Some("deny")] {
        for length in [20, 64] {
            check(
                Fixture {
                    policy,
                    length,
                    ..Fixture::default()
                },
                true,
                &[Load, Clock, Display, Audit, Clock, Consume],
            );
        }
    }
}

#[test]
fn rejects_invalid_inputs_before_loading() {
    for (policy, initially_unlocked, profile) in [
        (None, true, PROFILE),
        (Some("unknown"), true, PROFILE),
        (Some("allow"), false, PROFILE),
        (Some("allow"), true, [0; 16]),
    ] {
        let fixture = Fixture {
            policy,
            initially_unlocked,
            profile,
            ..Fixture::default()
        };
        check(fixture, false, &[]);
    }
}

#[test]
fn rejects_failed_load_and_invalid_lengths_before_display() {
    for length in [-1, 0, 19, 65] {
        check(
            Fixture {
                length,
                ..Fixture::default()
            },
            false,
            &[Load],
        );
    }
}

#[test]
fn refuses_consumption_when_audit_denies_or_relocks() {
    for (audit_allowed, relock_during_audit) in [(false, false), (true, true)] {
        let fixture = Fixture {
            audit_allowed,
            relock_during_audit,
            ..Fixture::default()
        };
        check(fixture, false, &[Load, Clock, Display, Audit]);
    }
}

#[test]
fn refuses_display_when_initial_clock_is_unavailable() {
    check(
        Fixture {
            times: [None, Some(31)],
            ..Fixture::default()
        },
        false,
        &[Load, Clock],
    );
}

#[test]
fn refuses_consumption_after_display_when_time_or_unlock_is_invalid() {
    for (times, relock_on_final_clock) in [
        ([Some(31), Some(30)], false),
        ([Some(59), Some(60)], false),
        ([Some(30), None], false),
        ([Some(30), Some(31)], true),
    ] {
        let fixture = Fixture {
            times,
            relock_on_final_clock,
            ..Fixture::default()
        };
        check(fixture, false, &[Load, Clock, Display, Audit, Clock]);
    }
}

#[test]
fn returns_consumer_failure() {
    let fixture = Fixture {
        consume_result: false,
        ..Fixture::default()
    };
    check(
        fixture,
        false,
        &[Load, Clock, Display, Audit, Clock, Consume],
    );
}
