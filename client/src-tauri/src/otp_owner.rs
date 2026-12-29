use super::session::{Attempt, Grant, Sessions};
use crate::app_lock::VerificationGuard;
use std::collections::HashSet;
use std::sync::{Arc, Mutex, atomic::AtomicBool};
use std::time::{Duration, Instant};

const ATTEMPT_WINDOW: Duration = Duration::from_secs(90);

#[path = "otp_request_id.rs"]
mod request_id;
pub(crate) use request_id::RequestId;

#[derive(Default)]
pub(crate) struct Owner(Mutex<State>);

#[derive(Default)]
struct State {
    sessions: Arc<Sessions>,
    // A replayed prepare must never re-arm an ID held by an unpolled verify.
    used: HashSet<RequestId>,
    reserved: Option<(RequestId, Arc<Attempt>)>,
    grant: Option<Grant>,
}

#[cfg(rete_managed_otp_policy)]
#[derive(Clone)]
pub(super) struct Access {
    pub(super) sessions: Arc<Sessions>,
    pub(super) grant: Grant,
}

#[cfg(rete_managed_otp_policy)]
impl Access {
    pub(super) fn current(&self) -> bool {
        self.sessions.with_current(&self.grant, || ()).is_some()
    }
}

struct Waiting<'a> {
    owner: &'a Owner,
    attempt: Arc<Attempt>,
}

impl Drop for Waiting<'_> {
    fn drop(&mut self) {
        if let Ok(state) = self.owner.0.lock() {
            state.sessions.cancel(&self.attempt);
        }
    }
}

impl Owner {
    #[cfg(rete_managed_otp_policy)]
    pub(super) fn capture(&self) -> Option<Access> {
        let state = self.0.lock().ok()?;
        let access = Access {
            sessions: Arc::clone(&state.sessions),
            grant: state.grant.as_ref()?.scoped(),
        };
        access.current().then_some(access)
    }

    #[cfg(rete_managed_otp_policy)]
    pub(super) fn lock_access(&self, access: &Access, notify: impl FnOnce()) {
        let Ok(mut state) = self.0.lock() else {
            return;
        };
        if Arc::ptr_eq(&state.sessions, &access.sessions)
            && state
                .grant
                .as_ref()
                .is_some_and(|grant| grant.same_generation(&access.grant))
        {
            state.grant = None;
            state.sessions.invalidate(Instant::now());
            notify();
        }
    }

    fn prepare(&self, id: RequestId, lifetime: Duration, clock: impl FnOnce() -> Instant) -> bool {
        let Ok(mut state) = self.0.lock() else {
            return false;
        };
        if !state.used.insert(id) {
            return false;
        }
        state.grant = None;
        state.reserved = state
            .sessions
            .begin_with_window(clock(), ATTEMPT_WINDOW, lifetime)
            .map(|attempt| (id, Arc::new(attempt)));
        state.reserved.is_some()
    }

    fn revoke(&self, clock: impl FnOnce() -> Instant) -> bool {
        let Ok(mut state) = self.0.lock() else {
            return false;
        };
        state.reserved = None;
        state.grant = None;
        state.sessions.invalidate(clock());
        true
    }

    fn consume(&self, id: RequestId, clock: impl FnOnce() -> Instant) -> Option<Waiting<'_>> {
        let mut state = self.0.lock().ok()?;
        if state.reserved.as_ref()?.0 != id {
            return None;
        }
        let (_, attempt) = state.reserved.take()?;
        if !state.sessions.pending(&attempt, clock()) {
            state.sessions.cancel(&attempt);
            return None;
        }
        Some(Waiting {
            owner: self,
            attempt,
        })
    }

    fn finish(&self, attempt: &Attempt, completed: Instant, clock: impl Fn() -> Instant) -> bool {
        let Ok(mut state) = self.0.lock() else {
            return false;
        };
        if completed > clock() || !state.sessions.pending(attempt, completed) {
            return false;
        }
        let Some(grant) = state.sessions.complete_success(attempt, completed) else {
            return false;
        };
        if !state.sessions.current(&grant, clock()) {
            return false;
        }
        state.grant = Some(grant);
        true
    }

    pub(crate) async fn verify<Start, Wait>(
        self: &Arc<Self>,
        webview: &str,
        window: &str,
        id: Option<RequestId>,
        verifying: &'static AtomicBool,
        clock: impl Fn() -> Instant + Clone + Send + 'static,
        prepare: impl FnOnce() -> Option<Start> + Send + 'static,
    ) -> bool
    where
        Start: FnOnce() -> Wait,
        Wait: FnOnce() -> Option<Instant>,
    {
        if webview != crate::CONSOLE || window != crate::CONSOLE {
            return false;
        }
        let Some(waiting) = id.and_then(|id| self.consume(id, &clock)) else {
            return false;
        };
        let Some(guard) = VerificationGuard::acquire(verifying, webview, window) else {
            return false;
        };
        let owner = Arc::clone(self);
        let attempt = Arc::clone(&waiting.attempt);
        let worker_clock = clock.clone();
        let completed = tauri::async_runtime::spawn_blocking(move || {
            let _guard = guard;
            let start = prepare()?;
            let state = owner.0.lock().ok()?;
            if !state.sessions.pending(&attempt, worker_clock()) {
                return None;
            }
            // Commit evaluatePolicy under the same lock as revoke and Waiting::drop.
            let wait = start();
            drop(state);
            wait()
        })
        .await;
        match completed {
            Ok(Some(completed)) => self.finish(&waiting.attempt, completed, clock),
            _ => false,
        }
    }

    #[cfg(test)]
    fn is_unlocked(&self, now: Instant) -> bool {
        self.0.lock().is_ok_and(|state| {
            state
                .grant
                .as_ref()
                .is_some_and(|grant| state.sessions.current(grant, now))
        })
    }
}

#[cfg(rete_managed_otp_policy)]
pub(crate) static RUNTIME: std::sync::LazyLock<Arc<Owner>> = std::sync::LazyLock::new(Arc::default);

#[cfg(rete_managed_otp_policy)]
pub(crate) fn prepare(id: RequestId) -> bool {
    let lifetime = Duration::from_millis(
        env!("RETE_NATIVE_LOCK_MS")
            .parse()
            .expect("validated lock lifetime"),
    );
    RUNTIME.prepare(id, lifetime, Instant::now)
}

#[cfg(rete_managed_otp_policy)]
pub(crate) fn revoke() -> bool {
    RUNTIME.revoke(Instant::now)
}

#[cfg(test)]
#[path = "otp_owner_tests.rs"]
mod tests;
