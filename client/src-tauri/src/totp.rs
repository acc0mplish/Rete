use ring::hmac;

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

#[cfg(all(target_os = "macos", rete_managed_otp_policy))]
pub(super) fn register(profile: &[u8; 16], secret: &[u8], unlocked: impl FnMut() -> bool) -> bool {
    unsafe extern "C" {
        fn rete_otp_add(profile: *const u8, secret: *const u8, len: usize) -> std::ffi::c_int;
    }

    register_with(
        profile,
        secret,
        Some(env!("RETE_NATIVE_OTP_POLICY")),
        unlocked,
        |profile, secret| {
            // SAFETY: Both pointers refer to live borrowed buffers of the required
            // lengths. The native add reads them synchronously and retains neither.
            unsafe { rete_otp_add(profile.as_ptr(), secret.as_ptr(), secret.len()) == 1 }
        },
    )
}

pub(super) fn display(
    secret: &[u8],
    unix_seconds: u64,
    registration: Option<&str>,
    mut unlocked: impl FnMut() -> bool,
    audit: impl FnOnce() -> bool,
) -> Option<[u8; 6]> {
    if !(20..=64).contains(&secret.len())
        || !authorized(Operation::Display, registration, unlocked())
        || !audit()
        || !unlocked()
    {
        return None;
    }

    let counter = (unix_seconds / 30).to_be_bytes();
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
    let mut code = [b'0'; 6];
    for digit in code.iter_mut().rev() {
        *digit += (value % 10) as u8;
        value /= 10;
    }
    Some(code)
}

#[cfg(test)]
#[path = "totp_tests.rs"]
mod tests;
