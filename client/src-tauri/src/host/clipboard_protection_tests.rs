use rete_proto::session::PrivacyState;

use super::*;
use crate::host::virtual_display::update_input_protection;

fn privacy(state: PrivacyState) -> Privacy {
    Privacy {
        state,
        detail: None,
        input_epoch: 0,
    }
}

#[test]
fn protected_clipboard_requires_confirmed_desktop_and_on_privacy() {
    let (sender, changes) = watch::channel(privacy(PrivacyState::Off));
    let protected = Permission::for_session(true, true, true);
    for state in [
        PrivacyState::Off,
        PrivacyState::Starting,
        PrivacyState::ScreenOnly,
        PrivacyState::Failed,
        PrivacyState::Unavailable,
        PrivacyState::NotAllowed,
        PrivacyState::Unknown(99),
    ] {
        sender.send_replace(privacy(state));
        assert!(protected.ticket(&changes).is_none(), "{state:?}");
    }
    sender.send_replace(privacy(PrivacyState::On));
    assert!(protected.ticket(&changes).unwrap().is_current());
    let pending = Permission::for_session(true, true, false);
    assert!(pending.ticket(&changes).is_none());
    assert!(!pending.retains(true, true));
    drop(sender);
    assert!(protected.ticket(&changes).is_none());
}

#[test]
fn skipped_loss_invalidates_old_clipboard_and_awaited_update() {
    let (sender, changes) = watch::channel(privacy(PrivacyState::On));
    let permission = Permission::for_session(true, true, true);
    let old = permission.ticket(&changes).unwrap();
    assert!(permission.retains(true, old.is_current()));
    assert!(!permission.retains(false, true));

    for state in [PrivacyState::ScreenOnly, PrivacyState::On] {
        sender.send_modify(|current| {
            update_input_protection(current, privacy(state));
        });
    }
    assert!(!permission.retains(true, old.is_current()));
    let fresh = permission.ticket(&changes).unwrap();
    assert!(permission.retains(true, fresh.is_current()));
    assert!(!permission.retains(true, old.is_current()));

    drop(sender);
    assert!(!permission.retains(true, fresh.is_current()));
}

#[test]
fn disabled_and_normal_modes_reject_stale_protected_instances() {
    let (_sender, changes) = watch::channel(privacy(PrivacyState::On));
    let protected = Permission::for_session(true, true, true);
    let prior = protected.ticket(&changes).unwrap();
    for required in [false, true] {
        let disabled = Permission::for_session(false, required, true);
        assert!(disabled.ticket(&changes).is_none());
        assert!(!disabled.retains(true, prior.is_current()));
        assert!(!disabled.retains(false, true));
    }
    let plain = Permission::for_session(true, false, false);
    assert!(plain.ticket(&changes).is_none());
    assert!(plain.retains(false, true));
    assert!(!plain.retains(true, prior.is_current()));
}

#[test]
fn queued_guard_expires_on_stop_even_while_privacy_stays_on() {
    let (_sender, changes) = watch::channel(privacy(PrivacyState::On));
    let permission = Permission::for_session(true, true, true);
    let owner = Arc::new(());
    let guard = super::super::protection_guard::clipboard_guard(
        &owner,
        permission.ticket(&changes).unwrap(),
    );
    assert!(guard());
    drop(owner);
    assert!(!guard());
    assert!(permission.ticket(&changes).unwrap().is_current());
    assert!(!guard());
}

#[test]
fn guarded_file_witness_rejects_skipped_off_and_closed_watch() {
    let (sender, changes) = watch::channel(privacy(PrivacyState::On));
    let permission = Permission::for_session(true, true, true);
    let owner = Arc::new(());
    let guard = || super::super::protection_guard::clipboard_guard(
        &owner,
        permission.ticket(&changes).unwrap(),
    );
    let original = guard();
    assert!(original());
    for state in [PrivacyState::Off, PrivacyState::On] {
        sender.send_modify(|current| {
            update_input_protection(current, privacy(state));
        });
    }
    let fresh = guard();
    assert!(fresh());
    assert!(!original());
    drop(sender);
    assert!(!fresh());
    assert!(!original());
}
