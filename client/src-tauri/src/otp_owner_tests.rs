use super::*;
use std::future::Future;
use std::sync::atomic::{AtomicU64, Ordering};
use std::task::{Context, Waker};

const ONE_SECOND: Duration = Duration::from_secs(1);
const FIRST: &str = "00000000-0000-4000-8000-000000000001";
const SECOND: &str = "00000000-0000-4000-a000-000000000002";
const THIRD: &str = "00000000-0000-4000-b000-000000000003";

async fn verify(
    owner: &Arc<Owner>,
    flag: &'static AtomicBool,
    request: RequestId,
    clock: impl Fn() -> Instant + Clone + Send + 'static,
    check: impl FnOnce() -> Option<Instant> + Send + 'static,
) -> bool {
    owner
        .verify("main", "main", Some(request), flag, clock, move || {
            Some(|| check)
        })
        .await
}

fn id(value: &str) -> RequestId {
    RequestId::parse(value).unwrap()
}

#[tokio::test]
async fn revoke_before_first_poll_cannot_start_or_consume_the_next_reservation() {
    static VERIFYING: AtomicBool = AtomicBool::new(false);
    let owner = Arc::new(Owner::default());
    let now = Instant::now();
    let clock = move || now;
    let unexpected = || -> Option<Instant> { panic!("unexpected owner check") };
    assert!(owner.prepare(id(FIRST), ONE_SECOND, clock));
    let unpolled = verify(&owner, &VERIFYING, id(FIRST), clock, unexpected);
    assert!(owner.revoke(clock));
    assert!(!owner.prepare(id(FIRST), ONE_SECOND, clock));
    assert!(owner.prepare(id(SECOND), ONE_SECOND, clock));
    assert!(!unpolled.await);
    for (webview, window, request) in [
        ("other", "main", Some(id(SECOND))),
        ("main", "other", Some(id(SECOND))),
        ("main", "main", None),
        ("main", "main", Some(id(THIRD))),
    ] {
        assert!(
            !owner
                .verify(webview, window, request, &VERIFYING, clock, move || Some(
                    move || unexpected
                ))
                .await
        );
    }
    assert!(verify(&owner, &VERIFYING, id(SECOND), clock, move || Some(now)).await);
    assert!(!verify(&owner, &VERIFYING, id(SECOND), clock, unexpected).await);
    assert!(owner.is_unlocked(now));
    assert!(owner.revoke(clock));
    assert!(!owner.is_unlocked(now));
}

#[tokio::test]
async fn reservation_expires_from_prepare_and_rejects_clock_rollback_before_prompt() {
    static VERIFYING: AtomicBool = AtomicBool::new(false);
    let now = Instant::now();
    let owner = Arc::new(Owner::default());
    for (request, prepared_at, verify_at) in [
        (id(FIRST), now, now + ATTEMPT_WINDOW),
        (id(SECOND), now + ATTEMPT_WINDOW, now),
    ] {
        assert!(owner.prepare(request, ONE_SECOND, || prepared_at));
        assert!(
            !verify(
                &owner,
                &VERIFYING,
                request,
                move || verify_at,
                || panic!("unexpected owner check")
            )
            .await
        );
        assert!(!owner.is_unlocked(now + ATTEMPT_WINDOW));
    }
}

#[tokio::test]
async fn one_second_grant_starts_after_five_second_check() {
    static VERIFYING: AtomicBool = AtomicBool::new(false);
    let owner = Arc::new(Owner::default());
    let now = Instant::now();
    let seconds = Arc::new(AtomicU64::new(0));
    let worker_seconds = Arc::clone(&seconds);
    let clock = move || now + Duration::from_secs(seconds.load(Ordering::Relaxed));
    assert!(owner.prepare(id(FIRST), ONE_SECOND, &clock));
    assert!(
        verify(&owner, &VERIFYING, id(FIRST), clock, move || {
            worker_seconds.store(5, Ordering::Relaxed);
            Some(now + Duration::from_secs(5))
        })
        .await
    );
    assert!(owner.is_unlocked(now + Duration::from_secs(5)));
    assert!(!owner.is_unlocked(now + Duration::from_secs(6)));
    assert!(!owner.is_unlocked(now + Duration::from_secs(5)));
}

