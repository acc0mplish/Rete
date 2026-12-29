use super::*;
use std::time::{Duration, Instant};

const BUNDLE: &str = "example.synthetic.otp";

#[test]
fn profile_accepts_alias_lengths_one_through_forty_eight() {
    let alias = [b'A'; 49];
    assert!(profile(BUNDLE, b"").is_none());
    for len in 1..=48 {
        assert!(profile(BUNDLE, &alias[..len]).is_some(), "length {len}");
    }
    assert!(profile(BUNDLE, &alias).is_none());
}

#[test]
fn profile_accepts_only_ascii_alphanumerics_and_dot_underscore_hyphen() {
    for byte in u8::MIN..=u8::MAX {
        let allowed = byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-');
        assert_eq!(
            profile(BUNDLE, &[b'A', byte]).is_some(),
            allowed,
            "alias byte {byte:#04x}"
        );
    }
    assert!(profile(BUNDLE, b"Ab9._-").is_some());
    assert!(profile(BUNDLE, "Aé".as_bytes()).is_none());
}

#[test]
fn profile_rejects_blank_bundle() {
    assert!(profile("", b"Sample").is_none());
    assert!(profile(" \t", b"Sample").is_none());
}

#[test]
fn profile_is_a_stable_nonzero_sixteen_byte_key_scoped_to_bundle_and_alias() {
    let key: [u8; 16] = profile(BUNDLE, b"Sample").expect("valid synthetic profile");
    assert!(key.iter().any(|&byte| byte != 0));
    assert!(profile(BUNDLE, b"Sample") == Some(key));
    for (bundle, alias) in [
        ("example.synthetic.other", &b"Sample"[..]),
        (BUNDLE, &b"Other"[..]),
        (BUNDLE, &b"sample"[..]),
    ] {
        let other = profile(bundle, alias).expect("valid distinct synthetic profile");
        assert!(other != key);
    }
}

#[test]
fn validity_expires_at_ten_monotonic_seconds_in_the_same_wall_epoch() {
    let start = Instant::now();
    let validity = Validity::new(61, start);
    assert!(validity.current(61, start));
    assert!(validity.current(70, start + Duration::from_millis(9_999)));
    assert!(!validity.current(71, start + Duration::from_secs(10)));
    assert!(!validity.current(71, start + Duration::from_millis(10_001)));
}

#[test]
fn validity_expires_at_absolute_wall_epoch_boundary_before_monotonic_deadline() {
    let start = Instant::now();
    let validity = Validity::new(88, start);
    let early = start + Duration::from_secs(1);
    assert!(validity.current(89, early));
    assert!(!validity.current(90, early));
    assert!(!validity.current(118, early));
}

#[test]
fn validity_rejects_wall_clock_rollback_even_within_the_same_epoch() {
    let start = Instant::now();
    let validity = Validity::new(61, start);
    let later = start + Duration::from_secs(1);
    assert!(validity.current(61, later));
    assert!(!validity.current(60, later));
    assert!(!validity.current(59, later));
}
