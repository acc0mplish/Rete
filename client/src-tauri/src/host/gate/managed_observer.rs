use std::sync::{Arc, Mutex};

use super::{
    DesktopGate, LocalEvidence, ManagedObserverEvidence, ManagedObserverSelection, RecheckDenied,
    Timestamp,
};

#[cfg(test)]
#[path = "managed_observer_policy_tests.rs"]
mod policy_tests;
#[cfg(test)]
#[path = "managed_observer_tests.rs"]
mod tests;

#[derive(Clone, Debug)]
pub struct SyntheticObserverRequest(Arc<()>);

/// A local observation that a queued request passed its final recheck.
#[derive(Debug, PartialEq, Eq)]
pub struct SyntheticObserverStarted {
    _private: (),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SyntheticObserverError {
    Closed,
    Full,
    Recheck(RecheckDenied),
}

struct Pending<'gate> {
    request: SyntheticObserverRequest,
    selection: ManagedObserverSelection<'gate>,
    inputs_changed: bool,
}

struct State<'gate> {
    authority: Option<ManagedObserverEvidence>,
    local: LocalEvidence,
    pending: Option<Pending<'gate>>,
    closed: bool,
}

/// A single waiting slot for an in-process synthetic observer.
/// State updates, cancellation and the synthetic start share one lock.
pub struct SyntheticObserverAdmission<'gate> {
    gate: &'gate DesktopGate,
    state: Mutex<State<'gate>>,
}

impl<'gate> SyntheticObserverAdmission<'gate> {
    pub fn new(gate: &'gate DesktopGate) -> Self {
        Self {
            gate,
            state: Mutex::new(State {
                authority: None,
                local: LocalEvidence {
                    locked: None,
                    screen_allowed: None,
                },
                pending: None,
                closed: false,
            }),
        }
    }

    /// Publish synthetic authority and local state together. Advance the
    /// authority revision when policy changes, even if it stays read-only.
    pub fn replace_inputs(
        &self,
        authority: Option<ManagedObserverEvidence>,
        locked: Option<bool>,
        screen_allowed: Option<bool>,
    ) -> Result<(), SyntheticObserverError> {
        let mut state = self
            .state
            .lock()
            .map_err(|_| SyntheticObserverError::Closed)?;
        if state.closed {
            return Err(SyntheticObserverError::Closed);
        }
        let local = LocalEvidence {
            locked,
            screen_allowed,
        };
        if state.authority != authority || state.local != local {
            if let Some(pending) = &mut state.pending {
                pending.inputs_changed = true;
            }
            state.authority = authority;
            state.local = local;
        }
        Ok(())
    }

    pub fn enqueue(
        &self,
        now: Timestamp,
    ) -> Result<SyntheticObserverRequest, SyntheticObserverError> {
        let mut state = self
            .state
            .lock()
            .map_err(|_| SyntheticObserverError::Closed)?;
        if state.closed {
            return Err(SyntheticObserverError::Closed);
        }
        if state.pending.is_some() {
            return Err(SyntheticObserverError::Full);
        }
        let selection = self
            .gate
            .select_observer_with(|| state.authority.clone(), || state.local, || Some(now))
            .map_err(SyntheticObserverError::Recheck)?;
        let request = SyntheticObserverRequest(Arc::new(()));
        state.pending = Some(Pending {
            request: request.clone(),
            selection,
            inputs_changed: false,
        });
        Ok(request)
    }

    /// Consume the waiting slot using the current inputs and synthetic time.
    /// Returning the typed observation is the entire synthetic start.
    pub fn consume(
        &self,
        request: &SyntheticObserverRequest,
        now: Timestamp,
    ) -> Result<Option<SyntheticObserverStarted>, SyntheticObserverError> {
        let mut state = self
            .state
            .lock()
            .map_err(|_| SyntheticObserverError::Closed)?;
        if state.closed {
            return Err(SyntheticObserverError::Closed);
        }
        let Some(pending) = state.pending.take_if(|pending| pending.matches(request)) else {
            return Ok(None);
        };
        pending
            .selection
            .check_with(|| state.authority.clone(), || state.local, || Some(now))
            .map_err(SyntheticObserverError::Recheck)?;
        if pending.inputs_changed {
            return Err(SyntheticObserverError::Recheck(RecheckDenied::Changed));
        }
        Ok(Some(SyntheticObserverStarted { _private: () }))
    }

    pub fn cancel(&self, request: &SyntheticObserverRequest) -> bool {
        let Ok(mut state) = self.state.lock() else {
            return false;
        };
        state
            .pending
            .take_if(|pending| pending.matches(request))
            .is_some()
    }

    pub fn close(&self) {
        if let Ok(mut state) = self.state.lock() {
            state.closed = true;
            state.pending = None;
        }
    }
}

impl Pending<'_> {
    fn matches(&self, request: &SyntheticObserverRequest) -> bool {
        Arc::ptr_eq(&self.request.0, &request.0)
    }
}
