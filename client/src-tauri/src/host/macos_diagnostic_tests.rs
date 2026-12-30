use super::{Evidence, SCStreamErrorCode, SckFailure, ScreenCapture, is_user_declined};
use crate::host::macos::Permissions;
use crate::host::macos::access::{observe_permissions, operation_permissions};

fn failure(matches_domain: bool, code: SCStreamErrorCode) -> SckFailure {
    SckFailure {
        detail: "synthetic capture failure".into(),
        denied: is_user_declined(matches_domain, code),
    }
}

#[test]
fn explicit_denial_overrides_positive_preflight() {
    let capture = ScreenCapture::default();
    let attempt = capture.begin();
    failure(true, SCStreamErrorCode::UserDeclined).report(Some(attempt.observer()));

    let (permissions, denied) = observe_permissions(&capture, || true, || true);
    let expected = Permissions {
        screen: false,
        input: true,
    };
    assert_eq!(permissions, expected);
    assert!(denied);
    assert_eq!(
        operation_permissions(&capture, || true, || true),
        permissions
    );
    assert_eq!(
        observe_permissions(&capture, || false, || true),
        (permissions, true)
    );
}

#[test]
fn only_future_confirmation_clears_denial_without_reviving_stale_observer() {
    let capture = ScreenCapture::default();
    let attempt = capture.begin();
    let stale = attempt.observer();
    let already_running = capture.begin();
    failure(true, SCStreamErrorCode::UserDeclined).report(Some(stale));
    stale.record(Evidence::Confirmed);
    already_running.record(Evidence::Confirmed);

    let check = || observe_permissions(&capture, || true, || false);
    let denied = (
        Permissions {
            screen: false,
            input: false,
        },
        true,
    );
    assert_eq!(check(), denied);
    let retry = capture.begin();
    assert_eq!(check(), denied);

    // A change during the input preflight must not split the screen observation.
    let observed = observe_permissions(
        &capture,
        || true,
        || {
            retry.record(Evidence::Confirmed);
            false
        },
    );
    assert_eq!(observed, denied);
    failure(true, SCStreamErrorCode::UserDeclined).report(Some(stale));
    assert_eq!(
        check(),
        (
            Permissions {
                screen: true,
                input: false,
            },
            false,
        )
    );
    assert_eq!(
        observe_permissions(&capture, || false, || false),
        (denied.0, false)
    );
}

#[test]
fn transient_and_incompatible_failures_do_not_prove_denial() {
    let capture = ScreenCapture::default();
    let attempt = capture.begin();
    let observer = attempt.observer();
    SckFailure::other("timed out").report(Some(observer));
    failure(false, SCStreamErrorCode::UserDeclined).report_stop(Some(observer));
    let retry = capture.begin();
    failure(true, SCStreamErrorCode::FailedToStart).report_stop(Some(retry.observer()));

    for screen in [false, true] {
        assert_eq!(
            observe_permissions(&capture, || screen, || false),
            (Permissions { screen, input: false }, false)
        );
    }
}
