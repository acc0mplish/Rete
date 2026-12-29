use data_encoding::BASE32_NOPAD_NOCASE;
use ring::hmac;
use zeroize::Zeroizing;

#[cfg(target_os = "macos")]
#[path = "totp_audit.rs"]
mod audit;
#[cfg(all(not(feature = "profile-agent"), any(test, rete_managed_otp_policy)))]
#[path = "otp_owner.rs"]
pub(crate) mod owner;
#[cfg(all(
    target_os = "macos",
    not(feature = "profile-agent"),
    any(test, rete_managed_otp_policy)
))]
#[path = "otp_panel.rs"]
pub(crate) mod panel;
#[cfg(any(test, all(target_os = "macos", rete_managed_otp_policy)))]
#[path = "totp_read.rs"]
mod read;
#[cfg(any(test, all(target_os = "macos", rete_managed_otp_policy)))]
#[path = "otp_session.rs"]
mod session;
#[path = "totp_uri.rs"]
mod uri;

pub(super) enum Operation {
    Register,
    Display,
}

pub(super) fn authorized(op: Operation, registration: Option<&str>, unlocked: bool) -> bool {
    unlocked
        && match op {
            Operation::Register => registration == Some("allow"),
            Operation::Display => matches!(registration, Some("allow" | "deny")),
        }
}

fn register_with(
    profile: &[u8; 16],
    secret: &[u8],
    policy: Option<&str>,
    mut unlocked: impl FnMut() -> bool,
    add: impl FnOnce(&[u8; 16], &[u8]) -> bool,
) -> bool {
    *profile != [0; 16]
        && (20..=64).contains(&secret.len())
        && authorized(Operation::Register, policy, unlocked())
        && add(profile, secret)
}

fn register_base32_with(
    profile: &[u8; 16],
    encoded: &[u8],
    policy: Option<&str>,
    mut unlocked: impl FnMut() -> bool,
    add: impl FnOnce(&[u8; 16], &[u8]) -> bool,
) -> bool {
    if *profile == [0; 16]
        || !(32..=103).contains(&encoded.len())
        || policy != Some("allow")
        || !unlocked()
    {
        return false;
    }

    let Ok(decoded_len) = BASE32_NOPAD_NOCASE.decode_len(encoded.len()) else {
        return false;
    };
    if !(20..=64).contains(&decoded_len) {
        return false;
    }

    let mut buffer = Zeroizing::new([0u8; 64]);
    let secret = &mut buffer[..decoded_len];
    if !matches!(
        BASE32_NOPAD_NOCASE.decode_mut(encoded, secret),
        Ok(written) if written == decoded_len
    ) {
        return false;
    }

    register_with(profile, secret, policy, unlocked, add)
}

fn register_input_with(
    profile: &[u8; 16],
    input: &[u8],
    policy: Option<&str>,
    unlocked: impl FnMut() -> bool,
    add: impl FnOnce(&[u8; 16], &[u8]) -> bool,
) -> bool {
    if input.len() > 2048 {
        return false;
    }

    let encoded = if let Some(uri) = input.strip_prefix(b"otpauth://totp/") {
        let Some(secret) = uri::secret(uri) else {
            return false;
        };
        secret
    } else {
        input
    };
    register_base32_with(profile, encoded, policy, unlocked, add)
}

#[cfg(all(target_os = "macos", rete_managed_otp_policy))]
pub(super) fn register(profile: &[u8; 16], input: &[u8], unlocked: impl FnMut() -> bool) -> bool {
    unsafe extern "C" {
        fn rete_otp_add(profile: *const u8, secret: *const u8, len: usize) -> std::ffi::c_int;
    }

    register_input_with(
        profile,
        input,
        Some(env!("RETE_NATIVE_OTP_POLICY")),
        unlocked,
        |profile, secret| {
            // SAFETY: Both pointers refer to live borrowed buffers of the required
            // lengths. The native add reads them synchronously and retains neither.
            unsafe { rete_otp_add(profile.as_ptr(), secret.as_ptr(), secret.len()) == 1 }
        },
    )
}

#[cfg(test)]
fn display(
    secret: &[u8],
    unix_seconds: u64,
    registration: Option<&str>,
    unlocked: impl FnMut() -> bool,
    audit: impl FnOnce() -> bool,
) -> Option<[u8; 6]> {
    display_with(secret, registration, unlocked, audit, || Some(unix_seconds)).map(|code| *code)
}

fn display_with(
    secret: &[u8],
    registration: Option<&str>,
    mut unlocked: impl FnMut() -> bool,
    audit: impl FnOnce() -> bool,
    clock: impl FnOnce() -> Option<u64>,
) -> Option<Zeroizing<[u8; 6]>> {
    if !(20..=64).contains(&secret.len())
        || !authorized(Operation::Display, registration, unlocked())
        || !audit()
        || !unlocked()
    {
        return None;
    }

    let counter = (clock()? / 30).to_be_bytes();
    let key = hmac::Key::new(hmac::HMAC_SHA1_FOR_LEGACY_USE_ONLY, secret);
    let tag = hmac::sign(&key, &counter);
    let bytes = tag.as_ref();
    let offset = usize::from(bytes[19] & 0x0f);
    let truncated = u32::from_be_bytes([
        bytes[offset] & 0x7f,
        bytes[offset + 1],
        bytes[offset + 2],
        bytes[offset + 3],
    ]);

    let mut value = truncated % 1_000_000;
    let mut code = Zeroizing::new([b'0'; 6]);
    for digit in code.iter_mut().rev() {
        *digit += (value % 10) as u8;
        value /= 10;
    }
    Some(code)
}

#[cfg(target_os = "macos")]
fn audited_display(
    dir: &std::path::Path,
    secret: &[u8],
    policy: Option<&str>,
    unlocked: impl FnMut() -> bool,
    mut clock: impl FnMut() -> Option<u64>,
) -> Option<Zeroizing<[u8; 6]>> {
    let start = clock()?;
    display_with(
        secret,
        policy,
        unlocked,
        || audit::append(dir, start),
        || {
            let end = clock()?;
            (end >= start && end / 30 == start / 30).then_some(end)
        },
    )
}

#[cfg(all(target_os = "macos", rete_managed_otp_policy))]
fn display_managed(
    secret: &[u8],
    unlocked: impl FnMut() -> bool,
    clock: impl FnMut() -> Option<u64>,
) -> Option<Zeroizing<[u8; 6]>> {
    let config = crate::config::path()?;
    audited_display(
        &config.parent()?.join("otp-audit"),
        secret,
        Some(env!("RETE_NATIVE_OTP_POLICY")),
        unlocked,
        clock,
    )
}

#[cfg(all(test, target_os = "macos"))]
#[path = "totp_audit_tests.rs"]
mod audit_tests;

#[cfg(test)]
#[path = "totp_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "totp_uri_tests.rs"]
mod uri_tests;
