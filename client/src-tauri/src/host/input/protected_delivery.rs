use super::{
    DisplayInfo, Inject, InputEvent, Ordering, ProtectedInput, Shared, TEXT_PIECE, display_for,
};

// The adapter call already in progress can finish. Every subsequent call needs
// fresh authorization, including each piece of a long text event.
fn ready<I: Inject>(
    injector: &mut I,
    shared: &Shared,
    protection: Option<&ProtectedInput>,
) -> bool {
    if shared.closed.load(Ordering::Acquire) {
        return false;
    }
    if protection.is_some_and(|ticket| !ticket.is_current()) {
        injector.release_all();
        return false;
    }
    true
}

pub(super) fn inject<I: Inject>(
    injector: &mut I,
    events: &[InputEvent],
    displays: &[DisplayInfo],
    shared: &Shared,
    protection: Option<&ProtectedInput>,
) {
    for event in events {
        let display = display_for(event, displays);
        let InputEvent::Text { text } = event else {
            if !ready(injector, shared, protection) {
                return;
            }
            injector.handle(std::slice::from_ref(event), display);
            continue;
        };
        let mut rest = text.as_str();
        while !rest.is_empty() {
            let end = rest
                .char_indices()
                .nth(TEXT_PIECE)
                .map_or(rest.len(), |(at, _)| at);
            let (piece, tail) = rest.split_at(end);
            if !ready(injector, shared, protection) {
                return;
            }
            if piece.len() == text.len() {
                injector.handle(std::slice::from_ref(event), display);
            } else {
                injector.handle(&[InputEvent::Text { text: piece.into() }], display);
            }
            rest = tail;
        }
    }
}
