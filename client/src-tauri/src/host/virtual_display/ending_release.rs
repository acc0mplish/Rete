use super::{HUB, Wanted, ending, publish};

impl Wanted {
    pub(super) fn depart_lease(
        &mut self,
        owner: super::restore_guard::Owner,
        now: super::Instant,
        begin_linger: impl FnOnce(),
    ) -> Option<bool> {
        let held = self.holders.contains(&owner.session);
        let notify = self.depart(owner, now)?;
        if held && self.holders.is_empty() {
            begin_linger();
        }
        Some(notify)
    }
}

pub(in crate::host) fn release_privacy(pending: ending::Release<'_>) {
    let mut w = HUB.wants.lock().unwrap();
    if clear_linger(&mut w, pending) {
        tracing::info!("privacy mode ends with the remote control");
        publish(&w);
        w.poke();
    }
}

fn clear_linger(w: &mut Wanted, pending: ending::Release<'_>) -> bool {
    // Match confirm_desktop's lock order. Release ending state before publishing.
    let Some((_current, _waiting)) = pending.guard() else {
        return false;
    };
    #[cfg(windows)]
    if !_waiting && w.controls.desktops.is_empty() {
        w.controls.reset_desktop();
        w.poke();
    }
    w.holders.is_empty() && w.linger.take().is_some()
}

#[cfg(test)]
fn manual_display() -> Wanted {
    Wanted {
        policy: super::PrivacyPolicy::Manual,
        running: true,
        usable: true,
        #[cfg(not(windows))]
        curtain: true,
        ..Default::default()
    }
}

#[cfg(test)]
pub(in crate::host) fn check_unprotected<'a>(
    desktop: bool,
    begin_linger: impl FnOnce(),
    end_then_join: impl FnOnce() -> ending::Release<'a>,
    leave: Option<impl FnOnce()>,
) {
    let mut w = manual_display();
    let now = super::Instant::now();
    let old = w.join_session(1);
    w.holders.insert(1);
    w.depart_lease(old, now, begin_linger).unwrap();
    assert!(w.linger.is_some());
    let pending = end_then_join();
    let new = w.join_session(2);
    if desktop {
        w.confirm_desktop_privacy(2, true, false, now);
    }
    assert!(w.holders.is_empty());
    let connected = leave.is_none();
    if let Some(leave) = leave {
        w.depart_lease(new, now, || panic!("unprotected departure"))
            .unwrap();
        leave();
    }
    assert!(clear_linger(&mut w, pending));
    assert!(w.linger.is_none());
    assert_eq!(w.sessions.contains(&2), connected);
}

#[cfg(test)]
pub(in crate::host) fn check_reconnect(
    pending: ending::Release<'_>,
    join: impl FnOnce() -> bool,
    begin_linger: impl FnOnce(),
    disconnect: impl FnOnce(),
) {
    use super::{HAS_PRIVACY, Instant, Mutex, PRIVACY_HOLD_MAX};

    let display = Mutex::new(manual_display());
    let now = Instant::now();
    {
        let mut w = display.lock().unwrap();
        let owner = w.join_session(2);
        let first = join();
        if HAS_PRIVACY {
            w.confirm_desktop_privacy(2, first, true, now);
        } else {
            w.holders.insert(2);
        }
        assert!(w.holders.contains(&2));
        assert!(!clear_linger(&mut w, pending));
        assert!(w.holders.contains(&2));
        w.depart_lease(owner, now, begin_linger).unwrap();
        assert!(!clear_linger(&mut w, pending));
    }
    disconnect();

    let mut w = display.lock().unwrap();
    assert!(w.holders.is_empty());
    assert_eq!(w.linger, Some(now + PRIVACY_HOLD_MAX));
    assert!(!clear_linger(&mut w, pending));
    assert_eq!(w.linger, Some(now + PRIVACY_HOLD_MAX));
}
