use std::time::Instant;

use tokio::sync::mpsc::Sender;

use super::super::{
    login_epochs::LoginEpoch,
    organization::{OrganizationAuthority, Tab},
    session_grants::Grant,
};

pub(super) fn assert_rejects_foreign_epoch(foreign: &LoginEpoch) {
    let mut authority = OrganizationAuthority::activate_synthetic();
    let controller = foreign.controller();
    authority.register_controller(controller.clone());
    let local = authority.begin_login(controller).unwrap();
    assert_eq!(local.generation(), foreign.generation());
    assert!(local != *foreign);
    let tab = authority.open_tab("main", controller).unwrap();
    let now = Instant::now();
    let (pending, live, commands) = start(&mut authority, &tab, now);
    assert!(authority.open_tab_in_epoch("main", foreign).is_none());
    authority.logout_epoch(foreign);
    assert!(authority.identity(&tab).is_some());
    assert_alive(&mut authority, &tab, &pending, &live, &commands, now);
    let sibling = authority.open_tab_in_epoch("sibling", &local).unwrap();
    authority.logout_epoch(&local);
    assert!(authority.identity(&tab).is_none());
    assert!(authority.identity(&sibling).is_none());
    assert!(commands.is_closed());
}

pub(super) fn start(
    authority: &mut OrganizationAuthority,
    tab: &Tab,
    now: Instant,
) -> (Grant, Grant, Sender<()>) {
    let pending = authority.issue(tab, "target", now).unwrap();
    let live = authority.issue(tab, "target", now).unwrap();
    let commands = authority.redeem(&live, tab, "target", now).unwrap();
    commands.try_send(()).unwrap();
    (pending, live, commands)
}

pub(super) fn assert_stale(
    authority: &mut OrganizationAuthority,
    tab: &Tab,
    pending: &Grant,
    live: &Grant,
    commands: &Sender<()>,
    now: Instant,
) {
    assert!(authority.identity(tab).is_none());
    assert!(authority.issue(tab, "target", now).is_none());
    assert!(authority.redeem(pending, tab, "target", now).is_none());
    assert!(authority.redeem(live, tab, "target", now).is_none());
    assert!(commands.is_closed());
    assert_eq!(authority.receive(live), None);
}

pub(super) fn assert_alive(
    authority: &mut OrganizationAuthority,
    tab: &Tab,
    pending: &Grant,
    live: &Grant,
    commands: &Sender<()>,
    now: Instant,
) {
    assert!(!commands.is_closed());
    assert_eq!(authority.receive(live), Some(()));
    assert!(authority.redeem(pending, tab, "target", now).is_some());
}
