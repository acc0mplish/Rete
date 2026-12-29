use std::cell::Cell;

use super::register_input_with;

const PROFILE: [u8; 16] = [1; 16];
const RFC_SHA1_KEY: &[u8; 20] = b"12345678901234567890";
const RFC_SHA1_BASE32: &str = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";

fn assert_rejected(case: &str, input: &[u8]) {
    let writes = Cell::new(0);
    let accepted = register_input_with(
        &PROFILE,
        input,
        Some("allow"),
        || true,
        |_, _| {
            writes.set(writes.get() + 1);
            true
        },
    );
    assert_eq!(writes.get(), 0, "{case}: unexpected storage call");
    assert!(!accepted, "{case}: invalid input accepted");
}

fn assert_registered(input: &[u8]) {
    let writes = Cell::new(0);
    assert!(register_input_with(
        &PROFILE,
        input,
        Some("allow"),
        || true,
        |profile, key| {
            assert!(profile == &PROFILE, "storage received another profile");
            assert!(key == RFC_SHA1_KEY, "storage received another key");
            writes.set(writes.get() + 1);
            true
        },
    ));
    assert_eq!(writes.get(), 1);
}

#[test]
fn registers_manual_base32_and_supported_uri_forms() {
    assert_registered(RFC_SHA1_BASE32.as_bytes());
    for uri in [
        format!("otpauth://totp/alice?secret={RFC_SHA1_BASE32}"),
        format!("otpauth://totp/alice?secret={RFC_SHA1_BASE32}&issuer=Example"),
        format!("otpauth://totp/Example:alice?secret={RFC_SHA1_BASE32}"),
        format!(
            "otpauth://totp/Example:alice?period=30&issuer=Example&digits=6&secret={RFC_SHA1_BASE32}&algorithm=SHA1"
        ),
        format!(
            "otpauth://totp/%ED%9A%8C%EC%82%AC%3A%ED%99%8D%EA%B8%B8%EB%8F%99?issuer=%ED%9A%8C%EC%82%AC&secret={RFC_SHA1_BASE32}"
        ),
    ] {
        assert_registered(uri.as_bytes());
    }
}

#[test]
fn rejects_invalid_uri_structure_and_injection() {
    for (case, location) in [
        ("uppercase scheme", "OTPAUTH://totp/alice"),
        ("uppercase authority", "otpauth://TOTP/alice"),
        ("HOTP", "otpauth://hotp/alice"),
        ("userinfo", "otpauth://injected@totp/alice"),
        ("empty label", "otpauth://totp/"),
        ("extra path", "otpauth://totp/alice/extra"),
        ("raw space", "otpauth://totp/al ice"),
        ("raw control", "otpauth://totp/ali\nce"),
        ("raw backslash", "otpauth://totp/ali\\ce"),
        ("encoded control", "otpauth://totp/ali%00ce"),
        ("encoded backslash", "otpauth://totp/ali%5Cce"),
        ("truncated escape", "otpauth://totp/alice%2"),
        ("invalid escape", "otpauth://totp/alice%GG"),
        ("invalid UTF-8", "otpauth://totp/alice%FF"),
        ("empty issuer prefix", "otpauth://totp/:alice"),
        ("empty account", "otpauth://totp/Example%3A"),
    ] {
        let uri = format!("{location}?secret={RFC_SHA1_BASE32}");
        assert_rejected(case, uri.as_bytes());
    }

    assert_rejected("missing query", b"otpauth://totp/alice");
    assert_rejected("missing secret", b"otpauth://totp/alice?issuer=Example");

    for (case, suffix) in [
        ("fragment", "#ignored"),
        ("unknown field", "&extra=value"),
        ("empty query field", "&"),
        ("missing equals", "&issuer"),
        ("empty issuer", "&issuer="),
        ("invalid algorithm", "&algorithm=SHA256"),
        ("invalid digits", "&digits=8"),
        ("invalid period", "&period=60"),
        ("encoded issuer control", "&issuer=Example%0D%0A"),
        ("invalid issuer escape", "&issuer=Example%GG"),
        ("invalid issuer UTF-8", "&issuer=%FF"),
        ("duplicate issuer", "&issuer=Example&issuer=Example"),
        ("duplicate algorithm", "&algorithm=SHA1&algorithm=SHA1"),
        ("duplicate digits", "&digits=6&digits=6"),
        ("duplicate period", "&period=30&period=30"),
    ] {
        let uri = format!("otpauth://totp/alice?secret={RFC_SHA1_BASE32}{suffix}");
        assert_rejected(case, uri.as_bytes());
    }

    let duplicate =
        format!("otpauth://totp/alice?secret={RFC_SHA1_BASE32}&secret={RFC_SHA1_BASE32}");
    assert_rejected("duplicate secret", duplicate.as_bytes());

    let mismatch = format!("otpauth://totp/Example%3Aalice?issuer=Other&secret={RFC_SHA1_BASE32}");
    assert_rejected("issuer mismatch", mismatch.as_bytes());
}

