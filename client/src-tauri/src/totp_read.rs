use zeroize::Zeroizing;

use super::{Operation, authorized};

fn read_with(
    profile: &[u8; 16],
    policy: Option<&str>,
    mut unlocked: impl FnMut() -> bool,
    load: impl FnOnce(&[u8; 16], &mut [u8; 64]) -> i32,
    display: impl FnOnce(&[u8], &mut dyn FnMut() -> bool) -> Option<Zeroizing<[u8; 6]>>,
    mut clock: impl FnMut() -> Option<u64>,
    consume: impl FnOnce(&[u8; 6]) -> bool,
) -> bool {
    if *profile == [0; 16] || !authorized(Operation::Display, policy, unlocked()) {
        return false;
    }

    let mut secret = Zeroizing::new([0; 64]);
    let length = load(profile, &mut secret);
    if !(20..=64).contains(&length) || !unlocked() {
        return false;
    }

    let Some(start) = clock() else {
        return false;
    };
    let Some(code) = display(&secret[..length as usize], &mut unlocked) else {
        return false;
    };
    drop(secret);

    let Some(end) = clock() else {
        return false;
    };
    end >= start
        && end / 30 == start / 30
        && authorized(Operation::Display, policy, unlocked())
        && consume(&code)
}

#[cfg(all(target_os = "macos", rete_managed_otp_policy))]
pub(super) fn read_managed(
    profile: &[u8; 16],
    sessions: &super::session::Sessions,
    grant: &super::session::Grant,
    consume: impl FnOnce(&[u8; 6]) -> bool,
) -> bool {
    use std::cell::Cell;
    use std::time::{Instant, SystemTime, UNIX_EPOCH};

    unsafe extern "C" {
        fn rete_otp_read(profile: *const u8, out: *mut u8, capacity: usize) -> std::ffi::c_int;
    }

    let previous = Cell::new(0);
    let clock = || {
        let now = SystemTime::now().duration_since(UNIX_EPOCH).ok()?.as_secs();
        if now < previous.get() {
            return None;
        }
        previous.set(now);
        Some(now)
    };

    read_with(
        profile,
        Some(env!("RETE_NATIVE_OTP_POLICY")),
        || sessions.current(grant, Instant::now()),
        |profile, out| {
            // SAFETY: The native read borrows a 16-byte profile and a writable
            // 64-byte buffer for the duration of this call.
            unsafe { rete_otp_read(profile.as_ptr(), out.as_mut_ptr(), out.len()) }
        },
        |secret, unlocked| super::display_managed(secret, unlocked, &clock),
        &clock,
        consume,
    )
}

#[cfg(test)]
#[path = "totp_read_tests.rs"]
mod tests;

#[cfg(all(test, target_os = "macos"))]
#[path = "totp_read_audit_tests.rs"]
mod audit_tests;
