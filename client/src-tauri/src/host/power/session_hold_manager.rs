//! Scoped manager for host-side session power requests.
//!
//! One manager owns one ordered binding scope. It only acquires a real hold
//! through [`SessionHold`] after an explicit approved request, rejects stale
//! bindings, and releases on revocation, replacement, teardown, unsupported
//! hosts and acquisition errors. Every change is reported live as a [`Status`].

use std::fmt;

use super::{Authorization, Binding, SessionHold};

/// Access reported by the trusted local policy snapshot.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum Access {
    Allowed,
    Excluded,
    Denied,
    Unsupported,
    Revoked,
}

/// Availability exposed in live status.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum Availability {
    Disconnected,
    Allowed,
    Excluded,
    Denied,
    Unsupported,
    Revoked,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum Phase {
    Idle,
    Held,
    AcquireFailed,
}

/// Live host power facts from the existing platform power functions.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) struct HostPowerStatus {
    pub(crate) on_ac: Option<bool>,
    pub(crate) prevent_sleep: bool,
}

impl HostPowerStatus {
    pub(crate) const UNKNOWN: Self = Self {
        on_ac: None,
        prevent_sleep: false,
    };
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) struct Status {
    pub(crate) binding: Option<Binding>,
    pub(crate) availability: Availability,
    pub(crate) phase: Phase,
    pub(crate) host_power: HostPowerStatus,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum RequestError {
    Ended,
    StaleBinding,
    Unsupported,
    Unavailable,
    AcquireFailed,
}

impl fmt::Display for RequestError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::Ended => "session power manager ended",
            Self::StaleBinding => "stale session power binding",
            Self::Unsupported => "session sleep hold unsupported",
            Self::Unavailable => "session sleep hold unavailable",
            Self::AcquireFailed => "could not acquire session sleep hold",
        })
    }
}

impl std::error::Error for RequestError {}

/// Ordered scope key used to reject snapshots from a replaced binding.
fn key(binding: Binding) -> (u64, u64, u64) {
    (binding.owner_epoch, binding.connection_epoch, binding.device_id)
}

pub(crate) struct Manager<H, F, M, R, P> {
    make: M,
    supported: bool,
    power_status: P,
    reporter: R,
    binding: Option<Binding>,
    availability: Availability,
    phase: Phase,
    hold: Option<SessionHold<H, F>>,
    ended: bool,
    last: Status,
}

impl<H, F, M, R, P> Manager<H, F, M, R, P>
where
    F: FnMut() -> Option<H>,
    M: FnMut(Binding) -> SessionHold<H, F>,
    R: FnMut(&Status),
    P: Fn() -> HostPowerStatus,
{
    pub(crate) fn new(make: M, supported: bool, power_status: P, reporter: R) -> Self {
        let availability = if supported {
            Availability::Disconnected
        } else {
            Availability::Unsupported
        };
        let last = Status {
            binding: None,
            availability,
            phase: Phase::Idle,
            host_power: power_status(),
        };
        Self {
            make,
            supported,
            power_status,
            reporter,
            binding: None,
            availability,
            phase: Phase::Idle,
            hold: None,
            ended: false,
            last,
        }
    }

    fn snapshot(&self) -> Status {
        Status {
            binding: self.binding,
            availability: self.availability,
            phase: self.phase,
            host_power: (self.power_status)(),
        }
    }

    fn notify(&mut self) {
        let next = self.snapshot();
        if next != self.last {
            self.last = next;
            (self.reporter)(&next);
        }
    }

    /// Report current host power facts even if no hold transition happened.
    pub(crate) fn refresh(&mut self) {
        self.notify();
    }

    pub(crate) fn status(&self) -> Status {
        self.snapshot()
    }

    pub(crate) fn is_held(&self) -> bool {
        self.phase == Phase::Held
    }

    fn install(&mut self, binding: Binding) {
        self.binding = Some(binding);
        self.phase = Phase::Idle;
        self.hold = if self.supported {
            Some((self.make)(binding))
        } else {
            None
        };
    }

    fn replace(&mut self, binding: Binding) {
        if let Some(mut old) = self.hold.take() {
            old.end();
        }
        self.install(binding);
    }

    fn apply(&mut self, access: Access) {
        let Some(binding) = self.binding else { return };
        if self.supported && access == Access::Allowed {
            self.availability = Availability::Allowed;
            if let Some(hold) = &mut self.hold {
                hold.update(binding, Authorization::Allowed);
            }
            self.notify();
            return;
        }
        self.availability = match access {
            _ if !self.supported => Availability::Unsupported,
            Access::Allowed => Availability::Unsupported,
            Access::Excluded => Availability::Excluded,
            Access::Denied => Availability::Denied,
            Access::Unsupported => Availability::Unsupported,
            Access::Revoked => Availability::Revoked,
        };
        if let Some(hold) = &mut self.hold {
            hold.update(binding, Authorization::Denied);
        }
        self.phase = Phase::Idle;
        self.notify();
    }

    /// Apply an authoritative policy snapshot. A newer binding replaces the
    /// current scope and releases its hold; a stale snapshot is ignored.
    pub(crate) fn update(&mut self, binding: Binding, access: Access) -> bool {
        if self.ended {
            return false;
        }
        match self.binding {
            None => self.install(binding),
            Some(current) if current == binding => {
                if self.availability == Availability::Revoked {
                    return false;
                }
            }
            Some(current) if key(binding) < key(current) => return false,
            Some(_) => self.replace(binding),
        }
        self.apply(access);
        true
    }

    /// Acquire the hold only for the current approved, supported binding.
    pub(crate) fn request(&mut self, binding: Binding) -> Result<(), RequestError> {
        if self.ended {
            return Err(RequestError::Ended);
        }
        if self.binding != Some(binding) {
            return Err(RequestError::StaleBinding);
        }
        if !self.supported || self.availability == Availability::Unsupported {
            return Err(RequestError::Unsupported);
        }
        if self.availability != Availability::Allowed {
            return Err(RequestError::Unavailable);
        }
        let acquired = self
            .hold
            .as_mut()
            .is_some_and(|hold| hold.request(binding));
        if acquired {
            self.phase = Phase::Held;
            self.notify();
            Ok(())
        } else {
            self.phase = Phase::AcquireFailed;
            self.notify();
            Err(RequestError::AcquireFailed)
        }
    }

    /// Release the current binding's hold. A stale binding cannot touch it.
    pub(crate) fn release(&mut self, binding: Binding) -> bool {
        if self.ended || self.binding != Some(binding) {
            return false;
        }
        if let Some(hold) = &mut self.hold {
            hold.release(binding);
        }
        self.phase = Phase::Idle;
        self.notify();
        true
    }

    /// End the scope from its owning lifecycle and release any hold.
    pub(crate) fn end(&mut self) {
        if self.ended {
            return;
        }
        if let Some(mut hold) = self.hold.take() {
            hold.end();
        }
        self.ended = true;
        self.binding = None;
        self.availability = if self.supported {
            Availability::Disconnected
        } else {
            Availability::Unsupported
        };
        self.phase = Phase::Idle;
        self.notify();
    }
}
