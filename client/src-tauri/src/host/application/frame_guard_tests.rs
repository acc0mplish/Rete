use super::{FrameDecision, FrameGuard};
use std::sync::Barrier;
use std::thread;

#[test]
fn minimized_during_copy_skips_publication_until_a_fresh_copy() {
    let target = FrameGuard::default();
    assert_eq!(target.after_copy(true), FrameDecision::Pause);
    assert!(!target.ready());
    assert_eq!(target.after_copy(false), FrameDecision::Publish);
    assert!(target.ready());
    assert_eq!(target.after_copy(true), FrameDecision::Pause);
    assert_eq!(target.after_copy(false), FrameDecision::Publish);
}

#[test]
fn retirement_or_failure_overrides_minimize_and_restore() {
    let retired = FrameGuard::default();
    let failed = FrameGuard::default();
    retired.retire();
    failed.fail();
    for target in [retired, failed] {
        assert_eq!(target.after_copy(true), FrameDecision::Stop);
        assert_eq!(target.after_copy(false), FrameDecision::Stop);
        assert!(!target.ready());
    }
}

#[test]
fn closure_during_copy_rejects_a_stale_available_observation() {
    let target = FrameGuard::default();
    let available_before_closure = true;
    target.retire();

    assert!(target.retired());
    assert!(!target.commit(available_before_closure));
    assert!(!target.ready());
}

#[test]
fn lock_during_copy_rejects_the_frame_and_retirement_survives_unlock() {
    let target = FrameGuard::default();
    assert!(!target.commit(false));
    assert!(!target.ready());

    // The desktop state check retires the selection when it observes a lock.
    target.retire();
    assert!(!target.commit(true));
    assert!(!target.ready());
}

#[test]
fn failure_during_copy_blocks_commit_and_failure_after_commit_masks_readiness() {
    let during_copy = FrameGuard::default();
    during_copy.fail();
    assert!(during_copy.failed());
    assert!(!during_copy.commit(true));
    assert!(!during_copy.ready());

    let after_commit = FrameGuard::default();
    assert!(after_commit.commit(true));
    assert!(after_commit.ready());
    after_commit.fail();
    assert!(!after_commit.ready());
    assert!(!after_commit.commit(true));
}

#[test]
fn same_title_requires_a_separate_selection_and_successful_copy() {
    let old = ("Editor", FrameGuard::default());
    let replacement = ("Editor", FrameGuard::default());
    assert_eq!(old.0, replacement.0);
    assert!(old.1.commit(true));
    old.1.retire();

    assert!(!old.1.ready());
    assert!(!old.1.commit(true));
    assert!(!replacement.1.ready());
    assert!(replacement.1.commit(true));
    assert!(replacement.1.ready());
    assert!(!old.1.ready());
}

#[test]
fn minimize_invalidates_readiness_until_a_fresh_copy_is_published() {
    let target = FrameGuard::default();
    assert_eq!(target.after_copy(false), FrameDecision::Publish);
    assert!(target.ready());

    assert_eq!(target.after_copy(true), FrameDecision::Pause);
    assert!(!target.ready());
    assert_eq!(target.after_copy(true), FrameDecision::Pause);
    assert!(!target.ready());

    assert_eq!(target.after_copy(false), FrameDecision::Publish);
    assert!(target.ready());
}

#[test]
fn observed_minimize_before_skipped_copy_clears_readiness_until_a_fresh_frame() {
    let target = FrameGuard::default();
    assert_eq!(target.after_copy(false), FrameDecision::Publish);
    assert!(target.ready());

    // The copy path observes Minimized and skips the copy before `after_copy`.
    target.minimize();
    assert!(!target.ready());
    assert!(!target.retired());
    assert!(!target.failed());

    // Restoring alone does not resume readiness; a fresh valid frame must publish.
    assert_eq!(target.after_copy(false), FrameDecision::Publish);
    assert!(target.ready());
}

