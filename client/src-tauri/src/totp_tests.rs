use std::cell::Cell;

use super::{Operation, authorized, display, register_with};

const RFC_SHA1_KEY: &[u8; 20] = b"12345678901234567890";

#[test]
fn registration_rejects_denied_or_invalid_policy_and_locked_app() {
    for (policy, unlocked) in [
        (None, true),
        (Some("deny"), true),
        (Some("unknown"), true),
        (Some("allow"), false),
    ] {
        assert!(!register_with(
            &[1; 16],
            RFC_SHA1_KEY,
            policy,
            || unlocked,
            |_, _| panic!("blocked registration must not add"),
        ));
    }
}

#[test]
fn registration_rejects_zero_profile_and_out_of_range_lengths() {
    let secret = [0xa5; 65];
    for (profile, length) in [([0; 16], 20), ([1; 16], 0), ([1; 16], 19), ([1; 16], 65)] {
        assert!(!register_with(
            &profile,
            &secret[..length],
            Some("allow"),
            || panic!("invalid input must not check lock state"),
            |_, _| panic!("invalid input must not add"),
        ));
    }
}

#[test]
fn registration_adds_once_after_unlock_and_propagates_duplicate_failure() {
    let profile = [1; 16];
    let secret = [0xa5; 64];
    for length in [20, 64] {
        let secret = &secret[..length];
        let occupied = Cell::new(false);
        let lock_checks = Cell::new(0);
        let add_calls = Cell::new(0);
        for (attempt, expected) in [(1, true), (2, false)] {
            assert_eq!(
                register_with(
                    &profile,
                    secret,
                    Some("allow"),
                    || {
                        lock_checks.set(lock_checks.get() + 1);
                        true
                    },
                    |actual_profile, actual_secret| {
                        assert_eq!(lock_checks.get(), attempt);
                        assert!(std::ptr::eq(actual_profile, &profile));
                        assert!(std::ptr::eq(actual_secret, secret));
                        add_calls.set(add_calls.get() + 1);
                        !occupied.replace(true)
                    },
                ),
                expected
            );
            assert_eq!(add_calls.get(), attempt);
        }
    }
}

#[test]
fn display_matches_rfc_6238_sha1_vectors_as_six_ascii_digits() {
    for (seconds, expected) in [
        (59, b"287082"),
        (1_111_111_109, b"081804"),
        (1_111_111_111, b"050471"),
        (1_234_567_890, b"005924"),
        (2_000_000_000, b"279037"),
        (20_000_000_000, b"353130"),
    ] {
        assert_eq!(
            display(RFC_SHA1_KEY, seconds, Some("allow"), || true, || true),
            Some(*expected),
            "timestamp {seconds}"
        );
    }
}

#[test]
fn display_changes_at_the_thirty_second_boundary() {
    for (seconds, expected) in [
        (30, b"287082"),
        (59, b"287082"),
        (60, b"359152"),
        (89, b"359152"),
    ] {
        assert_eq!(
            display(RFC_SHA1_KEY, seconds, Some("deny"), || true, || true),
            Some(*expected),
            "timestamp {seconds}"
        );
    }
}

#[test]
fn authorization_requires_a_recognized_policy_and_an_unlocked_app() {
    for (policy, register, show) in [
        (None, false, false),
        (Some(""), false, false),
        (Some("ALLOW"), false, false),
        (Some("allow"), true, true),
        (Some("deny"), false, true),
    ] {
        assert_eq!(authorized(Operation::Register, policy, true), register);
        assert_eq!(authorized(Operation::Display, policy, true), show);
        assert!(!authorized(Operation::Register, policy, false));
        assert!(!authorized(Operation::Display, policy, false));
    }
}

#[test]
fn display_does_not_audit_when_policy_or_initial_lock_blocks_it() {
    for (policy, unlocked) in [
        (None, true),
        (Some("unknown"), true),
        (Some("allow"), false),
    ] {
        let result = display(
            RFC_SHA1_KEY,
            59,
            policy,
            || unlocked,
            || panic!("blocked display must not audit"),
        );
        assert_eq!(result, None);
    }
}

#[test]
fn display_checks_lock_before_and_after_one_successful_audit() {
    let calls = Cell::new(0);
    let result = display(
        RFC_SHA1_KEY,
        59,
        Some("allow"),
        || {
            let step = calls.get();
            assert!(step == 0 || step == 2);
            calls.set(step + 1);
            true
        },
        || {
            assert_eq!(calls.get(), 1);
            calls.set(2);
            true
        },
    );
    assert_eq!(result, Some(*b"287082"));
    assert_eq!(calls.get(), 3);
}

#[test]
fn display_withholds_code_when_audit_fails() {
    let audit_calls = Cell::new(0);
    let result = display(
        RFC_SHA1_KEY,
        59,
        Some("allow"),
        || true,
        || {
            audit_calls.set(audit_calls.get() + 1);
            false
        },
    );
    assert_eq!(result, None);
    assert_eq!(audit_calls.get(), 1);
}

#[test]
fn display_withholds_code_when_audit_locks_the_app() {
    let unlocked = Cell::new(true);
    let lock_checks = Cell::new(0);
    let result = display(
        RFC_SHA1_KEY,
        59,
        Some("allow"),
        || {
            lock_checks.set(lock_checks.get() + 1);
            unlocked.get()
        },
        || {
            assert_eq!(lock_checks.get(), 1);
            unlocked.set(false);
            true
        },
    );
    assert_eq!(result, None);
    assert_eq!(lock_checks.get(), 2);
}

#[test]
fn display_accepts_only_keys_from_twenty_through_sixty_four_bytes() {
    let synthetic_key = [0xA5; 65];
    for length in [0, 19, 20, 21, 32, 63, 64, 65] {
        let audit_calls = Cell::new(0);
        let result = display(
            &synthetic_key[..length],
            59,
            Some("allow"),
            || true,
            || {
                audit_calls.set(audit_calls.get() + 1);
                true
            },
        );
        if (20..=64).contains(&length) {
            assert!(result.unwrap().iter().all(u8::is_ascii_digit));
            assert_eq!(audit_calls.get(), 1, "key length {length}");
        } else {
            assert_eq!(result, None, "key length {length}");
            assert_eq!(audit_calls.get(), 0, "key length {length}");
        }
    }
}
