pub(super) fn change<C: Copy + Eq + std::hash::Hash>(
    held: &mut std::collections::HashSet<C>,
    control: C,
    down: bool,
    send: impl FnOnce() -> bool,
) {
    if down {
        if send() {
            held.insert(control);
        }
    } else if held.contains(&control) && send() {
        held.remove(&control);
    }
}

pub(super) fn release_all<C: Copy + Eq + std::hash::Hash>(
    held: &mut std::collections::HashSet<C>,
    mut send: impl FnMut(C) -> bool,
) {
    held.retain(|&control| !send(control));
}

#[cfg(test)]
#[path = "delivery_tests.rs"]
mod tests;
