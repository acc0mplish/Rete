use super::runtime;
use std::ffi::{c_int, c_void};
use std::panic::{AssertUnwindSafe, catch_unwind};
use zeroize::Zeroizing;

const MAX_ALIAS: usize = 48;
const MAX_INPUT: usize = 2048;
const CODE_LEN: usize = 6;

unsafe extern "C" {
    pub(super) fn rete_otp_panel_open(
        parent: *mut c_void,
        token: u64,
        registering: c_int,
        korean: c_int,
    ) -> c_int;
}

fn contained<T>(operation: impl FnOnce() -> T) -> Option<T> {
    match catch_unwind(AssertUnwindSafe(operation)) {
        Ok(value) => Some(value),
        Err(payload) => {
            // A panic payload can itself panic on drop.
            std::mem::forget(payload);
            None
        }
    }
}

fn valid_range(ptr: *const u8, len: usize) -> bool {
    !ptr.is_null() && ptr.addr().checked_add(len).is_some()
}

#[unsafe(no_mangle)]
extern "C" fn rete_otp_panel_current(token: u64) -> c_int {
    contained(|| runtime::current(token))
        .unwrap_or(false)
        .into()
}

#[unsafe(no_mangle)]
extern "C" fn rete_otp_panel_remaining_ns(token: u64) -> u64 {
    contained(|| runtime::deadline::remaining_ns(token))
        .flatten()
        .unwrap_or(0)
}

#[unsafe(no_mangle)]
extern "C" fn rete_otp_panel_close(token: u64, lock: c_int) {
    let _ = contained(|| runtime::close(token, lock != 0));
}

#[unsafe(no_mangle)]
unsafe extern "C" fn rete_otp_panel_submit(
    token: u64,
    alias: *const u8,
    alias_len: usize,
    input: *const u8,
    input_len: usize,
) -> c_int {
    if !(1..=MAX_ALIAS).contains(&alias_len)
        || input_len > MAX_INPUT
        || !valid_range(alias, alias_len)
        || (input_len != 0 && !valid_range(input, input_len))
    {
        return 0;
    }
    contained(|| {
        // SAFETY: The native caller owns these readable buffers through the
        // synchronous callback. Lengths are bounded above.
        let alias = unsafe { std::slice::from_raw_parts(alias, alias_len) };
        let input = if input_len == 0 {
            &[]
        } else {
            unsafe { std::slice::from_raw_parts(input, input_len) }
        };
        runtime::submit(token, alias, input)
    })
    .unwrap_or(false)
    .into()
}

#[unsafe(no_mangle)]
unsafe extern "C" fn rete_otp_panel_take(token: u64, out: *mut u8, capacity: usize) -> c_int {
    if capacity < CODE_LEN || !valid_range(out, CODE_LEN) {
        return 0;
    }
    // SAFETY: The caller supplies writable storage for at least CODE_LEN bytes.
    unsafe { out.write_bytes(0, CODE_LEN) };
    let mut code = Zeroizing::new([0; CODE_LEN]);
    if !contained(|| runtime::take(token, &mut code)).unwrap_or(false) {
        return 0;
    }
    // SAFETY: The native output buffer and the local code storage are disjoint.
    unsafe { std::ptr::copy_nonoverlapping(code.as_ptr(), out, CODE_LEN) };
    1
}
