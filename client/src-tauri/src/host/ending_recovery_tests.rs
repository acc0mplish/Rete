use std::cell::Cell;

use super::*;

fn reject(_: impl FnOnce()) -> io::Result<()> {
    Err(io::Error::other("synthetic spawn failure"))
}

fn fail_action(state: &Mutex<State>, action: Action, release: impl FnOnce()) {
    spawn_or_recover(
        reject,
        || panic!("a failed start must never execute the ending worker"),
        || {
            recover_failed_action(state, action, |pending| {
                if pending.guard().is_some() {
                    release();
                }
            })
        },
    );
}

#[test]
fn failed_wait_releases_and_clears_both_wait_flags() {
    let state = Mutex::new(State::default());
    let action = {
        let mut state = state.lock().unwrap();
        assert!(state.join(1, true));
        state.leave(1, false)
    };
    let Action::Wait(epoch) = action else {
        panic!("expected reconnect wait");
    };
    let released = Cell::new(false);
    fail_action(&state, action, || {
        assert!(state.try_lock().is_ok());
        released.set(true);
    });
    assert!(released.get());

    let mut state = state.lock().unwrap();
    assert!(!state.waiting && !state.waiting_desktop);
    assert_eq!(state.expire(epoch), Action::Nothing);
    assert!(state.join(2, true));
}

#[test]
fn failed_wait_preserves_simultaneous_live_sessions() {
    let state = Mutex::new(State::default());
    let action = {
        let mut state = state.lock().unwrap();
        for id in 1..=3 {
            state.join(id, true);
        }
        state.leave(1, false)
    };
    fail_action(&state, action, || {
        assert_eq!(state.lock().unwrap().live.len(), 2);
    });
    let mut state = state.lock().unwrap();
    assert_eq!(state.leave(2, true), Action::Release);
    assert!(matches!(state.leave(3, true), Action::End(_)));
}

#[test]
fn failed_end_cleans_up_only_while_its_epoch_is_current() {
    for rejoin in [false, true] {
        let state = Mutex::new(State::default());
        let action = {
            let mut state = state.lock().unwrap();
            state.join(1, true);
            let action = state.leave(1, true);
            assert!(matches!(action, Action::End(_)));
            if rejoin {
                assert!(state.join(2, true));
                state.begin_linger();
            }
            action
        };
        let released = Cell::new(false);
        fail_action(&state, action, || released.set(true));
        assert_eq!(released.get(), !rejoin);
    }
}

#[test]
fn old_failed_wait_cannot_cancel_the_rejoined_sessions_wait() {
    let state = Mutex::new(State::default());
    let (old, new) = {
        let mut state = state.lock().unwrap();
        state.join(1, true);
        let old = state.leave(1, false);
        assert!(!state.join(2, true));
        (old, state.leave(2, false))
    };
    fail_action(&state, old, || panic!("stale wait released privacy"));
    let Action::Wait(epoch) = new else {
        panic!("expected the rejoined session's wait");
    };
    assert!(matches!(
        state.lock().unwrap().expire(epoch),
        Action::End(_)
    ));
}

#[test]
fn local_spawn_failure_defers_cleanup_and_rechecks_the_epoch() {
    for rejoin in [false, true] {
        let state = &Mutex::new(State::default());
        let released = &Cell::new(false);
        let now = Instant::now();
        let epoch = {
            let mut state = state.lock().unwrap();
            state.join(1, true);
            assert!(matches!(state.leave_at(1, false, now), Action::Wait(_)));
            assert_eq!(state.local_input(now), Action::Release);
            state.epoch
        };

        let mut deferred = None;
        schedule_local_release(
            reject,
            move || {
                if (Release { state, epoch }).guard().is_some() {
                    released.set(true);
                }
            },
            |cleanup| deferred = Some(cleanup),
        );
        assert!(!released.get());
        {
            let mut state = state.lock().unwrap();
            assert!(!state.waiting);
            assert_eq!(state.local_input(now), Action::Nothing);
            if rejoin {
                assert!(state.join(2, true));
                state.begin_linger();
            }
        }
        deferred.expect("cleanup queued once")();
        assert_eq!(released.get(), !rejoin);
    }
}

#[test]
fn successful_start_uses_the_worker_without_recovery() {
    fn run_inline(worker: impl FnOnce()) -> io::Result<()> {
        worker();
        Ok(())
    }

    let ran = Cell::new(false);
    schedule_local_release(
        run_inline,
        || ran.set(true),
        |_| panic!("successful start must not queue recovery"),
    );
    assert!(ran.get());
}

#[test]
fn view_only_join_after_end_vetoes_lock_but_releases_linger() {
    check_join(false);
}

#[test]
fn manual_desktop_without_privacy_vetoes_lock_but_releases_linger() {
    check_join(true);
}

#[test]
fn reconnect_and_new_wait_before_display_cleanup_preserve_new_linger() {
    for clean in [false, true] {
        let state = Mutex::new(State::default());
        let action = {
            let mut s = state.lock().unwrap();
            s.join(1, true);
            s.leave(1, clean)
        };
        let checked = Cell::new(false);
        recover_failed_action(&state, action, |pending| {
            assert!(pending.guard().is_some());
            virtual_display::ending_release::check_reconnect(
                pending,
                || state.lock().unwrap().join(2, true),
                || state.lock().unwrap().begin_linger(),
                || {
                    let action = state.lock().unwrap().leave(2, false);
                    assert!(matches!(action, Action::Wait(_)));
                },
            );
            checked.set(true);
        });
        assert!(checked.get());
        let s = state.lock().unwrap();
        assert!(s.waiting && s.waiting_desktop && s.live.is_empty());
    }
}