#[test]
fn observed_minimize_preserves_terminal_semantics() {
    let retired = FrameGuard::default();
    retired.retire();
    retired.minimize();
    assert!(retired.retired());
    assert_eq!(retired.after_copy(false), FrameDecision::Stop);

    let failed = FrameGuard::default();
    failed.fail();
    failed.minimize();
    assert!(failed.failed());
    assert_eq!(failed.after_copy(false), FrameDecision::Stop);
}

#[test]
fn unavailable_observation_clears_readiness_without_retiring_the_target() {
    let target = FrameGuard::default();
    assert!(target.commit(true));
    assert!(target.ready());

    assert!(!target.commit(false));
    assert!(!target.ready());
    assert!(!target.retired());
    assert!(!target.failed());

    assert!(target.commit(true));
    assert!(target.ready());
}

#[test]
fn replacement_never_inherits_the_previous_windows_readiness() {
    let old = ("Editor", FrameGuard::default());
    let replacement = ("Editor", FrameGuard::default());
    assert_eq!(old.0, replacement.0);
    assert_eq!(old.1.after_copy(false), FrameDecision::Publish);
    assert!(old.1.ready());

    assert_eq!(old.1.after_copy(true), FrameDecision::Pause);
    assert!(!old.1.ready());
    assert!(!replacement.1.ready());
    assert_eq!(replacement.1.after_copy(false), FrameDecision::Publish);
    assert!(replacement.1.ready());

    old.1.retire();
    assert_eq!(old.1.after_copy(false), FrameDecision::Stop);
    assert!(!old.1.ready());
    assert_eq!(replacement.1.after_copy(true), FrameDecision::Pause);
    assert!(!replacement.1.ready());
}

#[test]
fn stale_copy_after_minimize_and_restore_pauses_until_a_fresh_copy_publishes() {
    let target = FrameGuard::default();
    assert_eq!(target.after_copy(false), FrameDecision::Publish);
    let token = target.begin_copy();

    target.minimize();
    assert!(!target.ready());

    // The window has been restored, but this frame was copied before minimize.
    assert_eq!(target.after_copy_at(token, false), FrameDecision::Pause);
    assert!(!target.ready());
    assert!(!target.retired());
    assert!(!target.failed());

    let fresh = target.begin_copy();
    assert_eq!(target.after_copy_at(fresh, false), FrameDecision::Publish);
    assert!(target.ready());
}

#[test]
fn stale_copy_does_not_replace_a_fresh_frame_already_published() {
    let target = FrameGuard::default();
    let stale = target.begin_copy();
    target.minimize();
    let fresh = target.begin_copy();
    assert_eq!(target.after_copy_at(fresh, false), FrameDecision::Publish);
    assert!(target.ready());

    assert_eq!(target.after_copy_at(stale, false), FrameDecision::Pause);
    assert!(target.ready());
}

#[test]
fn stale_copy_completion_concurrent_with_minimize_then_fresh_frame_publishes() {
    for _ in 0..200 {
        let target = FrameGuard::default();
        assert_eq!(target.after_copy(false), FrameDecision::Publish);
        let token = target.begin_copy();
        let barrier = Barrier::new(2);
        thread::scope(|scope| {
            let minimize = scope.spawn(|| {
                barrier.wait();
                target.minimize();
            });
            barrier.wait();
            let decision = target.after_copy_at(token, false);
            assert!(matches!(
                decision,
                FrameDecision::Publish | FrameDecision::Pause
            ));
            minimize.join().unwrap();
        });
        assert!(!target.ready());
        assert!(!target.retired());
        assert!(!target.failed());

        let fresh = target.begin_copy();
        assert_eq!(target.after_copy_at(fresh, false), FrameDecision::Publish);
        assert!(target.ready());
    }
}

#[test]
fn terminal_state_overrides_a_stale_copy_token() {
    let retired = FrameGuard::default();
    let token = retired.begin_copy();
    retired.retire();
    assert_eq!(retired.after_copy_at(token, false), FrameDecision::Stop);
    assert!(!retired.ready());

    let failed = FrameGuard::default();
    let token = failed.begin_copy();
    failed.fail();
    failed.minimize();
    assert_eq!(failed.after_copy_at(token, false), FrameDecision::Stop);
    assert!(!failed.ready());
}
