#[cfg(rete_managed_otp_policy)]
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const MAX_LIFETIME: Duration = Duration::from_secs(24 * 60 * 60);

#[derive(Default)]
pub(super) struct Sessions {
    state: Mutex<State>,
}

#[derive(Clone)]
pub(super) struct Grant {
    generation: Arc<()>,
    #[cfg(rete_managed_otp_policy)]
    cancelled: Option<Arc<AtomicBool>>,
}

#[cfg(rete_managed_otp_policy)]
impl Grant {
    pub(super) fn scoped(&self) -> Self {
        Self {
            generation: Arc::clone(&self.generation),
            cancelled: Some(Arc::new(AtomicBool::new(false))),
        }
    }

    pub(super) fn cancel(&self) {
        if let Some(cancelled) = &self.cancelled {
            cancelled.store(true, Ordering::Release);
        }
    }

    pub(super) fn same_generation(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.generation, &other.generation)
    }
}

pub(super) struct Attempt {
    generation: Arc<()>,
}

#[derive(Default)]
struct State {
    latest: Option<Instant>,
    phase: Phase,
}

#[derive(Default)]
enum Phase {
    #[default]
    Locked,
    Pending {
        generation: Arc<()>,
        expires: Instant,
        lifetime: Duration,
    },
    Granted {
        generation: Arc<()>,
        expires: Instant,
    },
}

impl State {
    fn observe(&mut self, now: Instant) -> bool {
        if self.latest.is_some_and(|latest| now < latest) {
            self.phase = Phase::Locked;
            return false;
        }
        self.latest = Some(now);
        true
    }
}

impl Sessions {
    pub(super) fn current(&self, grant: &Grant, now: Instant) -> bool {
        #[cfg(rete_managed_otp_policy)]
        if grant.cancelled.is_some() {
            return self.with_current(grant, || ()).is_some();
        }
        let Ok(mut state) = self.state.lock() else {
            return false;
        };
        state.observe(now)
            && matches!(
                &state.phase,
                Phase::Granted { generation, expires }
                    if Arc::ptr_eq(generation, &grant.generation) && now < *expires
            )
    }

    #[cfg(rete_managed_otp_policy)]
    pub(super) fn with_current<T>(&self, grant: &Grant, action: impl FnOnce() -> T) -> Option<T> {
        let state = self.state.lock().ok()?;
        if grant
            .cancelled
            .as_ref()
            .is_some_and(|flag| flag.load(Ordering::Acquire))
            || !matches!(&state.phase, Phase::Granted { generation, .. }
                if Arc::ptr_eq(generation, &grant.generation))
        {
            return None;
        }
        // A caller can wait for this mutex, so sample the live clock inside it.
        let now = Instant::now();
        (state.latest.is_none_or(|latest| now >= latest)
            && matches!(&state.phase, Phase::Granted { expires, .. } if now < *expires))
        .then(action)
    }
}

impl Sessions {
    #[cfg(test)]
    fn begin(&self, now: Instant, lifetime: Duration) -> Option<Attempt> {
        self.begin_with_window(now, lifetime, lifetime)
    }

    pub(super) fn begin_with_window(
        &self,
        now: Instant,
        window: Duration,
        lifetime: Duration,
    ) -> Option<Attempt> {
        let mut state = self.state.lock().ok()?;
        state.phase = Phase::Locked;
        if !state.observe(now) || lifetime.is_zero() || lifetime > MAX_LIFETIME {
            return None;
        }
        let expires = now.checked_add(window)?;
        let generation = Arc::new(());
        state.phase = Phase::Pending {
            generation: Arc::clone(&generation),
            expires,
            lifetime,
        };
        Some(Attempt { generation })
    }

    pub(super) fn pending(&self, attempt: &Attempt, now: Instant) -> bool {
        let Ok(mut state) = self.state.lock() else {
            return false;
        };
        if !matches!(&state.phase, Phase::Pending { generation, .. }
            if Arc::ptr_eq(generation, &attempt.generation))
        {
            return false;
        }
        state.observe(now)
            && matches!(&state.phase, Phase::Pending { expires, .. } if now < *expires)
    }

    pub(super) fn cancel(&self, attempt: &Attempt) {
        if let Ok(mut state) = self.state.lock() {
            if matches!(&state.phase, Phase::Pending { generation, .. }
                if Arc::ptr_eq(generation, &attempt.generation))
            {
                state.phase = Phase::Locked;
            }
        }
    }

    pub(super) fn complete_success(&self, attempt: &Attempt, now: Instant) -> Option<Grant> {
        let mut state = self.state.lock().ok()?;
        if !state.observe(now) {
            return None;
        }
        let Phase::Pending {
            generation,
            expires,
            lifetime,
        } = &state.phase
        else {
            return None;
        };
        // Only this Sessions instance can hold the attempt's generation.
        if !Arc::ptr_eq(generation, &attempt.generation) {
            return None;
        }
        let attempt_expires = *expires;
        let lifetime = *lifetime;
        state.phase = Phase::Locked;
        if now >= attempt_expires {
            return None;
        }
        let expires = now.checked_add(lifetime)?;
        let generation = Arc::clone(&attempt.generation);
        state.phase = Phase::Granted {
            generation: Arc::clone(&generation),
            expires,
        };
        Some(Grant {
            generation,
            #[cfg(rete_managed_otp_policy)]
            cancelled: None,
        })
    }

    pub(super) fn invalidate(&self, now: Instant) {
        if let Ok(mut state) = self.state.lock() {
            state.observe(now);
            state.phase = Phase::Locked;
        }
    }
}

#[cfg(test)]
#[path = "otp_session_tests.rs"]
mod tests;