#[tokio::test]
async fn denial_panic_and_completion_after_expiry_cannot_grant() {
    static VERIFYING: AtomicBool = AtomicBool::new(false);
    let owner = Arc::new(Owner::default());
    let now = Instant::now();
    for (request, check) in [
        (id(FIRST), (|| None) as fn() -> Option<Instant>),
        (id(SECOND), || panic!("synthetic")),
    ] {
        assert!(owner.prepare(request, ONE_SECOND, || now));
        assert!(!verify(&owner, &VERIFYING, request, move || now, check).await);
        assert!(!owner.is_unlocked(now));
    }
    let attempt = id(THIRD);
    assert!(owner.prepare(attempt, ONE_SECOND, || now));
    let waiting = owner.consume(attempt, || now).unwrap();
    assert!(!owner.finish(&waiting.attempt, now + ATTEMPT_WINDOW, || now
        + ATTEMPT_WINDOW));
    assert!(!owner.is_unlocked(now + ATTEMPT_WINDOW));
}

#[tokio::test]
async fn cancelled_future_leaves_native_check_exclusive_until_worker_exits() {
    static VERIFYING: AtomicBool = AtomicBool::new(false);
    let owner = Arc::new(Owner::default());
    let now = Instant::now();
    let clock = move || now;
    assert!(owner.prepare(id(FIRST), ONE_SECOND, clock));
    let (started, started_wait) = tokio::sync::oneshot::channel();
    let (release, release_wait) = std::sync::mpsc::channel();
    let mut pending = Box::pin(verify(&owner, &VERIFYING, id(FIRST), clock, move || {
        let _ = started.send(());
        release_wait.recv().ok().map(|_| now)
    }));
    assert!(
        pending
            .as_mut()
            .poll(&mut Context::from_waker(Waker::noop()))
            .is_pending()
    );
    started_wait.await.unwrap();
    drop(pending);
    assert!(!owner.is_unlocked(now));
    assert!(owner.prepare(id(SECOND), ONE_SECOND, clock));
    assert!(
        !verify(&owner, &VERIFYING, id(SECOND), clock, || panic!(
            "duplicate native check"
        ))
        .await
    );
    release.send(()).unwrap();
    tokio::time::timeout(Duration::from_secs(5), async {
        while VERIFYING.load(Ordering::Acquire) {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    assert!(!owner.is_unlocked(now));
    assert!(
        !verify(&owner, &VERIFYING, id(SECOND), clock, || panic!(
            "duplicate reservation"
        ))
        .await
    );
    assert!(owner.prepare(id(THIRD), ONE_SECOND, clock));
    assert!(verify(&owner, &VERIFYING, id(THIRD), clock, move || Some(now)).await);
}

#[test]
fn stale_success_and_waiter_drop_cannot_change_the_current_generation() {
    let now = Instant::now();
    let owner = Owner::default();
    assert!(owner.prepare(id(FIRST), ONE_SECOND, || now));
    let old = owner.consume(id(FIRST), || now).unwrap();
    assert!(owner.revoke(|| now));
    assert!(owner.prepare(id(SECOND), ONE_SECOND, || now));
    let current = owner.consume(id(SECOND), || now).unwrap();
    assert!(!owner.finish(&old.attempt, now, || now));
    assert!(owner.finish(&current.attempt, now, || now));
    drop(old);
    drop(current);
    assert!(owner.is_unlocked(now));
    assert!(owner.prepare(id(THIRD), ONE_SECOND, || now));
    assert!(!owner.is_unlocked(now));
}

#[path = "otp_prompt_tests.rs"]
mod prompt;
