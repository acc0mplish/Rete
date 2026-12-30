use super::*;
use super::super::{PrivacyPolicy, PrivacyState, ProtectedInput};
use std::sync::{Condvar, Mutex};
use tokio::sync::watch;

fn protected() -> Hub {
    let mut w = Wanted {
        running: true,
        usable: true,
        policy: PrivacyPolicy::Manual,
        #[cfg(not(windows))]
        curtain: true,
        ..Wanted::default()
    };
    w.sessions.insert(1);
    w.holders.insert(1);
    w.begin_privacy_cycle();
    let cycle = w.privacy_cycle;
    w.confirm_protection(cycle, true);
    Hub {
        privacy: watch::Sender::new(input_protection::status(&w, Instant::now(), true)),
        wants: Mutex::new(w),
        wake: Condvar::new(),
        displays: watch::Sender::new(0),
    }
}

// Supply capability without probing a platform or starting a manager.
fn publish_available(hub: &Hub, w: &Wanted) {
    let next = input_protection::status(w, Instant::now(), true);
    hub.privacy.send_if_modified(|old| input_protection::update(old, next));
}

#[test]
fn quick_reenable_rejects_previous_completion_and_queued_input() {
    let hub = protected();
    let changes = hub.privacy.subscribe();
    let queued = ProtectedInput::new(&changes, 0);
    assert!(queued.is_current());
    let mut w = hub.wants.lock().unwrap();
    let old = w.privacy_cycle;
    w.set_privacy(1, false, Instant::now());
    publish_available(&hub, &w);
    #[cfg(any(windows, target_os = "macos"))]
    w.set_privacy(1, true, Instant::now());
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        w.begin_privacy_cycle();
        w.holders.insert(1);
    }
    w.confirm_protection(old, true);
    publish_available(&hub, &w);
    assert_eq!(changes.borrow().state, PrivacyState::Starting);
    let current = w.privacy_cycle;
    w.confirm_protection(current, true);
    publish_available(&hub, &w);
    assert!(!queued.is_current());
    assert!(ProtectedInput::new(&changes, 1).is_current());
}

struct Cleanup<'a>(&'a Hub, ProtectedInput);

impl Drop for Cleanup<'_> {
    fn drop(&mut self) {
        let w = self.0.wants.try_lock().expect("cleanup must run unlocked");
        assert!(!w.on);
        assert!(!self.1.is_current());
        assert_eq!(self.0.privacy.borrow().input_epoch, 1);
    }
}

#[test]
fn protection_loss_fences_input_before_release_and_after_recovery() {
    let hub = protected();
    let changes = hub.privacy.subscribe();
    let mut resource = Some(Cleanup(&hub, ProtectedInput::new(&changes, 0)));
    let old = hub.wants.lock().unwrap().privacy_cycle;
    hub.release_protection(&mut resource);
    assert!(resource.is_none());
    let mut w = hub.wants.lock().unwrap();
    w.confirm_protection(old, true);
    assert!(!w.on);
    let cycle = w.privacy_cycle;
    w.confirm_protection(cycle, true);
    publish_available(&hub, &w);
    assert!(!ProtectedInput::new(&changes, 0).is_current());
    assert!(ProtectedInput::new(&changes, 1).is_current());
}

#[test]
fn shutdown_revokes_before_manager_returns_or_cleanup_begins() {
    let hub = protected();
    let queued = ProtectedInput::new(&hub.privacy.subscribe(), 0);
    {
        let mut w = hub.wants.lock().unwrap();
        let old = w.privacy_cycle;
        hub.stop_privacy(&mut w);
        assert!(w.running && w.stopping);
        assert!(!queued.is_current());
        w.confirm_protection(old, true);
        assert!(!w.on);
        publish_available(&hub, &w);
        assert!(!queued.is_current());
    }
    hub.release_protection(&mut Some(Cleanup(&hub, queued)));
}
