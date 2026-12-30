use std::cell::Cell;
use std::sync::TryLockError;
use std::thread;
use std::time::{Duration, Instant};

use super::*;
use crate::host::lock_on_end_policy::owners::tests::source;
use crate::status::new_hub;

fn fixed(on: bool, reason: &str) -> Option<LockOnEndRule> {
    Some(LockOnEndRule::Fixed {
        on,
        reason: reason.into(),
    })
}

#[test]
fn registration_rereads_actual_under_guard_after_another_gate_saved() {
    let policy = LockOnEndPolicy::new();
    let (first, stale) = (new_hub(), new_hub());
    let actual = Cell::new(false);
    stale.send_modify(|status| status.host.lock_on_end = Some(actual.get()));
    policy.set(&first, || actual.get(), || actual.set(true));
    policy.wait_views();
    assert_eq!(first.borrow().host.lock_on_end, Some(true));
    assert_eq!(stale.borrow().host.lock_on_end, Some(false));

    let sampled = Cell::new(false);
    policy.register_with(&stale, || {
        assert!(matches!(policy.0.try_lock(), Err(TryLockError::WouldBlock)));
        sampled.set(true);
        actual.get()
    });
    assert!(sampled.get());
    policy.wait_views();
    assert_eq!(stale.borrow().host.lock_on_end, Some(true));
    let owner = source();
    policy.receive(&owner, &first, || (), || fixed(false, "B"));
    policy.wait_views();
    for hub in [&first, &stale] {
        assert_eq!(hub.borrow().host.lock_on_end_rule, fixed(false, "B"));
        assert_eq!(hub.borrow().host.lock_on_end, Some(true));
    }
}

// A synchronous watch write would deadlock this thread. Bound the entire
// scenario, including the call that must return before the read is dropped.
fn bounded(run: impl FnOnce() + Send + 'static) {
    let (done, result) = mpsc::channel();
    let worker = thread::spawn(move || {
        run();
        done.send(()).unwrap();
    });
    result.recv_timeout(Duration::from_secs(6)).unwrap();
    worker.join().unwrap();
}

#[test]
fn same_thread_reader_allows_retirement_inside_mixed_rule_receipt() {
    bounded(|| {
        let policy = LockOnEndPolicy::new();
        let (first, second) = (new_hub(), new_hub());
        let (a, b) = (source(), source());
        policy.register_with(&first, || true);
        policy.receive(&a, &first, || (), || fixed(true, "A"));
        policy.wait_views();
        let read = first.borrow();
        assert_eq!(read.host.lock_on_end_rule, fixed(true, "A"));
        policy.receive(&b, &second, || policy.release(&a), || fixed(false, "B"));
        assert_eq!(policy.owners().rule(), fixed(false, "B"));
        policy.set(&second, || true, || panic!("B must block the save"));

        let deadline = Instant::now() + Duration::from_secs(3);
        while second.borrow().host.lock_on_end_rule != fixed(false, "B") {
            assert!(Instant::now() < deadline, "second hub stalled behind first");
            thread::sleep(Duration::from_millis(1));
        }
        assert_eq!(second.borrow().host.lock_on_end, Some(true));
        drop(read);
        policy.wait_views();
        assert_eq!(first.borrow().host.lock_on_end_rule, fixed(false, "B"));
        assert_eq!(first.borrow().host.lock_on_end, Some(true));
    });
}

#[test]
fn delayed_release_cannot_overwrite_newer_restriction_or_lose_saved_actual() {
    bounded(|| {
        let policy = LockOnEndPolicy::new();
        let (first, second) = (new_hub(), new_hub());
        let (a, b) = (source(), source());
        let actual = Cell::new(false);
        policy.register_with(&first, || actual.get());
        policy.receive(&a, &first, || (), || fixed(true, "A"));
        policy.wait_views();
        let read = first.borrow();
        assert_eq!(read.host.lock_on_end, Some(false));
        policy.release(&a);
        policy.set(&second, || actual.get(), || actual.set(true));
        assert!(actual.get());
        policy.receive(&b, &second, || (), || Some(LockOnEndRule::Unavailable));
        drop(read);
        policy.wait_views();
        for hub in [&first, &second] {
            assert_eq!(
                hub.borrow().host.lock_on_end_rule,
                Some(LockOnEndRule::Unavailable)
            );
            assert_eq!(hub.borrow().host.lock_on_end, Some(true));
        }
        policy.release(&b);
        policy.wait_views();
        for hub in [&first, &second] {
            assert_eq!(hub.borrow().host.lock_on_end_rule, None);
            assert_eq!(hub.borrow().host.lock_on_end, Some(true));
        }
    });
}
