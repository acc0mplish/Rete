use std::cell::Cell;

use super::{Authorization, Binding, SessionHold};

const BINDING: Binding = Binding {
    owner_epoch: 1,
    device_id: 2,
    connection_epoch: 3,
};

#[derive(Default)]
struct Counts {
    acquired: Cell<usize>,
    dropped: Cell<usize>,
}

struct Hold<'a>(&'a Counts);

impl Drop for Hold<'_> {
    fn drop(&mut self) {
        self.0.dropped.set(self.0.dropped.get() + 1);
    }
}

impl Counts {
    fn session<'a>(
        &'a self,
        binding: Binding,
    ) -> SessionHold<Hold<'a>, impl FnMut() -> Option<Hold<'a>> + 'a> {
        SessionHold::new(binding, move || {
            self.acquired.set(self.acquired.get() + 1);
            Some(Hold(self))
        })
    }
}

#[test]
fn starts_denied_and_requires_an_explicit_request_after_allow() {
    let counts = Counts::default();
    let mut session = counts.session(BINDING);
    assert!(!session.request(BINDING));
    session.update(BINDING, Authorization::Allowed);
    assert_eq!(counts.acquired.get(), 0);
    assert!(session.request(BINDING));
    assert!(session.request(BINDING));
    assert_eq!(counts.acquired.get(), 1);
    session.release(BINDING);
    session.release(BINDING);
    assert_eq!(counts.dropped.get(), 1);
}

#[test]
fn sessions_release_independently_on_denial_and_drop() {
    let counts = Counts::default();
    let second = Binding {
        connection_epoch: 4,
        ..BINDING
    };
    let mut first_session = counts.session(BINDING);
    let mut second_session = counts.session(second);
    first_session.update(BINDING, Authorization::Allowed);
    second_session.update(second, Authorization::Allowed);
    assert!(first_session.request(BINDING));
    assert!(second_session.request(second));
    assert_eq!(counts.acquired.get(), 2);

    first_session.update(BINDING, Authorization::Denied);
    first_session.update(BINDING, Authorization::Denied);
    assert!(!first_session.request(BINDING));
    assert_eq!(counts.dropped.get(), 1);
    assert!(second_session.request(second));
    assert_eq!(counts.acquired.get(), 2);

    first_session.update(BINDING, Authorization::Allowed);
    assert_eq!(counts.acquired.get(), 2);
    assert!(first_session.request(BINDING));
    drop(second_session);
    assert_eq!(counts.dropped.get(), 2);
    drop(first_session);
    assert_eq!(counts.dropped.get(), 3);
}

#[test]
fn stale_requests_cannot_touch_the_hold_and_binding_changes_end_it() {
    for replacement in [
        Binding {
            owner_epoch: 5,
            ..BINDING
        },
        Binding {
            device_id: 6,
            ..BINDING
        },
        Binding {
            connection_epoch: 7,
            ..BINDING
        },
    ] {
        let counts = Counts::default();
        let mut session = counts.session(BINDING);
        session.update(BINDING, Authorization::Allowed);
        assert!(!session.request(replacement));
        assert!(session.request(BINDING));
        session.release(replacement);
        assert_eq!(counts.dropped.get(), 0);

        session.update(replacement, Authorization::Allowed);
        assert_eq!(counts.dropped.get(), 1);
        session.update(BINDING, Authorization::Allowed);
        assert!(!session.request(BINDING));
        assert!(!session.request(replacement));
        assert_eq!(counts.acquired.get(), 1);
    }
}

#[test]
fn end_is_idempotent_and_cannot_be_reauthorized() {
    let counts = Counts::default();
    let mut session = counts.session(BINDING);
    session.update(BINDING, Authorization::Allowed);
    assert!(session.request(BINDING));
    session.end();
    session.end();
    session.update(BINDING, Authorization::Allowed);
    assert!(!session.request(BINDING));
    drop(session);
    assert_eq!(counts.acquired.get(), 1);
    assert_eq!(counts.dropped.get(), 1);
}

#[test]
fn unavailable_factory_never_reports_a_hold() {
    let mut session = SessionHold::new(BINDING, || None::<Hold<'static>>);
    session.update(BINDING, Authorization::Allowed);
    assert!(!session.request(BINDING));
    session.release(BINDING);
    assert!(!session.request(BINDING));
    session.end();
}
