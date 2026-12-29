use super::*;
use crate::totp::session::Sessions;
use std::cell::Cell;
use std::sync::Arc;
use std::time::Duration;

fn authenticate(sessions: &Arc<Sessions>) -> Access {
    let tick = Instant::now();
    let lifetime = Duration::from_secs(90);
    let attempt = sessions
        .begin_with_window(tick, lifetime, lifetime)
        .unwrap();
    let grant = sessions.complete_success(&attempt, tick).unwrap();
    Access {
        sessions: Arc::clone(sessions),
        grant: grant.scoped(),
    }
}

fn reserve(state: &Mutex<State<()>>, access: Access) -> Option<u64> {
    state
        .lock()
        .unwrap()
        .reserve(false, "example.synthetic".into(), (), access, now)
}

fn ready() -> Option<Phase> {
    Some(Phase::Ready(Zeroizing::new([b'1'; 6])))
}

#[test]
fn duplicate_submission_and_delivery_are_rejected() {
    let state = Mutex::new(State::new());
    let token = reserve(&state, authenticate(&Arc::default())).unwrap();
    let tick = Instant::now();
    let clock = || Some((60, tick));
    assert!(submit_with(&state, token, b"sample", clock, |_, _, _| {
        assert!(!submit_with(&state, token, b"sample", clock, |_, _, _| {
            panic!("duplicate work executed")
        }));
        ready()
    }));
    let mut out = Zeroizing::new([0; 6]);
    assert!(take_with(&state, token, &mut out, clock));
    assert!(*out == [b'1'; 6]);
    assert!(!take_with(&state, token, &mut out, clock));
    assert!(*out == [0; 6]);
}

#[test]
fn close_cancels_running_work_and_stale_token_cannot_remove_replacement() {
    let state = Mutex::new(State::new());
    let sessions = Arc::default();
    let access = authenticate(&sessions);
    let replacement_access = Access {
        grant: access.grant.scoped(),
        ..access.clone()
    };
    let token = reserve(&state, access).unwrap();
    let replacement = Cell::new(0);
    let tick = Instant::now();
    let clock = || Some((60, tick));
    assert!(!submit_with(
        &state,
        token,
        b"sample",
        clock,
        |_, _, running| {
            let removed = state.lock().unwrap().remove(token).unwrap();
            assert!(!running.current());
            replacement.set(reserve(&state, replacement_access).unwrap());
            assert!(state.lock().unwrap().remove(token).is_none());
            drop(removed);
            assert!(!submit_with(
                &state,
                replacement.get(),
                b"sample",
                clock,
                |_, _, _| { panic!("replacement overlapped cancelled work") }
            ));
            ready()
        }
    ));
    assert!(replacement.get() > token);
    assert!(submit_with(
        &state,
        replacement.get(),
        b"sample",
        clock,
        |_, _, _| ready()
    ));
}

#[test]
fn reauthentication_discards_queued_and_running_work() {
    for retire_during_work in [false, true] {
        let state = Mutex::new(State::new());
        let sessions = Arc::default();
        let token = reserve(&state, authenticate(&sessions)).unwrap();
        let tick = Instant::now();
        let clock = || Some((60, tick));
        let replacement = Cell::new(None);
        if !retire_during_work {
            replacement.set(Some(authenticate(&sessions)));
        }
        assert!(!submit_with(
            &state,
            token,
            b"sample",
            clock,
            |_, _, running| {
                assert!(retire_during_work);
                replacement.set(Some(authenticate(&sessions)));
                assert!(!running.current());
                ready()
            }
        ));
        let mut out = Zeroizing::new([0; 6]);
        assert!(!take_with(&state, token, &mut out, clock));
        assert!(reserve(&state, replacement.take().unwrap()).is_some());
    }
}

#[test]
fn delayed_code_expires_during_work_or_before_take() {
    for delay_during_work in [false, true] {
        for (wall, elapsed) in [(90, 1), (89, 10), (88, 1)] {
            let state = Mutex::new(State::new());
            let sessions = Arc::default();
            let token = reserve(&state, authenticate(&sessions)).unwrap();
            let tick = Instant::now();
            let time = Cell::new((89, tick));
            let clock = || Some(time.get());
            let end = (wall, tick + Duration::from_secs(elapsed));
            let success = submit_with(&state, token, b"sample", clock, |_, _, _| {
                if delay_during_work {
                    time.set(end);
                }
                ready()
            });
            assert_eq!(success, !delay_during_work);
            time.set(end);
            let mut out = Zeroizing::new([b'1'; 6]);
            assert!(!take_with(&state, token, &mut out, clock));
            assert!(*out == [0; 6]);
            let replacement = reserve(&state, authenticate(&sessions)).unwrap();
            assert!(replacement > token);
        }
    }
}

#[test]
fn failed_audit_cannot_publish_and_allows_retry() {
    let state = Mutex::new(State::new());
    let token = reserve(&state, authenticate(&Arc::default())).unwrap();
    let tick = Instant::now();
    let clock = || Some((60, tick));
    assert!(!submit_with(&state, token, b"sample", clock, |_, _, _| {
        None
    }));
    let mut out = Zeroizing::new([b'1'; 6]);
    assert!(!take_with(&state, token, &mut out, clock));
    assert!(*out == [0; 6]);
    assert!(submit_with(&state, token, b"sample", clock, |_, _, _| {
        ready()
    }));
    assert!(take_with(&state, token, &mut out, clock));
}

#[test]
fn taken_code_retains_its_display_deadline() {
    let state = Mutex::new(State::new());
    let token = reserve(&state, authenticate(&Arc::default())).unwrap();
    let tick = Instant::now();
    let clock = || Some((89, tick));
    assert!(submit_with(&state, token, b"sample", clock, |_, _, _| {
        ready()
    }));
    let mut out = Zeroizing::new([0; 6]);
    assert!(take_with(&state, token, &mut out, clock));
    let mut state = state.lock().unwrap();
    let panel = state.matching(token).unwrap();
    assert!(panel.checked(&clock, |_| ()).is_some());
    assert!(panel.checked(&|| Some((90, tick)), |_| ()).is_none());
}

#[path = "otp_panel_busy_tests.rs"]
mod busy_tests;
