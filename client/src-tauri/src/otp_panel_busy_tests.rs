use super::*;

#[cfg(panic = "unwind")]
#[test]
fn worker_unwind_releases_slot_after_close() {
    let state = Mutex::new(State::new());
    let sessions = Arc::default();
    let token = reserve(&state, authenticate(&sessions)).unwrap();
    let tick = Instant::now();
    let clock = || Some((60, tick));
    assert!(
        std::panic::catch_unwind(|| {
            submit_with(&state, token, b"sample", clock, |_, _, _| {
                state.lock().unwrap().remove(token).unwrap();
                panic!("synthetic worker failure")
            })
        })
        .is_err()
    );
    let next = reserve(&state, authenticate(&sessions)).unwrap();
    assert!(submit_with(
        &state,
        next,
        b"sample",
        clock,
        |_, _, _| ready()
    ));
}

#[test]
fn reauthentication_can_replace_panel_but_cannot_overlap_storage() {
    let state = Mutex::new(State::new());
    let sessions = Arc::default();
    let first = reserve(&state, authenticate(&sessions)).unwrap();
    let next = Cell::new(0);
    let tick = Instant::now();
    let clock = || Some((60, tick));
    assert!(!submit_with(&state, first, b"sample", clock, |_, _, _| {
        next.set(reserve(&state, authenticate(&sessions)).unwrap());
        assert!(!submit_with(
            &state,
            next.get(),
            b"sample",
            clock,
            |_, _, _| { panic!("new generation overlapped existing work") }
        ));
        ready()
    }));
    assert!(submit_with(
        &state,
        next.get(),
        b"sample",
        clock,
        |_, _, _| ready()
    ));
}

#[test]
fn revocation_before_queued_completion_prevents_take() {
    let state = Mutex::new(State::new());
    let sessions = Arc::default();
    let token = reserve(&state, authenticate(&sessions)).unwrap();
    let tick = Instant::now();
    let clock = || Some((60, tick));
    assert!(submit_with(&state, token, b"sample", clock, |_, _, _| {
        ready()
    }));
    sessions.invalidate(Instant::now());
    let mut out = Zeroizing::new([b'1'; 6]);
    assert!(!take_with(&state, token, &mut out, clock));
    assert_eq!(*out, [0; 6]);
}
