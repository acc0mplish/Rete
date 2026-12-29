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
