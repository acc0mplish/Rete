use rete_proto::session::{InputEvent, PrivacyState};
use tokio::sync::watch;

use super::{Desktop, HostMsg, Privacy, Result, config, gamepad, virtual_display::ProtectedInput};

#[path = "protection_cleanup.rs"]
mod protection_cleanup;
use protection_cleanup::Action;

pub(super) fn may_request(
    confirmed: bool,
    view_only: bool,
    state: Option<PrivacyState>,
    on: bool,
) -> bool {
    confirmed
        && !view_only
        && (!on
            || state.is_some_and(|state| {
                !matches!(
                    reportable(state),
                    PrivacyState::Unavailable | PrivacyState::NotAllowed
                )
            }))
}

pub(super) fn reportable(state: PrivacyState) -> PrivacyState {
    match state {
        PrivacyState::Unknown(_) => PrivacyState::Unavailable,
        known => known,
    }
}

pub(super) fn needs_off(state: PrivacyState) -> bool {
    matches!(
        state,
        PrivacyState::Starting | PrivacyState::On | PrivacyState::ScreenOnly
    )
}

#[cfg(test)]
#[path = "protection_guard_tests.rs"]
mod tests;

fn required_for_desktop(enabled: bool, view_only: bool, extension: bool) -> bool {
    enabled && !view_only && !extension
}

pub(super) fn admit_input(
    changes: &watch::Receiver<Privacy>,
    snapshot: &Privacy,
) -> Option<ProtectedInput> {
    let ticket = ProtectedInput::new(changes, snapshot.input_epoch);
    (snapshot.state == PrivacyState::On && ticket.is_current()).then_some(ticket)
}

pub(super) fn clipboard_guard(
    owner: &std::sync::Arc<()>,
    ticket: ProtectedInput,
) -> std::sync::Arc<dyn Fn() -> bool + Send + Sync> {
    let generation = std::sync::Arc::downgrade(owner);
    std::sync::Arc::new(move || generation.strong_count() != 0 && ticket.is_current())
}

pub(super) const REQUIRED_DETAIL: &str = "input-protection-required";

fn input_report(mut status: Privacy, required: bool) -> Privacy {
    status.state = reportable(status.state);
    if required && status.state != PrivacyState::On {
        status.detail = Some(REQUIRED_DETAIL.into());
    }
    status
}

// dispatch emits ReleaseHeld only for a ticket that was admitted and then
// lost. With no ticket, the caller still releases input an earlier batch may
// have left held, unless a lost epoch or in-flight release already did so.
fn release_before_dispatch(ticket: Option<&ProtectedInput>, already_released: bool) -> bool {
    ticket.is_none() && !already_released
}

// Tracks cleanup across calls so repeated denied deliveries and closed-channel
// refreshes do not queue ReleaseAll again until fresh input is admitted or
// control returns to unprotected input.
#[derive(Default)]
pub(super) struct InputCleanup {
    released: bool,
}

impl InputCleanup {
    fn observe(
        &mut self,
        previous: Option<u64>,
        status: &Privacy,
        channel_closed: bool,
        released_here: bool,
    ) -> (Option<u64>, bool) {
        let (epoch, release) = input_epoch_transition(
            previous,
            status,
            channel_closed,
            released_here || self.released,
        );
        if release {
            self.released = true;
        }
        (epoch, release)
    }

    fn missing_ticket(&mut self, ticket: Option<&ProtectedInput>, released_here: bool) -> bool {
        let release = release_before_dispatch(ticket, released_here || self.released);
        if release {
            self.released = true;
        }
        release
    }

    fn released_here(&mut self) {
        self.released = true;
    }

    fn admitted(&mut self) {
        self.released = false;
    }

    fn unprotected(&mut self) {
        self.released = false;
    }
}

// Remember only a confirmed On epoch. Any withdrawal of confirmed protection
// releases held input once, even if the status did not advance the epoch.
fn observed_input_epoch(previous: Option<u64>, status: &Privacy) -> (Option<u64>, bool) {
    if status.state != PrivacyState::On {
        return (None, previous.is_some());
    }
    let lost = previous.is_some_and(|epoch| epoch != status.input_epoch);
    (Some(status.input_epoch), lost)
}

