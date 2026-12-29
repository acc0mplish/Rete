use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const MAX_LIFETIME: Duration = Duration::from_secs(24 * 60 * 60);

#[derive(Default)]
pub(super) struct Sessions {
    state: Mutex<State>,
}

pub(super) struct Grant {
    generation: Arc<()>,
}

struct Attempt {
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
}

// These transitions stay private until the native owner-auth flow is connected.
#[allow(dead_code)]
impl Sessions {
    fn begin(&self, now: Instant, lifetime: Duration) -> Option<Attempt> {
        let mut state = self.state.lock().ok()?;
        state.phase = Phase::Locked;
        if !state.observe(now) || lifetime.is_zero() || lifetime > MAX_LIFETIME {
            return None;
        }
        let expires = now.checked_add(lifetime)?;
        let generation = Arc::new(());
        state.phase = Phase::Pending {
            generation: Arc::clone(&generation),
            expires,
            lifetime,
        };
        Some(Attempt { generation })
    }

    fn complete_success(&self, attempt: &Attempt, now: Instant) -> Option<Grant> {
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
        Some(Grant { generation })
    }

    fn invalidate(&self, now: Instant) {
        if let Ok(mut state) = self.state.lock() {
            state.observe(now);
            state.phase = Phase::Locked;
        }
    }
}

#[cfg(test)]
#[path = "otp_session_tests.rs"]
mod tests;
