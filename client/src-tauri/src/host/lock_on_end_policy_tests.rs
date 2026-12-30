use std::cell::Cell;
use std::sync::{Arc, TryLockError, mpsc};
use std::thread;
use std::time::{Duration, Instant};

use tokio::sync::watch;

use super::*;
use crate::status::AppStatus;

impl LockOnEndPolicy {
    pub(super) fn wait_views(&self) {
        let deadline = Instant::now() + Duration::from_secs(3);
        while !self.owners().idle() {
            assert!(Instant::now() < deadline, "pending watch publication");
            thread::sleep(Duration::from_millis(1));
        }
    }
}

fn hub() -> StatusHub {
    Arc::new(watch::Sender::new(AppStatus::default()))
}

fn fixed() -> LockOnEndRule {
    LockOnEndRule::Fixed {
        on: true,
        reason: "Synthetic policy".to_owned(),
    }
}

#[test]
fn rejected_intake_preserves_rule_until_an_accepted_clear() {
    let policy = LockOnEndPolicy::new();
    let source = super::owners::tests::source();
    let hub = hub();
    hub.send_modify(|status| status.host.lock_on_end = Some(false));
    policy.receive(&source, &hub, || true, || Some(fixed()));
    policy.wait_views();
    assert_eq!(hub.borrow().host.lock_on_end_rule, Some(fixed()));
    assert_eq!(hub.borrow().host.lock_on_end, Some(false));

    assert!(!policy.receive(&source, &hub, || false, || Some(fixed())));
    policy.set(&hub, || false, || panic!("must not save"));
    policy.wait_views();
    assert_eq!(hub.borrow().host.lock_on_end_rule, Some(fixed()));
    assert_eq!(hub.borrow().host.lock_on_end, Some(false));

    policy.receive(&source, &hub, || true, || None);
    let actual = Cell::new(false);
    policy.set(&hub, || actual.get(), || actual.set(true));
    policy.wait_views();
    assert_eq!(hub.borrow().host.lock_on_end_rule, None);
    assert_eq!(hub.borrow().host.lock_on_end, Some(true));
}

#[test]
fn conflict_and_unavailable_block_saves_across_hubs() {
    let policy = LockOnEndPolicy::new();
    let source = super::owners::tests::source();
    let intake_hub = hub();
    let settings_hub = hub();
    for rule in [LockOnEndRule::Conflict, LockOnEndRule::Unavailable] {
        policy.receive(&source, &intake_hub, || true, || Some(rule.clone()));
        policy.set(&settings_hub, || true, || panic!("must not save"));
        policy.wait_views();
        assert_eq!(intake_hub.borrow().host.lock_on_end_rule, Some(rule));
        assert_eq!(settings_hub.borrow().host.lock_on_end, Some(true));
    }
}

#[test]
fn intake_holds_guard_through_derivation_and_blocks_waiting_save() {
    let policy = LockOnEndPolicy::new();
    let source = super::owners::tests::source();
    let hub = hub();
    let (deriving, started) = mpsc::channel();
    let (release, resume) = mpsc::channel();
    thread::scope(|scope| {
        let policy = &policy;
        let source = &source;
        let hub = &hub;
        scope.spawn(move || {
            policy.receive(
                source,
                hub,
                || true,
                || {
                    deriving.send(()).unwrap();
                    resume.recv().unwrap();
                    Some(fixed())
                },
            );
        });
        started.recv().unwrap();
        let held = matches!(policy.0.try_lock(), Err(TryLockError::WouldBlock));
        let save = scope.spawn(move || policy.set(hub, || false, || panic!("must not save")));
        release.send(()).unwrap();
        save.join().unwrap();
        assert!(held);
    });
    policy.wait_views();
    assert_eq!(hub.borrow().host.lock_on_end_rule, Some(fixed()));
    assert_eq!(hub.borrow().host.lock_on_end, Some(false));
}

#[test]
fn save_holds_guard_through_actual_read_before_intake() {
    let policy = LockOnEndPolicy::new();
    let source = super::owners::tests::source();
    let hub = hub();
    let read_done = std::sync::atomic::AtomicBool::new(false);
    let (reading, started) = mpsc::channel();
    let (release, resume) = mpsc::channel();
    thread::scope(|scope| {
        let policy = &policy;
        let source = &source;
        let hub = &hub;
        let read_done = &read_done;
        scope.spawn(move || {
            let actual = Cell::new(false);
            policy.set(
                hub,
                || {
                    reading.send(()).unwrap();
                    resume.recv().unwrap();
                    assert!(actual.get());
                    read_done.store(true, std::sync::atomic::Ordering::Release);
                    actual.get()
                },
                || actual.set(true),
            );
        });
        started.recv().unwrap();
        let held = matches!(policy.0.try_lock(), Err(TryLockError::WouldBlock));
        let intake = scope.spawn(move || {
            policy.receive(
                source,
                hub,
                || {
                    assert!(read_done.load(std::sync::atomic::Ordering::Acquire));
                    true
                },
                || Some(fixed()),
            );
        });
        release.send(()).unwrap();
        intake.join().unwrap();
        assert!(held);
    });
    policy.wait_views();
    assert_eq!(hub.borrow().host.lock_on_end_rule, Some(fixed()));
    assert_eq!(hub.borrow().host.lock_on_end, Some(true));
}

#[test]
fn poisoned_guard_blocks_saves_and_cannot_be_cleared_by_receipt() {
    let policy = LockOnEndPolicy::new();
    let source = super::owners::tests::source();
    let hub = hub();
    assert!(
        thread::scope(|scope| {
            scope
                .spawn(|| {
                    let _guard = policy.0.lock().unwrap();
                    panic!("synthetic poison");
                })
                .join()
        })
        .is_err()
    );

    policy.set(&hub, || false, || panic!("must not save"));
    policy.wait_views();
    assert_eq!(
        hub.borrow().host.lock_on_end_rule,
        Some(LockOnEndRule::Unavailable)
    );
    policy.receive(&source, &hub, || true, || None);
    policy.wait_views();
    assert_eq!(
        hub.borrow().host.lock_on_end_rule,
        Some(LockOnEndRule::Unavailable)
    );
    assert_eq!(hub.borrow().host.lock_on_end, Some(false));
}
