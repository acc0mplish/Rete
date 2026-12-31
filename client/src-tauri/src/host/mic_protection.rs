use std::sync::{Arc, atomic::{AtomicBool, Ordering}};
use rete_link::enforcement::mic_state_refusal_reason;
use rete_link::host::session::MicProtection;
use rete_module::reason::ReasonCode;
use rete_proto::session::PrivacyState;
use tokio::sync::watch;
use super::{
    Desktop, Mic, MicState, Privacy, Result, mic,
    protection_guard::{REQUIRED_DETAIL, admit_input},
    virtual_display::ProtectedInput,
};

pub(super) struct ProtectedMic {
    epoch: u64,
    valid: Arc<AtomicBool>,
    guard: Arc<dyn Fn() -> bool + Send + Sync>,
}

impl ProtectedMic {
    fn new(epoch: u64, ticket: ProtectedInput) -> Self {
        let valid = Arc::new(AtomicBool::new(true));
        let live = valid.clone();
        let guard = Arc::new(move || {
            if !ticket.is_current() {
                live.store(false, Ordering::Release);
            }
            live.load(Ordering::Acquire)
        });
        Self { epoch, valid, guard }
    }
}

impl Drop for ProtectedMic {
    fn drop(&mut self) {
        self.valid.store(false, Ordering::Release);
    }
}

fn admission(
    required: bool,
    changes: &watch::Receiver<Privacy>,
) -> (MicProtection, Option<ProtectedInput>) {
    if !required {
        return (MicProtection::Plain, None);
    }
    let snapshot = changes.borrow().clone();
    match admit_input(changes, &snapshot) {
        Some(ticket) => (MicProtection::Protected(snapshot.input_epoch), Some(ticket)),
        None => (MicProtection::Blocked, None),
    }
}

impl Mic {
    pub(super) fn control_ready(&self) -> bool {
        self.ready.load(Ordering::Acquire)
    }

    pub(super) fn set_control(&mut self, enabled: bool) {
        self.ready.store(enabled && !self.revoked, Ordering::Release);
        if !self.control_ready() {
            self.release();
        }
    }

    pub(super) fn release(&mut self) {
        self.wanted = false;
        self.open_failure = None;
        let protected = self.protection.take().is_some();
        self.lease = None;
        if protected {
            self.input = Arc::default();
        }
    }

    fn open(&self, session_id: u64) -> std::result::Result<mic::MicLease, MicState> {
        let Some(protection) = &self.protection else {
            return mic::open(session_id, &self.input);
        };
        if !(protection.guard)() {
            return Err(MicState::Failed);
        }
        #[cfg(not(feature = "test-no-mic"))]
        return mic::open_guarded(session_id, &self.input, Some(protection.guard.clone()));
        #[cfg(feature = "test-no-mic")]
        Err(MicState::Unsupported)
    }
}

impl Desktop {
    pub(super) fn mic_admission(&self) -> (MicProtection, Option<ProtectedInput>) {
        if !self.mic.control_ready() || self.injector.is_none() || self.view_only {
            return (MicProtection::NoControl, None);
        }
        admission(self.requires_input_protection(), &self.privacy_changes)
    }

    pub(super) fn watch_privacy(&self) -> bool {
        self.identity.is_none()
            && !self.view_only
            && self.extension.is_none()
            && (self.privacy_changes.has_changed().is_ok()
                || (self.requires_input_protection()
                    && (self.mic.protection.is_some()
                        || self.privacy_sent.as_ref().is_none_or(|status| {
                            status.state != PrivacyState::Unavailable
                        }))))
    }

    pub(super) fn mic_admission_lost(&self) -> bool {
        self.mic.protection.as_ref().is_some_and(|active| {
            !(active.guard)() || self.mic_admission().0 != MicProtection::Protected(active.epoch)
        })
    }

    pub(super) fn refresh_mic_protection(&mut self) -> Result<()> {
        if self.mic_admission_lost() {
            self.mic.release();
            self.report_mic_protection_loss()?;
            self.send_mic_protection_failure()?;
        }
        Ok(())
    }

    fn report_mic_protection_loss(&mut self) -> Result<()> {
        let mut status = self.privacy_changes.borrow().clone();
        if status.state == PrivacyState::On {
            // A coalesced watch update can hide the loss before recovery.
            status.state = PrivacyState::Unavailable;
        }
        self.send_privacy(status, true)
    }

    fn send_mic_protection_failure(&mut self) -> Result<()> {
        self.send_mic(if mic::supported() {
            (MicState::Failed, Some(REQUIRED_DETAIL.into()))
        } else {
            (MicState::Unsupported, None)
        })
    }

    pub(super) fn enable_mic(&mut self, expected: MicProtection) -> Result<bool> {
        self.mic.open_failure = None;
        if self.mic_admission_lost() {
            self.refresh_input_protection()?;
        }
        let (current, ticket) = self.mic_admission();
        if current == MicProtection::NoControl || expected == MicProtection::NoControl {
            return Ok(false);
        }
        if current == MicProtection::Blocked || current != expected {
            if self.requires_input_protection() {
                if matches!(expected, MicProtection::Protected(_)) {
                    self.report_mic_protection_loss()?;
                }
                self.refresh_input_protection()?;
                self.send_mic_protection_failure()?;
            }
            return Ok(false);
        }
        if let (false, MicProtection::Protected(epoch), Some(ticket)) =
            (self.mic.wanted, current, ticket)
        {
            self.mic.protection = Some(ProtectedMic::new(epoch, ticket));
        }
        self.mic.wanted = true;
        if self.mic.lease.is_some() { Ok(true) } else { self.open_mic(true) }
    }

    pub(super) fn open_mic(&mut self, requested: bool) -> Result<bool> {
        let result = self.mic.open(self.session_id);
        if self.mic_admission_lost() {
            // Drop any just-opened queue before rotating its input.
            drop(result);
            self.refresh_input_protection()?;
            return Ok(false);
        }
        match result {
            Ok(lease) => {
                let status = lease.status();
                self.mic.lease = Some(lease);
                self.mic.open_failure = None;
                self.send_mic(status)?;
                Ok(true)
            }
            Err(state) => {
                // No device lease exists on open failure, so the host must not
                // announce approval or self occupancy for this request.
                self.mic.open_failure = Some(
                    mic_state_refusal_reason(state).unwrap_or(ReasonCode::ApprovalDenied),
                );
                self.report_mic_open_failure(state, requested)?;
                Ok(false)
            }
        }
    }

    pub(super) async fn probe_mic(&mut self) -> Result<()> {
        match self.mic_admission().0 {
            MicProtection::NoControl => return Ok(()),
            MicProtection::Blocked => return self.send_mic_protection_failure(),
            _ => {}
        }
        let status = mic::probe(self.session_id).await;
        self.send_mic(status)
    }
}

#[path = "mic_observer.rs"]
mod observer;
pub(super) use observer::reader;
#[cfg(test)]
#[path = "mic_protection_tests.rs"]
mod tests;
