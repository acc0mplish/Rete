use std::cell::Cell;

use super::{Operation, authorized, display, register_base32_with, register_with};

const RFC_SHA1_KEY: &[u8; 20] = b"12345678901234567890";
const RFC_SHA1_BASE32: &[u8; 32] = b"GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";

#[test]
fn base32_registration_decodes_upper_lower_and_mixed_case() {
    let lowercase = RFC_SHA1_BASE32.to_ascii_lowercase();
    let mut mixed_case = *RFC_SHA1_BASE32;
    mixed_case[..16].make_ascii_lowercase();
    for encoded in [&RFC_SHA1_BASE32[..], &lowercase, &mixed_case] {
        let add_calls = Cell::new(0);
        assert!(register_base32_with(
            &[1; 16],
            encoded,
            Some("allow"),
            || true,
            |profile, decoded| {
                assert!(profile == &[1; 16]);
                assert!(decoded == RFC_SHA1_KEY);
                add_calls.set(add_calls.get() + 1);
                true
            },
        ));
        assert_eq!(add_calls.get(), 1);
    }
}

#[test]
fn base32_registration_rejects_invalid_symbols_without_adding() {
    for (case, byte) in [
        ("padding", b'='),
        ("space", b' '),
        ("tab", b'\t'),
        ("newline", b'\n'),
        ("non-ASCII", 0xff),
        ("zero", b'0'),
        ("one", b'1'),
        ("eight", b'8'),
        ("nine", b'9'),
    ] {
        let mut encoded = *RFC_SHA1_BASE32;
        encoded[31] = byte;
        assert!(
            !register_base32_with(
                &[1; 16],
                &encoded,
                Some("allow"),
                || true,
                |_, _| panic!("invalid symbol must not add: {case}"),
            ),
            "accepted invalid symbol: {case}"
        );
    }
}

#[test]
fn base32_registration_checks_length_and_unused_bits() {
    // Three RFC 6238 SHA-1 keys followed by the RFC 4648 "foob" vector.
    let mut encoded = [0; 103];
    for chunk in encoded[..96].chunks_exact_mut(32) {
        chunk.copy_from_slice(RFC_SHA1_BASE32);
    }
    encoded[96..].copy_from_slice(b"MZXW6YQ");
    let add_calls = Cell::new(0);
    assert!(register_base32_with(
        &[1; 16],
        &encoded,
        Some("allow"),
        || true,
        |_, decoded| {
            assert_eq!(decoded.len(), 64);
            assert!(
                decoded[..60]
                    .chunks_exact(20)
                    .all(|key| key == RFC_SHA1_KEY)
            );
            assert!(&decoded[60..] == b"foob");
            add_calls.set(add_calls.get() + 1);
            true
        },
    ));
    assert_eq!(add_calls.get(), 1);

    encoded[102] = b'R';
    for (case, invalid) in [
        ("empty", &[][..]),
        ("below minimum", &[b'A'; 31][..]),
        ("impossible unpadded length", &[b'A'; 33][..]),
        ("above maximum", &[b'A'; 104][..]),
        ("nonzero unused bits", &encoded[..]),
    ] {
        assert!(
            !register_base32_with(
                &[1; 16],
                invalid,
                Some("allow"),
                || true,
                |_, _| panic!("invalid length or unused bits must not add: {case}"),
            ),
            "accepted invalid input: {case}"
        );
    }
}

#[test]
fn base32_registration_requires_profile_policy_and_unlocked_app() {
    for (profile, policy, unlocked) in [
        ([0; 16], Some("allow"), true),
        ([1; 16], None, true),
        ([1; 16], Some("deny"), true),
        ([1; 16], Some("unknown"), true),
        ([1; 16], Some("allow"), false),
    ] {
        assert!(!register_base32_with(
            &profile,
            RFC_SHA1_BASE32,
            policy,
            || unlocked,
            |_, _| panic!("blocked registration must not add"),
        ));
    }
}

#[test]
fn base32_registration_rechecks_lock_before_adding() {
    let lock_checks = Cell::new(0);
    assert!(!register_base32_with(
        &[1; 16],
        RFC_SHA1_BASE32,
        Some("allow"),
        || {
            let previous = lock_checks.get();
            lock_checks.set(previous + 1);
            previous == 0
        },
        |_, _| panic!("registration must not add after the app relocks"),
    ));
    assert_eq!(lock_checks.get(), 2);
}

#[test]
fn base32_registration_propagates_duplicate_add_rejection() {
    let occupied = Cell::new(false);
    let add_calls = Cell::new(0);
    for (attempt, expected) in [(1, true), (2, false)] {
        assert_eq!(
            register_base32_with(
                &[1; 16],
                RFC_SHA1_BASE32,
                Some("allow"),
                || true,
                |_, _| {
                    add_calls.set(add_calls.get() + 1);
                    !occupied.replace(true)
                },
            ),
            expected
        );
        assert_eq!(add_calls.get(), attempt);
    }
}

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
