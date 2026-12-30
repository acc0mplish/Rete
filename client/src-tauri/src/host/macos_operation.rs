use std::collections::BTreeSet;
use std::sync::{Mutex, mpsc};
use std::time::Duration;

use block2::RcBlock;
use objc2_foundation::NSError;
use objc2_screen_capture_kit::{SCStreamErrorCode, SCStreamErrorDomain};

#[cfg(test)]
#[path = "macos_operation_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "macos_diagnostic_tests.rs"]
mod diagnostic_tests;

pub(crate) static SCREEN_CAPTURE: ScreenCapture = ScreenCapture(Mutex::new(State {
    generation: 0,
    active: BTreeSet::new(),
    denied_through: None,
}));

#[derive(Default)]
struct State {
    generation: u64,
    active: BTreeSet<u64>,
    denied_through: Option<u64>,
}

#[derive(Default)]
pub(crate) struct ScreenCapture(Mutex<State>);

pub(crate) enum Evidence {
    Confirmed,
    PermissionDenied,
    Stopped,
}

pub(crate) struct Attempt<'a> {
    capture: &'a ScreenCapture,
    generation: u64,
}

#[derive(Clone, Copy)]
pub(crate) struct Observer<'a> {
    capture: &'a ScreenCapture,
    generation: u64,
}

impl ScreenCapture {
    pub(crate) fn begin(&self) -> Attempt<'_> {
        let mut state = self.0.lock().unwrap();
        state.generation += 1;
        let generation = state.generation;
        state.active.insert(generation);
        Attempt {
            capture: self,
            generation,
        }
    }

    pub(super) fn observe_permission(&self, preflight: bool) -> (bool, bool) {
        let denied = self.0.lock().unwrap().denied_through.is_some();
        (preflight && !denied, denied)
    }

    #[cfg(test)]
    fn allowed(&self, preflight: bool) -> bool {
        self.observe_permission(preflight).0
    }

    fn record(&self, generation: u64, evidence: Evidence) {
        let mut state = self.0.lock().unwrap();
        if !state.active.contains(&generation) {
            return;
        }
        match evidence {
            Evidence::Confirmed => {
                if state.denied_through.is_some_and(|last| generation > last) {
                    state.denied_through = None;
                }
            }
            Evidence::PermissionDenied => {
                // Even newer streams already in flight may have queued a frame.
                state.denied_through = Some(state.generation);
                state.active.remove(&generation);
            }
            Evidence::Stopped => {
                state.active.remove(&generation);
            }
        }
    }
}

impl<'a> Attempt<'a> {
    pub(crate) fn record(&self, evidence: Evidence) {
        self.capture.record(self.generation, evidence);
    }

    pub(crate) fn observer(&self) -> Observer<'a> {
        Observer {
            capture: self.capture,
            generation: self.generation,
        }
    }
}

impl Drop for Attempt<'_> {
    fn drop(&mut self) {
        self.record(Evidence::Stopped);
    }
}

impl Observer<'_> {
    fn record(self, evidence: Evidence) {
        self.capture.record(self.generation, evidence);
    }
}

pub(crate) struct SckFailure {
    detail: String,
    denied: bool,
}

impl SckFailure {
    pub(crate) fn from_error(error: &NSError, observe: bool) -> Self {
        tracing::debug!("ScreenCaptureKit error: {}", error.localizedDescription());
        let domain = error.domain();
        let code = error.code();
        let denied = observe
            && is_user_declined(
                domain.isEqualToString(unsafe { SCStreamErrorDomain }),
                SCStreamErrorCode(code),
            );
        Self {
            detail: format!("{domain} {code}"),
            denied,
        }
    }

    pub(crate) fn other(detail: &str) -> Self {
        Self {
            detail: detail.into(),
            denied: false,
        }
    }

    pub(crate) fn report_stop(self, observer: Option<Observer<'_>>) -> String {
        if let Some(observer) = observer {
            observer.record(if self.denied {
                Evidence::PermissionDenied
            } else {
                Evidence::Stopped
            });
        }
        self.detail
    }

    pub(crate) fn report(self, observer: Option<Observer<'_>>) -> String {
        if self.denied {
            return self.report_stop(observer);
        }
        self.detail
    }
}

fn is_user_declined(matches_domain: bool, code: SCStreamErrorCode) -> bool {
    matches_domain && code == SCStreamErrorCode::UserDeclined
}

pub(crate) fn wait_for_sck(
    timeout: Duration,
    observer: Option<Observer<'static>>,
    call: impl FnOnce(&block2::DynBlock<dyn Fn(*mut NSError)>),
) -> Result<(), String> {
    let observe = observer.is_some();
    let (tx, rx) = mpsc::channel();
    let block = RcBlock::new(move |error: *mut NSError| {
        let _ = tx.send(unsafe { error.as_ref() }.map(|e| SckFailure::from_error(e, observe)));
    });
    call(&block);
    match rx.recv_timeout(timeout) {
        Ok(None) => Ok(()),
        Ok(Some(error)) => Err(error.report(observer)),
        Err(_) => Err("timed out".into()),
    }
}

/// Only the domain and code are returned for wire diagnostics.
pub(crate) fn error_code(error: &NSError) -> String {
    SckFailure::from_error(error, false).report(None)
}