// A closed channel forgets the remembered epoch so a stale On never survives,
// and never releases twice within the same dispatch.
fn input_epoch_transition(
    previous: Option<u64>,
    status: &Privacy,
    channel_closed: bool,
    already_released: bool,
) -> (Option<u64>, bool) {
    if channel_closed {
        return (None, !already_released);
    }
    let (epoch, lost) = observed_input_epoch(previous, status);
    (epoch, lost && !already_released)
}

impl Desktop {
    pub(super) fn requires_input_protection(&self) -> bool {
        required_for_desktop(
            config::settings().require_input_protection,
            self.view_only,
            self.extension.is_some(),
        )
    }

    pub(super) fn send_privacy(&mut self, raw: Privacy, required: bool) -> Result<()> {
        let status = input_report(raw, required);
        if self.privacy_sent.as_ref().is_some_and(|previous| {
            previous.state == status.state && previous.detail == status.detail
        }) {
            return Ok(());
        }
        self.out.send(&HostMsg::Privacy {
            state: status.state,
            detail: status.detail.clone(),
        })?;
        self.privacy_sent = Some(status);
        Ok(())
    }

    fn observe_input_epoch(
        &mut self,
        status: &Privacy,
        channel_closed: bool,
        already_released: bool,
    ) -> bool {
        let (epoch, release) = self.input_cleanup.observe(
            self.input_epoch,
            status,
            channel_closed,
            already_released,
        );
        self.input_epoch = epoch;
        if release {
            self.release_protected_input();
        }
        release
    }

    pub(super) fn release_protected_gamepads(&mut self) {
        if std::mem::take(&mut self.protected_gamepad_active) {
            self.gamepad_claimed = false;
            self.gamepads.handle(&[InputEvent::ReleaseAll]);
        }
    }

    fn release_protected_input(&mut self) {
        self.release_protected_gamepads();
        if let Some(injector) = &mut self.injector {
            injector.release_all();
        }
    }

    pub(super) fn refresh_input_protection(&mut self) -> Result<()> {
        self.refresh_input_protection_after(false)
    }

    fn refresh_input_protection_after(&mut self, already_released: bool) -> Result<()> {
        self.refresh_mic_protection()?;
        self.reconcile_clipboard();
        if self.requires_input_protection() {
            let mut status = self.privacy_changes.borrow().clone();
            let closed = self.privacy_changes.has_changed().is_err();
            self.observe_input_epoch(&status, closed, already_released);
            if closed {
                status.state = PrivacyState::Unavailable;
            }
            self.send_privacy(status, true)?;
        } else {
            self.input_cleanup.unprotected();
            if let Some(status) = self.screens.privacy() {
                self.send_privacy(status, false)?;
            }
        }
        Ok(())
    }

    pub(super) fn deliver_input(&mut self, mut events: Vec<InputEvent>) -> Result<()> {
        let protection = if self.requires_input_protection() {
            let status = self.privacy_changes.borrow().clone();
            let mut released = self.observe_input_epoch(&status, false, false);
            let ticket = admit_input(&self.privacy_changes, &status);
            if self.input_cleanup.missing_ticket(ticket.as_ref(), released) {
                self.release_protected_input();
                released = true;
            }
            let admitted = protection_cleanup::dispatch(&events, ticket.as_ref(), |action| {
                let Action::Gamepad(event) = action else {
                    released = true;
                    self.input_cleanup.released_here();
                    return self.release_protected_input();
                };
                self.gamepads.handle(std::slice::from_ref(event));
                match event {
                    InputEvent::Gamepad { .. } => self.protected_gamepad_active = true,
                    InputEvent::ReleaseAll => self.protected_gamepad_active = false,
                    _ => {}
                }
            });
            if !admitted {
                return self.refresh_input_protection_after(released);
            }
            self.input_cleanup.admitted();
            ticket
        } else {
            self.input_cleanup.unprotected();
            if gamepad::involves_gamepads(&events) {
                self.gamepads.handle(&events);
            }
            None
        };

        events.retain(|event| {
            !matches!(
                event,
                InputEvent::Gamepad { .. } | InputEvent::GamepadRemoved { .. }
            )
        });
        if !events.is_empty() {
            let displays = self.stream_displays();
            if let Some(injector) = &mut self.injector {
                if protection.is_some()
                    && displays.is_empty()
                    && events.contains(&InputEvent::ReleaseAll)
                {
                    injector.release_all();
                } else {
                    injector.handle_protected(events, &displays, protection);
                }
            }
        }
        Ok(())
    }
}

#[cfg(test)]
#[path = "input_protection_tests.rs"]
mod input_protection_tests;
