use std::sync::mpsc;
use std::time::Duration;

use rete_proto::session::InputEvent;
use rete_proto::session::PrivacyState;
use tokio::sync::watch;

use super::{
    MAX_QUEUED, Ordering, ProtectedInput, TEXT_PIECE, cost,
    tests::{Call, display, key, start, text},
};
use crate::host::virtual_display::{Privacy, update_input_protection};

#[cfg(target_os = "linux")]
#[path = "x11_release_lab.rs"]
mod x11_release_lab;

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

fn assert_cancel_with_cleanup_held(first: InputEvent, expected: InputEvent) {
    std::thread::scope(|scope| {
        let (mut worker, probe) = start();
        let displays = [display()];
        let (_sender, changes) = watch::channel(status(PrivacyState::On));
        let stamp = || Some(ProtectedInput::new(&changes, changes.borrow().input_epoch));
        let first_job = vec![first, text("trailing text in the first job")];
        let queued_job = vec![key("KeyB", true)];
        let queued_cost = cost(&first_job) + cost(&queued_job);
        assert!(queued_cost <= MAX_QUEUED);

        worker.handle_protected(first_job, &displays, stamp());
        assert_eq!(probe.next(), Call::Input(vec![expected]));
        worker.handle_protected(queued_job, &displays, stamp());
        assert_eq!(worker.shared.queued.load(Ordering::Acquire), queued_cost);

        let (cancelled, cancellation) = mpsc::channel();
        let (finish_cleanup, cleanup_held) = mpsc::channel::<()>();
        let owner = scope.spawn(move || {
            worker.cancel();
            worker.cancel();
            cancelled.send(()).unwrap();
            // Hold independent cleanup and keep the owner alive through worker exit.
            let _ = cleanup_held.recv();
            drop(worker);
        });

        cancellation
            .recv_timeout(Duration::from_secs(5))
            .expect("both cancel calls must return before the first injection finishes");
        probe.permit(1);
        assert_eq!(probe.next(), Call::ReleaseAll);
        assert!(probe.ended());

        finish_cleanup.send(()).unwrap();
        owner.join().unwrap();
    });
}

#[test]
fn repeated_cancel_releases_held_protected_key_before_owner_drops() {
    let held_key = key("ShiftLeft", true);
    assert_cancel_with_cleanup_held(held_key.clone(), held_key);
}

#[test]
fn repeated_cancel_stops_protected_text_after_first_piece_before_owner_drops() {
    let piece = "x".repeat(TEXT_PIECE);
    let long = format!("{piece}{}", "y".repeat(TEXT_PIECE));
    assert_cancel_with_cleanup_held(text(&long), text(&piece));
}
