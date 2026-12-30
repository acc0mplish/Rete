use rete_proto::session::PrivacyState;
use tokio::sync::watch;

use super::{
    ProtectedInput, TEXT_PIECE,
    tests::{Call, display, key, start, text},
};
use crate::host::virtual_display::{Privacy, update_input_protection};

fn status(state: PrivacyState) -> Privacy {
    Privacy {
        state,
        detail: None,
        input_epoch: 0,
    }
}

#[test]
fn loss_and_restore_reject_both_delayed_batch_and_remaining_text() {
    let (mut worker, probe) = start();
    let displays = [display()];
    let (sender, changes) = watch::channel(status(PrivacyState::On));
    let stamp = || Some(ProtectedInput::new(&changes, changes.borrow().input_epoch));
    let piece = "x".repeat(TEXT_PIECE);
    worker.handle_protected(vec![text(&piece.repeat(2))], &displays, stamp());
    assert_eq!(probe.next(), Call::Input(vec![text(&piece)]));
    worker.handle_protected(vec![key("KeyA", true)], &displays, stamp());

    sender.send_modify(|old| {
        update_input_protection(old, status(PrivacyState::ScreenOnly));
    });
    sender.send_modify(|old| {
        update_input_protection(old, status(PrivacyState::On));
    });
    worker.handle_protected(vec![key("KeyB", true)], &displays, stamp());
    probe.permit(1);

    assert_eq!(probe.next(), Call::ReleaseAll);
    assert_eq!(probe.next(), Call::ReleaseAll);
    assert_eq!(probe.next(), Call::Input(vec![key("KeyB", true)]));
    worker.cancel();
    probe.permit(1);
    assert_eq!(probe.next(), Call::ReleaseAll);
    assert!(probe.ended());
}

#[test]
fn release_runs_while_protection_is_off() {
    let (mut worker, probe) = start();
    let (sender, changes) = watch::channel(status(PrivacyState::On));
    worker.handle_protected(
        vec![key("ShiftLeft", true)],
        &[display()],
        Some(ProtectedInput::new(&changes, 0)),
    );
    assert_eq!(probe.next(), Call::Input(vec![key("ShiftLeft", true)]));
    sender.send_modify(|old| {
        update_input_protection(old, status(PrivacyState::Off));
    });
    worker.release_all();
    probe.permit(1);
    assert_eq!(probe.next(), Call::ReleaseAll);
    worker.cancel();
    assert_eq!(probe.next(), Call::ReleaseAll);
    assert!(probe.ended());
}
