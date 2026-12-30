use super::{Permissions, input_allowed, screen_allowed};

#[path = "macos_readiness.rs"]
pub(crate) mod readiness;

#[cfg(test)]
#[path = "macos_access_fixture.rs"]
mod fixture;
#[cfg(test)]
#[path = "macos_access_tests.rs"]
mod tests;

pub fn permissions() -> Permissions {
    sample(screen_allowed, input_allowed)
}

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
