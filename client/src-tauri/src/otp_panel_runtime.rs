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

fn take_with<W>(
    state: &Mutex<State<W>>,
    token: u64,
    out: &mut [u8; 6],
    clock: impl Fn() -> Option<(u64, Instant)>,
) -> bool {
    out.zeroize();
    let Ok(mut state) = state.lock() else {
        return false;
    };
    let Some(panel) = state.matching(token) else {
        return false;
    };
    panel
        .checked(&clock, |panel| {
            if !matches!(panel.phase, Phase::Ready(_)) {
                return false;
            }
            let Phase::Ready(code) = std::mem::replace(&mut panel.phase, Phase::Done) else {
                return false;
            };
            out.copy_from_slice(&*code);
            true
        })
        .unwrap_or(false)
}

pub(super) fn take(token: u64, out: &mut [u8; 6]) -> bool {
    take_with(&STATE, token, out, now)
}

#[cfg(test)]
#[path = "otp_panel_tests.rs"]
mod tests;
