use super::{Instant, Privacy, PrivacyPolicy, PrivacyState, Wanted};

#[cfg(any(windows, test))]
#[path = "protection_transition.rs"]
pub(super) mod protection_transition;

pub(super) fn privacy_status(w: &Wanted, now: Instant) -> Privacy {
    status(w, now, w.privacy_possible(now))
}

pub(super) fn status(w: &Wanted, now: Instant, possible: bool) -> Privacy {
    let (state, detail) = if w.policy == PrivacyPolicy::Disabled {
        (PrivacyState::NotAllowed, None)
    } else if !possible {
        (PrivacyState::Unavailable, w.failed.clone())
    } else if w.privacy(now) {
        let state = match w.on && !w.stopping {
            false => PrivacyState::Starting,
            #[cfg(windows)]
            true if w.active_saver && w.screen_only => PrivacyState::ScreenOnly,
            true => PrivacyState::On,
        };
        (state, None)
    } else if let Some(d) = &w.failed {
        (PrivacyState::Failed, Some(d.clone()))
    } else {
        (PrivacyState::Off, None)
    };
    Privacy {
        state,
        detail,
        input_epoch: 0,
    }
}

// Publish status and its freshness fence together, even when a receiver skips updates.
pub(in crate::host) fn update(old: &mut Privacy, mut next: Privacy) -> bool {
    next.input_epoch = old.input_epoch;
    if old.state == PrivacyState::On && next.state != PrivacyState::On {
        next.input_epoch = next.input_epoch.wrapping_add(1);
    }
    let changed = *old != next;
    *old = next;
    changed
}

pub(in crate::host) struct ProtectedInput {
    changes: tokio::sync::watch::Receiver<Privacy>,
    epoch: u64,
}

impl ProtectedInput {
    pub(in crate::host) fn new(
        changes: &tokio::sync::watch::Receiver<Privacy>,
        epoch: u64,
    ) -> Self {
        Self {
            changes: changes.clone(),
            epoch,
        }
    }

    pub(in crate::host) fn is_current(&self) -> bool {
        if self.changes.has_changed().is_err() {
            return false;
        }
        let state = self.changes.borrow();
        state.state == PrivacyState::On && state.input_epoch == self.epoch
    }
}