#[test]
fn rejects_invalid_secret_fields() {
    let padded = format!("{RFC_SHA1_BASE32}=");
    let escaped = format!("%47{}", &RFC_SHA1_BASE32[1..]);
    let invalid_symbol = format!("0{}", &RFC_SHA1_BASE32[1..]);
    for (case, secret) in [
        ("empty secret", ""),
        ("padded secret", padded.as_str()),
        ("percent-encoded secret", escaped.as_str()),
        ("invalid Base32 symbol", invalid_symbol.as_str()),
        ("short secret", &RFC_SHA1_BASE32[..31]),
    ] {
        let uri = format!("otpauth://totp/alice?secret={secret}");
        assert_rejected(case, uri.as_bytes());
    }
}

#[test]
fn enforces_uri_length_limit_in_bytes() {
    let prefix = "otpauth://totp/";
    let query = format!("?secret={RFC_SHA1_BASE32}");
    let label = "a".repeat(2048 - prefix.len() - query.len());
    let mut uri = format!("{prefix}{label}{query}");
    assert_eq!(uri.len(), 2048);
    assert_registered(uri.as_bytes());

    uri.insert(prefix.len(), 'a');
    assert_eq!(uri.len(), 2049);
    assert_rejected("overlong URI", uri.as_bytes());
}

#[test]
fn blocks_storage_for_denied_policy_locked_app_or_zero_profile() {
    let uri = format!("otpauth://totp/alice?secret={RFC_SHA1_BASE32}");
    for (profile, policy, unlocked) in [
        ([0; 16], Some("allow"), true),
        (PROFILE, None, true),
        (PROFILE, Some("deny"), true),
        (PROFILE, Some("ALLOW"), true),
        (PROFILE, Some("allow"), false),
    ] {
        assert!(!register_input_with(
            &profile,
            uri.as_bytes(),
            policy,
            || unlocked,
            |_, _| panic!("blocked registration reached storage"),
        ));
    }
}

#[test]
fn rechecks_lock_before_storage_and_propagates_duplicate_failure() {
    let uri = format!("otpauth://totp/alice?secret={RFC_SHA1_BASE32}");
    let checks = Cell::new(0);
    assert!(!register_input_with(
        &PROFILE,
        uri.as_bytes(),
        Some("allow"),
        || {
            checks.set(checks.get() + 1);
            checks.get() == 1
        },
        |_, _| panic!("registration reached storage after relocking"),
    ));
    assert_eq!(checks.get(), 2);

    let occupied = Cell::new(false);
    let writes = Cell::new(0);
    for (attempt, expected) in [(1, true), (2, false)] {
        let checks = Cell::new(0);
        let accepted = register_input_with(
            &PROFILE,
            uri.as_bytes(),
            Some("allow"),
            || {
                checks.set(checks.get() + 1);
                true
            },
            |_, _| {
                assert_eq!(checks.get(), 2, "storage preceded the second lock check");
                writes.set(writes.get() + 1);
                !occupied.replace(true)
            },
        );
        assert_eq!(writes.get(), attempt);
        assert_eq!(accepted, expected);
    }
}
