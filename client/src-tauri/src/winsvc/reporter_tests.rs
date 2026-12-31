use super::{Login, MAX_REMEMBERED_SESSIONS, Reporter, Scope, fixture};

#[test]
fn console_switch_and_same_session_relogin_preserve_service_owner() {
    let mut state = Reporter::default();
    state.start(Scope::System, 1);
    state.console(10);
    state.console(10);
    state.login_changed(11, false);
    assert_eq!(state.generation, 1);
    assert_eq!(state.login.unwrap().active, None);

    state.login_changed(10, false);
    state.console(10);
    assert_eq!(state.login.unwrap().active, Some(false));
    state.login_changed(10, true);
    state.login_changed(10, true);
    state.console(u32::MAX);
    assert!(state.login.is_none());
    state.console(11);
    assert_eq!(state.generation, 3);
    assert_eq!(state.owner, Some((Scope::System, 1)));
    state.stop();
    state.console(12);
    state.start(Scope::System, 2);
    assert_eq!(state.owner, None);
    assert_eq!(state.login, None);
}

#[test]
fn tray_ignores_service_session_events_and_cannot_reclaim_after_exit() {
    let mut tray = Reporter::default();
    tray.start(Scope::User, 1);
    tray.start(Scope::User, 2);
    tray.console(10);
    tray.login_changed(10, false);
    assert_eq!(tray.owner, Some((Scope::User, 1)));
    assert_eq!(tray.generation, 1);
    tray.stop();
    tray.start(Scope::User, 2);
    assert_eq!(tray.owner, None);
}

#[test]
fn logon_before_console_switch_is_not_lost() {
    let mut state = Reporter::default();
    state.start(Scope::System, 1);
    state.console(10);
    state.login_changed(10, true);
    assert_eq!(state.generation, 2);

    // SCM delivers the new console session's LOGON before supervise observes
    // the switch; the later console observation must adopt that state.
    state.login_changed(11, true);
    assert_eq!(state.login, Some(Login { session: 10, active: Some(true) }));
    assert_eq!(state.generation, 2);
    state.console(11);
    assert_eq!(state.login, Some(Login { session: 11, active: Some(true) }));
    assert_eq!(state.generation, 4);
    assert!(state.sessions.is_empty());

    // Duplicate notifications after the handoff do not advance it again.
    state.login_changed(11, true);
    assert_eq!(state.generation, 4);
    assert!(state.sessions.is_empty());
}

#[test]
fn console_handoff_order_does_not_change_generation() {
    let mut early = Reporter::default();
    let mut late = Reporter::default();
    for state in [&mut early, &mut late] {
        state.start(Scope::System, 1);
        state.console(10);
        state.login_changed(10, true);
    }
    early.login_changed(11, true);
    early.console(11);
    late.console(11);
    late.login_changed(11, true);
    assert_eq!(early.login, Some(Login { session: 11, active: Some(true) }));
    assert_eq!(early.login, late.login);
    assert_eq!(early.generation, 4);
    assert_eq!(early.generation, late.generation);
}

#[test]
fn stale_old_session_events_do_not_replace_current_console() {
    let mut state = Reporter::default();
    state.start(Scope::System, 1);
    state.console(10);
    state.login_changed(10, true);
    state.console(11);
    let current = state.login;
    let generation = state.generation;

    // A late logoff for the previous session is remembered, but must not
    // change the active console session or advance the generation.
    state.login_changed(10, false);
    assert_eq!(state.login, current);
    assert_eq!(state.generation, generation);
    assert_eq!(state.login, Some(Login { session: 11, active: None }));

    // If the console returns to that session, its logoff is visible.
    state.console(10);
    assert_eq!(state.login, Some(Login { session: 10, active: Some(false) }));
    assert_eq!(state.generation, generation + 1);
}

#[test]
fn logoff_before_console_observation_is_kept() {
    let mut state = Reporter::default();
    state.start(Scope::System, 1);
    state.console(10);
    state.login_changed(11, false);
    state.console(11);
    assert_eq!(state.login, Some(Login { session: 11, active: Some(false) }));
    assert_eq!(state.generation, 2);
}

#[test]
fn reselecting_old_console_does_not_revive_adopted_logon() {
    let mut state = Reporter::default();
    state.start(Scope::System, 1);
    state.console(10);
    state.login_changed(10, true);
    state.login_changed(11, true);
    state.console(11);
    assert_eq!(state.login, Some(Login { session: 11, active: Some(true) }));
    assert_eq!(state.generation, 4);

    state.console(12);
    assert_eq!(state.login, Some(Login { session: 12, active: None }));
    assert_eq!(state.generation, 5);

    // Session 10's adopted active state was not kept pending.
    state.console(10);
    assert_eq!(state.login, Some(Login { session: 10, active: None }));
    assert_eq!(state.generation, 6);

    // Session 11's early logon was consumed by the first adoption.
    state.console(11);
    assert_eq!(state.login, Some(Login { session: 11, active: None }));
    assert_eq!(state.generation, 7);
}

#[test]
fn duplicate_logon_for_current_session_is_not_kept_pending() {
    let mut state = Reporter::default();
    state.start(Scope::System, 1);
    state.console(10);
    state.login_changed(10, true);
    state.login_changed(10, true);
    assert_eq!(state.generation, 2);
    assert!(state.sessions.is_empty());

    state.console(11);
    state.console(10);
    assert_eq!(state.login, Some(Login { session: 10, active: None }));
    assert_eq!(state.generation, 4);
}

#[test]
fn remembered_sessions_evict_oldest_not_smallest_and_bound_capacity() {
    let mut state = Reporter::default();
    state.start(Scope::System, 1);
    state.login_changed(500, true);
    for session in 1..64 {
        state.login_changed(session, true);
    }
    assert_eq!(state.sessions.len(), MAX_REMEMBERED_SESSIONS);

    // 500 is the oldest even though its ID is not the smallest.
    state.login_changed(600, true);
    assert_eq!(state.sessions.len(), MAX_REMEMBERED_SESSIONS);
    assert!(!state.sessions.iter().any(|&(id, _)| id == 500));
    assert!(state.sessions.iter().any(|&(id, _)| id == 1));
    assert!(state.sessions.iter().any(|&(id, _)| id == 600));

    // Updating a session replaces its entry and makes it recent.
    state.login_changed(1, false);
    state.login_changed(601, true);
    assert_eq!(state.sessions.len(), MAX_REMEMBERED_SESSIONS);
    assert!(state.sessions.iter().any(|&(id, active)| id == 1 && !active));
    assert!(!state.sessions.iter().any(|&(id, _)| id == 2));
    assert!(state.sessions.iter().any(|&(id, active)| id == 600 && active));
    assert!(state.sessions.iter().any(|&(id, active)| id == 601 && active));
}

#[test]
fn collector_fixture() {
    let rows = fixture::observations();
    assert_eq!(rows.lines().count(), 6);
    print!("{rows}");
}
