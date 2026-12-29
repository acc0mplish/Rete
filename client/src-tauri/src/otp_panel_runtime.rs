use super::engine::{Validity, profile};
use crate::totp::{
    self,
    owner::{Access, RUNTIME},
};
use std::sync::Mutex;
use std::time::{Instant, SystemTime, UNIX_EPOCH};
use tauri::{Emitter, WebviewWindow};
use zeroize::{Zeroize, Zeroizing};

fn now() -> Option<(u64, Instant)> {
    Some((
        SystemTime::now().duration_since(UNIX_EPOCH).ok()?.as_secs(),
        Instant::now(),
    ))
}

enum Phase {
    Input,
    Working,
    Ready(Zeroizing<[u8; 6]>),
    Done,
    Expired,
}

struct Panel<W> {
    token: u64,
    register: bool,
    bundle: String,
    window: W,
    access: Access,
    phase: Phase,
    validity: Option<(Validity, u64)>,
}

impl<W> Panel<W> {
    fn within_window(&mut self, clock: &dyn Fn() -> Option<(u64, Instant)>) -> bool {
        let Some((validity, previous)) = &mut self.validity else {
            return true;
        };
        clock().is_some_and(|(wall, tick)| {
            let valid = wall >= *previous && validity.current(wall, tick);
            *previous = wall;
            valid
        })
    }

    fn checked<T>(
        &mut self,
        clock: &dyn Fn() -> Option<(u64, Instant)>,
        action: impl FnOnce(&mut Self) -> T,
    ) -> Option<T> {
        if matches!(self.phase, Phase::Expired) {
            return None;
        }
        let access = self.access.clone();
        let result = access
            .sessions
            .with_current(&access.grant, || {
                self.within_window(clock).then(|| action(self))
            })
            .flatten();
        if result.is_none() {
            self.access.grant.cancel();
            self.phase = Phase::Expired;
        }
        result
    }
}

impl<W> Drop for Panel<W> {
    fn drop(&mut self) {
        self.access.grant.cancel();
    }
}

#[path = "otp_panel_audit.rs"]
mod audit;

#[path = "otp_panel_deadline.rs"]
pub(super) mod deadline;

#[path = "otp_panel_busy.rs"]
mod busy;
use busy::{State, submit_with};

static STATE: Mutex<State<WebviewWindow>> = Mutex::new(State::new());

pub(super) fn reserve(register: bool, bundle: String, window: WebviewWindow) -> Option<u64> {
    let operation = if register {
        totp::Operation::Register
    } else {
        totp::Operation::Display
    };
    if window.label() != crate::CONSOLE
        || !totp::authorized(operation, Some(env!("RETE_NATIVE_OTP_POLICY")), true)
    {
        return None;
    }
    let mut state = STATE.lock().ok()?;
    state.reserve(register, bundle, window, RUNTIME.capture()?, now)
}

pub(super) fn current(token: u64) -> bool {
    STATE.lock().is_ok_and(|mut state| {
        state
            .matching(token)
            .is_some_and(|panel| panel.checked(&now, |_| ()).is_some())
    })
}

pub(super) fn close(token: u64, lock: bool) {
    let Some(panel) = STATE.lock().ok().and_then(|mut state| state.remove(token)) else {
        return;
    };
    if lock {
        let mut revoked = false;
        RUNTIME.lock_access(&panel.access, || revoked = true);
        if revoked {
            let target = tauri::EventTarget::webview_window(crate::CONSOLE);
            // AppLockBoundary handles pagehide locally. Never interpolate panel data.
            if panel.window.emit_to(target, "rete-otp-lock", ()).is_err()
                && panel
                    .window
                    .eval("window.dispatchEvent(new Event('pagehide'))")
                    .is_err()
            {
                let _ = panel.window.hide();
            }
        }
    }
}

pub(super) fn submit(token: u64, alias: &[u8], input: &[u8]) -> bool {
    submit_with(&STATE, token, alias, now, |register, profile, access| {
        if register {
            return totp::register(profile, input, || access.current()).then_some(Phase::Done);
        }
        if !input.is_empty() {
            return None;
        }
        let mut code = Zeroizing::new([0; 6]);
        totp::read::read_managed(profile, &access.sessions, &access.grant, |digits| {
            code.copy_from_slice(digits);
            true
        })
        .then_some(Phase::Ready(code))
    })
}

#[cfg(test)]
fn take_with<W>(
    state: &Mutex<State<W>>,
    token: u64,
    out: &mut [u8; 6],
    clock: impl Fn() -> Option<(u64, Instant)>,
) -> bool {
    take_audited_with(state, token, out, clock, |_| true, |_, confirm| confirm())
}

fn take_audited_with<W>(
    state: &Mutex<State<W>>,
    token: u64,
    out: &mut [u8; 6],
    clock: impl Fn() -> Option<(u64, Instant)>,
    record_attempt: impl FnOnce(u64) -> bool,
    record_receipt: impl FnOnce(u64, &mut dyn FnMut() -> bool) -> bool,
) -> bool {
    out.zeroize();
    let Ok(mut state) = state.lock() else { return false; };
    let Some(panel) = state.matching(token) else { return false; };
    let wall = panel.checked(&clock, |panel| {
        if matches!(panel.phase, Phase::Ready(_)) {
            panel.validity.map(|(_, wall)| wall)
        } else {
            None
        }
    });
    let Some(Some(wall)) = wall else { return false; };
    if !record_attempt(wall) {
        return false;
    }
    let copied_at = panel.checked(&clock, |panel| {
        let Phase::Ready(code) = &panel.phase else { return None; };
        let (_, wall) = panel.validity?;
        out.copy_from_slice(&**code);
        Some(wall)
    });
    let Some(Some(copied_at)) = copied_at else { return false; };
    // The synchronous caller cannot read the provisional copy before return.
    // Consume Ready when authorizing the audit commit. Recheck the same
    // grant and display window after journal I/O before releasing output.
    if !record_receipt(copied_at, &mut || {
        panel.checked(&clock, |panel| panel.phase = Phase::Done).is_some()
    }) {
        out.zeroize();
        panel.access.grant.cancel();
        panel.phase = Phase::Expired;
        return false;
    }
    true
}

pub(super) fn take(token: u64, out: &mut [u8; 6]) -> bool {
    let Some(dir) = totp::audit::managed_dir() else {
        out.zeroize();
        return false;
    };
    take_audited_with(
        &STATE, token, out, now,
        |seconds| audit::append(&dir, seconds),
        |seconds, confirm| audit::receipt(&dir, seconds, confirm),
    )
}

#[cfg(test)]
#[path = "otp_panel_tests.rs"]
mod tests;
