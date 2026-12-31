use super::*;
use crate::host::virtual_display::update_input_protection;

fn privacy(state: PrivacyState) -> Privacy {
    Privacy { state, detail: None, input_epoch: 7 }
}

fn transition(sender: &watch::Sender<Privacy>, state: PrivacyState) {
    sender.send_modify(|old| {
        update_input_protection(old, privacy(state));
    });
}

#[test]
fn reader_samples_the_live_epoch_even_after_coalesced_loss() {
    let (sender, changes) = watch::channel(privacy(PrivacyState::Starting));
    let ready = Arc::new(AtomicBool::new(false));
    let read = reader(&ready, true, &changes);
    let plain = reader(&ready, false, &changes);
    for (view_only, devices) in [(true, 3), (false, 0)] {
        ready.store(Desktop::wayland_control(view_only, devices), Ordering::Release);
        assert_eq!(read(), MicProtection::NoControl);
        assert_eq!(plain(), MicProtection::NoControl);
    }
    ready.store(Desktop::wayland_control(false, 3), Ordering::Release);
    assert_eq!(plain(), MicProtection::Plain);
    drop(plain);
    assert_eq!(read(), MicProtection::Blocked);
    transition(&sender, PrivacyState::On);
    assert_eq!(read(), MicProtection::Protected(7));
    transition(&sender, PrivacyState::ScreenOnly);
    transition(&sender, PrivacyState::On);
    assert_eq!(read(), MicProtection::Protected(8));
    assert!(changes.has_changed().unwrap());
    transition(&sender, PrivacyState::Failed);
    assert_eq!(read(), MicProtection::Blocked);
    drop(read);
    assert_eq!(sender.receiver_count(), 1);
}

#[test]
fn reader_rejects_closed_watch_even_with_unseen_on() {
    let (sender, changes) = watch::channel(privacy(PrivacyState::Off));
    let ready = Arc::new(AtomicBool::new(true));
    let read = reader(&ready, true, &changes);
    drop(changes);
    transition(&sender, PrivacyState::On);
    drop(sender);
    assert_eq!(read(), MicProtection::Blocked);
}

#[test]
fn admission_requires_an_open_watch_with_on_and_preserves_opt_out() {
    for state in [
        PrivacyState::Off, PrivacyState::Starting, PrivacyState::ScreenOnly,
        PrivacyState::Failed, PrivacyState::Unavailable, PrivacyState::NotAllowed,
        PrivacyState::Unknown(99), PrivacyState::On,
    ] {
        let (sender, changes) = watch::channel(privacy(state));
        let (authority, ticket) = admission(true, &changes);
        let on = state == PrivacyState::On;
        assert_eq!(ticket.is_some(), on);
        assert_eq!(authority, if on { MicProtection::Protected(7) } else { MicProtection::Blocked });
        drop(sender);
        assert_eq!(admission(true, &changes).0, MicProtection::Blocked);
        assert_eq!(admission(false, &changes).0, MicProtection::Plain);
    }
}

#[test]
fn coalesced_loss_and_watch_close_permanently_reject_retired_tickets() {
    let (sender, changes) = watch::channel(privacy(PrivacyState::On));
    let first = ProtectedMic::new(7, admission(true, &changes).1.unwrap());
    assert!((first.guard)());

    transition(&sender, PrivacyState::ScreenOnly);
    transition(&sender, PrivacyState::On);
    assert!(!(first.guard)());

    let (authority, ticket) = admission(true, &changes);
    assert_eq!(authority, MicProtection::Protected(8));
    let next = ProtectedMic::new(8, ticket.unwrap());
    assert!((next.guard)());
    drop(sender);
    assert!(!(next.guard)());
    assert!(!(first.guard)());
}

#[cfg(feature = "test-no-mic")]
#[tokio::test]
async fn protected_retry_and_release_fence_the_old_packet_input() {
    let (sender, changes) = watch::channel(privacy(PrivacyState::On));
    let mut mic = Mic {
        input: Arc::default(),
        wanted: true,
        protection: Some(ProtectedMic::new(7, admission(true, &changes).1.unwrap())),
        ready: Arc::new(AtomicBool::new(true)),
        revoked: false,
        lease: None,
        open_failure: None,
        sent: None,
        owner: mic::owner_changed(),
        tick: tokio::time::interval(std::time::Duration::from_secs(1)),
        _session: mic::MicSession::new(42),
    };
    let old_input = mic.input.clone();
    let old_guard = mic.protection.as_ref().unwrap().guard.clone();
    assert!(matches!(mic.open(42), Err(MicState::Unsupported)));

    transition(&sender, PrivacyState::Off);
    assert!(matches!(mic.open(42), Err(MicState::Failed)));
    mic.release();
    transition(&sender, PrivacyState::On);
    assert!(!mic.wanted);
    assert!(mic.lease.is_none() && mic.protection.is_none());
    assert!(!Arc::ptr_eq(&old_input, &mic.input));
    assert!(!old_guard());

    mic.protection = Some(ProtectedMic::new(8, admission(true, &changes).1.unwrap()));
    let current_guard = mic.protection.as_ref().unwrap().guard.clone();
    let read = reader(&mic.ready, true, &changes);
    assert_eq!(read(), MicProtection::Protected(8));
    assert!(current_guard());
    mic.set_control(false);
    assert_eq!(read(), MicProtection::NoControl);
    assert!(!current_guard());
    assert_eq!(admission(true, &changes).0, MicProtection::Protected(8));
}
