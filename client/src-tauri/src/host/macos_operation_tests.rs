use super::{Evidence, SCStreamErrorCode, SckFailure, ScreenCapture, is_user_declined};
use crate::host::macos::access::operation_permissions;

#[test]
fn macos_operation_denial_persists_until_current_confirmation() {
    let capture = ScreenCapture::default();
    let report = |screen, input| operation_permissions(&capture, || screen, || input);
    let denied = capture.begin();
    let callback = denied.observer();
    callback.record(Evidence::PermissionDenied);
    callback.record(Evidence::Confirmed);
    assert!(!report(true, true).screen);
    assert!(report(true, true).input);

    drop(capture.begin());
    assert!(!report(true, false).screen);
    assert!(!report(true, false).input);

    let retry = capture.begin();
    retry.record(Evidence::Confirmed);
    assert!(report(true, true).screen);
    assert!(!report(false, true).screen);
    assert!(report(true, false).screen);
}

#[test]
fn macos_operation_ignores_old_and_cancelled_callbacks() {
    let capture = ScreenCapture::default();
    let old = capture.begin();
    let stale = old.observer();
    let current = capture.begin();
    drop(old);
    stale.record(Evidence::PermissionDenied);
    assert!(capture.allowed(true));

    let callback = current.observer();
    callback.record(Evidence::PermissionDenied);
    stale.record(Evidence::Confirmed);
    assert!(!capture.allowed(true));

    let retry = capture.begin();
    retry.record(Evidence::Confirmed);
    let cancelled = retry.observer();
    drop(retry);
    cancelled.record(Evidence::PermissionDenied);
    assert!(capture.allowed(true));
}

#[test]
fn macos_operation_classifies_only_user_declined_in_the_sck_domain() {
    assert!(is_user_declined(true, SCStreamErrorCode::UserDeclined));
    assert!(!is_user_declined(false, SCStreamErrorCode::UserDeclined));
    for code in [
        SCStreamErrorCode::UserStopped,
        SCStreamErrorCode::SystemStoppedStream,
        SCStreamErrorCode::MissingEntitlements,
        SCStreamErrorCode::FailedToStart,
    ] {
        assert!(!is_user_declined(true, code));
    }
}

fn declined() -> SckFailure {
    SckFailure {
        detail: "synthetic decline".into(),
        denied: is_user_declined(true, SCStreamErrorCode::UserDeclined),
    }
}

#[test]
fn macos_operation_reports_failures_only_to_a_live_screen_attempt() {
    let capture = ScreenCapture::default();
    let attempt = capture.begin();
    let observer = attempt.observer();

    assert_eq!(declined().report(None), "synthetic decline");
    SckFailure::other("timed out").report(Some(observer));
    assert!(capture.allowed(true));
    assert_eq!(declined().report(Some(observer)), "synthetic decline");
    assert!(!capture.allowed(true));

    let retry = capture.begin();
    retry.record(Evidence::Confirmed);
    declined().report(Some(observer));
    assert!(capture.allowed(true));

    let cancelled = retry.observer();
    drop(retry);
    declined().report(Some(cancelled));
    assert!(capture.allowed(true));
}

#[test]
fn macos_operation_transient_peer_does_not_retire_live_capture() {
    // The registry is key-independent, just like the begin() call at display lookup.
    for keys in [[1, 1], [1, 2]] {
        let capture = ScreenCapture::default();
        let [(display, live), (peer_display, peer)] = keys.map(|id| (id, capture.begin()));
        live.record(Evidence::Confirmed);
        let stale = peer.observer();
        SckFailure::other("lookup failed").report(Some(stale));
        drop(peer);
        declined().report_stop(Some(stale));
        assert!(capture.allowed(true));
        declined().report_stop(Some(live.observer()));
        assert!(!capture.allowed(true), "live {display}, peer {peer_display}");
    }
}

#[test]
fn macos_operation_each_live_denial_invalidates_all_pending_confirmations() {
    let capture = ScreenCapture::default();
    let first = capture.begin();
    let second = capture.begin();
    let pending = capture.begin();
    declined().report_stop(Some(first.observer()));
    pending.record(Evidence::Confirmed);
    assert!(!capture.allowed(true));

    let retry = capture.begin();
    declined().report_stop(Some(second.observer()));
    retry.record(Evidence::Confirmed);
    assert!(!capture.allowed(true));

    let recovery = capture.begin();
    let concurrent = capture.begin();
    recovery.record(Evidence::Confirmed);
    assert!(capture.allowed(true));
    declined().report_stop(Some(second.observer()));
    assert!(capture.allowed(true));
    declined().report_stop(Some(pending.observer()));
    concurrent.record(Evidence::Confirmed);
    assert!(!capture.allowed(true));
}

#[test]
fn macos_operation_terminal_stop_retires_only_its_observer_before_drop() {
    let capture = ScreenCapture::default();
    let live = capture.begin();
    let stopped = capture.begin();
    let stale = stopped.observer();
    SckFailure::other("system stopped").report_stop(Some(stale));
    declined().report_stop(Some(stale));
    assert!(capture.allowed(true));
    declined().report_stop(Some(live.observer()));
    let retry = capture.begin();
    let callback = retry.observer();
    SckFailure::other("system stopped").report_stop(Some(callback));
    callback.record(Evidence::Confirmed);
    assert!(!capture.allowed(true));
    capture.begin().record(Evidence::Confirmed);
    assert!(capture.allowed(true));
}
