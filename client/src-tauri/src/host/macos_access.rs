use super::{Permissions, input_allowed, screen_allowed};

#[path = "macos_operation.rs"]
pub(crate) mod operation;

#[path = "macos_readiness.rs"]
pub(crate) mod readiness;

#[cfg(test)]
#[path = "macos_access_fixture.rs"]
mod fixture;
#[cfg(test)]
#[path = "macos_access_tests.rs"]
mod tests;

pub fn permissions() -> Permissions {
    operation_permissions(&operation::SCREEN_CAPTURE, screen_allowed, input_allowed)
}

/// Reads current preflights and explicit capture denial for a manual check.
pub fn diagnostic_permissions() -> (Permissions, bool) {
    observe_permissions(&operation::SCREEN_CAPTURE, screen_allowed, input_allowed)
}

fn operation_permissions(
    capture: &operation::ScreenCapture,
    screen: impl FnOnce() -> bool,
    input: impl FnOnce() -> bool,
) -> Permissions {
    observe_permissions(capture, screen, input).0
}

fn observe_permissions(
    capture: &operation::ScreenCapture,
    screen: impl FnOnce() -> bool,
    input: impl FnOnce() -> bool,
) -> (Permissions, bool) {
    let (screen, denied) = capture.observe_permission(screen());
    let input = input();
    (Permissions { screen, input }, denied)
}

#[cfg(test)]
fn sample(screen: impl FnOnce() -> bool, input: impl FnOnce() -> bool) -> Permissions {
    Permissions {
        screen: screen(),
        input: input(),
    }
}

pub(super) fn input_preflight(
    accessibility: impl FnOnce() -> bool,
    post_event: impl FnOnce() -> bool,
) -> bool {
    accessibility() || post_event()
}
