use super::*;

#[test]
fn a_clean_end_ends_now() {
    let mut s = State::default();
    assert_eq!(s.leave(1, true), Action::Nothing);
    assert!(s.join(1, true));
    assert!(matches!(s.leave(1, true), Action::End(_)));
    assert_eq!(s.leave(1, true), Action::Nothing);
    assert!(s.join(2, true));
}

#[test]
fn a_dropped_session_gets_time_to_come_back() {
    let mut s = State::default();
    assert!(s.join(1, true));
    let Action::Wait(first) = s.leave(1, false) else {
        panic!()
    };
    assert!(!s.join(2, true));
    let Action::Wait(second) = s.leave(2, false) else {
        panic!()
    };
    assert_eq!(s.expire(first), Action::Nothing);
    assert!(matches!(s.expire(second), Action::End(_)));
    assert_eq!(s.expire(second), Action::Nothing);
    assert!(s.join(3, true));
}

#[test]
fn a_reconnected_session_keeps_it_going() {
    let mut s = State::default();
    assert!(s.join(1, true));
    let Action::Wait(e) = s.leave(1, false) else {
        panic!()
    };
    assert!(!s.join(2, true));
    assert_eq!(s.expire(e), Action::Release);
    assert!(matches!(s.leave(2, true), Action::End(_)));
}

#[test]
fn the_last_one_ends_it() {
    let mut s = State::default();
    assert!(s.join(1, true));
    assert!(!s.join(2, true));
    assert_eq!(s.leave(1, true), Action::Release);
    assert!(matches!(s.leave(2, true), Action::End(_)));
}

#[test]
fn non_desktop_sessions_do_not_start_or_extend_a_desktop_round() {
    let mut s = State::default();
    assert!(!s.join(1, false));
    assert!(s.join(2, true));
    assert_eq!(s.leave(2, true), Action::Release);
    assert!(s.join(3, true));
    let Action::Wait(epoch) = s.leave(3, false) else {
        panic!()
    };
    assert_eq!(s.expire(epoch), Action::Release);
    assert!(s.join(4, true));
    assert_eq!(s.leave(4, true), Action::Release);
    assert!(matches!(s.leave(1, false), Action::Wait(_)));
    assert!(s.join(5, true));
}

#[test]
fn a_clean_end_while_one_is_waiting() {
    let mut s = State::default();
    s.join(1, true);
    s.join(2, true);
    s.join(3, true);
    let Action::Wait(e) = s.leave(1, false) else {
        panic!()
    };
    assert_eq!(s.leave(2, true), Action::Nothing);
    assert!(matches!(s.leave(3, true), Action::End(_)));
    assert_eq!(s.expire(e), Action::Nothing);
}

#[test]
fn stopping_locks_if_someone_was_in_control() {
    let mut s = State::default();
    assert!(!s.stop());

    let mut s = State::default();
    s.join(1, true);
    assert!(s.stop());
    assert!(!s.stop());
    assert_eq!(s.leave(1, false), Action::Nothing);

    let mut s = State::default();
    s.join(1, true);
    let Action::Wait(e) = s.leave(1, false) else {
        panic!()
    };
    assert!(s.stop());
    assert_eq!(s.expire(e), Action::Nothing);
}

#[test]
fn someone_at_the_computer_stops_the_wait() {
    let t0 = Instant::now();
    let mut s = State::default();
    s.join(1, true);
    let Action::Wait(e) = s.leave_at(1, false, t0) else {
        panic!()
    };
    assert_eq!(s.local_input(t0), Action::Release);
    assert_eq!(s.expire(e), Action::Nothing);
    assert!(s.join(2, true));
    assert!(matches!(
        s.leave_at(2, false, t0 + PRESENT),
        Action::Wait(_)
    ));
}

#[test]
fn a_recent_press_skips_the_wait() {
    let t0 = Instant::now();
    let mut s = State::default();
    s.join(1, true);
    assert_eq!(s.local_input(t0), Action::Nothing);
    assert_eq!(
        s.leave_at(1, false, t0 + Duration::from_secs(10)),
        Action::Release
    );

    let mut s = State::default();
    s.join(1, true);
    s.local_input(t0);
    assert!(matches!(
        s.leave_at(1, false, t0 + PRESENT),
        Action::Wait(_)
    ));
}

#[test]
fn others_still_connected() {
    let t0 = Instant::now();
    let mut s = State::default();
    s.join(1, true);
    s.join(2, true);
    let Action::Wait(e) = s.leave_at(1, false, t0) else {
        panic!()
    };
    assert_eq!(s.local_input(t0), Action::Release);
    assert_eq!(s.expire(e), Action::Nothing);
    assert_eq!(s.local_input(t0), Action::Nothing);
    assert_eq!(s.leave_at(2, true, t0), Action::Release);
}

#[test]
fn only_known_unlocked_and_enabled_can_attempt_automatic_lock() {
    for (locked, attempt, success) in [
        (None, false, false),
        (Some(false), true, false),
        (Some(true), false, true),
    ] {
        assert_eq!(ending_guard::may_attempt(true, locked), attempt);
        assert!(!ending_guard::may_attempt(false, locked));
        assert_eq!(ending_guard::confirmed(locked), success);
    }
}

#[test]
fn downgrade_clears_lock_eligibility_for_leave_and_shutdown() {
    let mut state = State::default();
    assert!(state.join(1, true));
    assert!(!state.join(1, false));
    assert_eq!(state.leave(1, true), Action::Release);
    state.join(2, false);
    let Action::Wait(epoch) = state.leave(2, false) else {
        panic!()
    };
    assert!(!state.stop());
    assert_eq!(state.expire(epoch), Action::Nothing);
}

#[test]
fn queued_end_is_invalidated_by_activity_or_a_new_session() {
    let now = Instant::now();
    for local in [true, false] {
        let mut state = State::default();
        state.join(1, true);
        let Action::End(epoch) = state.leave_at(1, true, now) else {
            panic!()
        };
        assert!(state.may_dispatch(epoch, now));
        if local {
            state.local_input(now);
        } else {
            state.join(2, false);
            assert_eq!(state.leave_at(2, true, now), Action::Release);
        }
        assert!(!state.may_dispatch(epoch, now + PRESENT));
    }
}
