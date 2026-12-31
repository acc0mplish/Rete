/// New input needs the same window to stay selected and ready around delivery:
/// the state is probed again after readiness, because a close, lock or
/// same-title replacement during the readiness probe must deny stale input.
pub(super) fn permits_new_input(
    mut allowed_state: impl FnMut() -> bool,
    ready: impl FnOnce() -> bool,
) -> bool {
    allowed_state() && ready() && allowed_state()
}

pub(super) fn permits_control_change(down: bool, permitted: impl FnOnce() -> bool) -> bool {
    !down || permitted()
}

#[cfg(test)]
#[path = "input_guard_tests.rs"]
mod tests;
