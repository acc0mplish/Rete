use super::{Reporter, Scope, fixture};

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
fn collector_fixture() {
    let rows = fixture::observations();
    assert_eq!(rows.lines().count(), 6);
    print!("{rows}");
}
