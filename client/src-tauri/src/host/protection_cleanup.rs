use super::{InputEvent, ProtectedInput, gamepad};

pub(super) enum Action<'a> {
    Gamepad(&'a InputEvent),
    ReleaseHeld,
}

// Once admission is lost, only unplug events may pass. Check again after
// the last synchronous write, even when there is no queued desktop input.
pub(super) fn dispatch(
    events: &[InputEvent],
    ticket: Option<&ProtectedInput>,
    mut handle: impl FnMut(Action<'_>),
) -> bool {
    let current = || ticket.is_some_and(ProtectedInput::is_current);
    let mut admitted = ticket.is_some();
    for event in events {
        if !gamepad::involves_gamepads(std::slice::from_ref(event)) {
            continue;
        }
        if admitted && !current() {
            admitted = false;
            handle(Action::ReleaseHeld);
        }
        if admitted || matches!(event, InputEvent::GamepadRemoved { .. }) {
            handle(Action::Gamepad(event));
        }
    }
    if admitted && !current() {
        handle(Action::ReleaseHeld);
        return false;
    }
    admitted
}
