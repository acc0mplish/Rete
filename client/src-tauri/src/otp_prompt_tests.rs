use super::*;
use std::sync::{TryLockError, mpsc};
use tokio::sync::oneshot;

#[tokio::test]
async fn revoke_or_expiry_during_preflight_prevents_start() {
    static VERIFYING: AtomicBool = AtomicBool::new(false);
    let now = Instant::now();
    for cancel in [true, false] {
        let owner = Arc::new(Owner::default());
        let elapsed = Arc::new(AtomicU64::new(0));
        let seconds = elapsed.clone();
        let clock = move || now + Duration::from_secs(seconds.load(Ordering::Acquire));
        assert!(owner.prepare(id(FIRST), ONE_SECOND, &clock));

        let started = Arc::new(AtomicBool::new(false));
        let marker = started.clone();
        let (ready, prepared) = oneshot::channel();
        let (resume, paused) = mpsc::channel();
        let mut pending = Box::pin(owner.verify(
            "main",
            "main",
            Some(id(FIRST)),
            &VERIFYING,
            clock,
            move || {
                ready.send(()).unwrap();
                paused.recv().unwrap();
                Some(move || {
                    marker.store(true, Ordering::Release);
                    move || Some(now)
                })
            },
        ));
        assert!(
            pending
                .as_mut()
                .poll(&mut Context::from_waker(Waker::noop()))
                .is_pending()
        );
        prepared.await.unwrap();
        assert!(owner.0.try_lock().is_ok());
        if cancel {
            assert!(owner.revoke(|| now));
        } else {
            elapsed.store(ATTEMPT_WINDOW.as_secs(), Ordering::Release);
        }
        resume.send(()).unwrap();
        assert!(!pending.await);
        assert!(!started.load(Ordering::Acquire));
    }
}

#[tokio::test]
async fn start_excludes_cancel_but_wait_allows_revoke_and_rejects_late_success() {
    static VERIFYING: AtomicBool = AtomicBool::new(false);
    let owner = Arc::new(Owner::default());
    let now = Instant::now();
    let clock = move || now;
    assert!(owner.prepare(id(FIRST), ONE_SECOND, clock));

    let (starting, at_start) = oneshot::channel();
    let (commit, proceed) = mpsc::channel();
    let (waiting, entered) = oneshot::channel();
    let (release, blocked) = mpsc::channel();
    let mut pending = Box::pin(owner.verify(
        "main",
        "main",
        Some(id(FIRST)),
        &VERIFYING,
        clock,
        move || {
            Some(move || {
                starting.send(()).unwrap();
                proceed.recv().unwrap();
                move || {
                    waiting.send(()).unwrap();
                    blocked.recv().unwrap();
                    Some(now)
                }
            })
        },
    ));
    assert!(
        pending
            .as_mut()
            .poll(&mut Context::from_waker(Waker::noop()))
            .is_pending()
    );
    at_start.await.unwrap();
    // Probe from the cancelling thread while the synthetic native start is paused.
    assert!(matches!(owner.0.try_lock(), Err(TryLockError::WouldBlock)));
    commit.send(()).unwrap();
    entered.await.unwrap();
    assert!(owner.0.try_lock().is_ok());
    assert!(owner.revoke(clock));
    assert!(VERIFYING.load(Ordering::Acquire));
    release.send(()).unwrap();
    assert!(!pending.await);
    assert!(!owner.is_unlocked(now));
    assert!(!VERIFYING.load(Ordering::Acquire));
}

#[tokio::test]
async fn two_seconds_after_reply_cannot_restart_one_second_grant() {
    static VERIFYING: AtomicBool = AtomicBool::new(false);
    let owner = Arc::new(Owner::default());
    let start = Instant::now();
    let elapsed = Arc::new(AtomicU64::new(0));
    let seconds = elapsed.clone();
    let clock = move || start + Duration::from_secs(seconds.load(Ordering::Acquire));
    assert!(owner.prepare(id(FIRST), ONE_SECOND, &clock));

    let reply_clock = clock.clone();
    let unlocked = verify(&owner, &VERIFYING, id(FIRST), clock.clone(), move || {
        elapsed.store(5, Ordering::Release);
        let reply = reply_clock();
        // Simulate delayed semaphore wake or ticket release before wait returns.
        elapsed.store(7, Ordering::Release);
        Some(reply)
    })
    .await;
    assert_eq!(clock(), start + Duration::from_secs(7));
    assert!(!unlocked);
    assert!(!owner.is_unlocked(clock()));
}

#[tokio::test]
async fn reply_outside_prompt_interval_cannot_unlock() {
    static VERIFYING: AtomicBool = AtomicBool::new(false);
    let prepared = Instant::now();
    let started = prepared + Duration::from_millis(500);
    for reply in [prepared, started + ONE_SECOND] {
        let owner = Arc::new(Owner::default());
        assert!(owner.prepare(id(FIRST), ONE_SECOND, || prepared));
        let clock = move || started;
        assert!(!verify(&owner, &VERIFYING, id(FIRST), clock, move || Some(reply)).await);
        assert!(!owner.is_unlocked(started));
    }
}
