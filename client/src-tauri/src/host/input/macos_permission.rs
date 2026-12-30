/// Check permission at each delivery boundary before processing the input.
/// Denial discards the payload and runs local cleanup without delivery.
pub(crate) fn admit<S, T>(
    state: &mut S,
    input: T,
    allowed: impl FnOnce() -> bool,
    deliver: impl FnOnce(&mut S, T),
    denied: impl FnOnce(&mut S),
) {
    if allowed() {
        deliver(state, input);
    } else {
        denied(state);
    }
}

#[cfg(test)]
#[path = "macos_permission_tests.rs"]
mod tests;
