pub(super) fn permits_new_input(
    allowed_state: impl FnOnce() -> bool,
    ready: impl FnOnce() -> bool,
) -> bool {
    allowed_state() && ready()
}

pub(super) fn permits_control_change(down: bool, permitted: impl FnOnce() -> bool) -> bool {
    !down || permitted()
}

#[cfg(test)]
#[path = "input_guard_tests.rs"]
mod tests;
