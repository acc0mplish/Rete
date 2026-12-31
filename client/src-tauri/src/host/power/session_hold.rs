//! Temporary power requests owned by one host session.

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) struct Binding {
    pub(crate) owner_epoch: u64,
    pub(crate) device_id: u64,
    pub(crate) connection_epoch: u64,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum Authorization {
    Denied,
    Allowed,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum State {
    Live(Authorization),
    Ended,
}

/// Keep one instance in the trusted local lifecycle for each admitted session.
/// Dropping the instance drops its hold, even without explicit teardown.
pub(crate) struct SessionHold<H, F> {
    binding: Binding,
    state: State,
    hold: Option<H>,
    acquire: F,
}

impl<H, F: FnMut() -> Option<H>> SessionHold<H, F> {
    pub(crate) fn new(binding: Binding, acquire: F) -> Self {
        Self {
            binding,
            state: State::Live(Authorization::Denied),
            hold: None,
            acquire,
        }
    }

    /// Apply the current authoritative local snapshot. Deliver policy updates
    /// in order and before processing requests. A replaced binding must use
    /// a fresh instance. Authorization alone never acquires a hold.
    pub(crate) fn update(&mut self, current: Binding, authorization: Authorization) {
        if self.state == State::Ended {
            return;
        }
        if current != self.binding {
            self.end();
            return;
        }
        self.state = State::Live(authorization);
        if authorization == Authorization::Denied {
            self.release(current);
        }
    }

    /// Returns whether the matching session has a successfully acquired hold.
    pub(crate) fn request(&mut self, binding: Binding) -> bool {
        if binding != self.binding || self.state != State::Live(Authorization::Allowed) {
            return false;
        }
        if self.hold.is_none() {
            self.hold = (self.acquire)();
        }
        self.hold.is_some()
    }

    pub(crate) fn release(&mut self, binding: Binding) {
        if binding == self.binding {
            drop(self.hold.take());
        }
    }

    /// End this instance from its owning lifecycle.
    pub(crate) fn end(&mut self) {
        self.state = State::Ended;
        self.release(self.binding);
    }
}

#[path = "session_hold_manager.rs"]
mod manager;
pub(crate) use manager::{
    Access, Availability, HostPowerStatus, Manager, Phase, RequestError, Status,
};

#[cfg(test)]
#[path = "session_hold_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "session_hold_manager_tests.rs"]
mod manager_tests;

#[cfg(all(test, target_os = "macos"))]
#[path = "session_hold_platform_tests.rs"]
mod platform_tests;
