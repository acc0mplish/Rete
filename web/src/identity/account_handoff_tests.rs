use std::time::Instant;

use super::{
    organization::{OrganizationAuthority, Tab},
    organization_tests::controller,
    session_grants::Grant,
};

fn start(
    authority: &mut OrganizationAuthority,
    tab: &Tab,
    now: Instant,
) -> (Grant, Grant, tokio::sync::mpsc::Sender<()>) {
    let pending = authority.issue(tab, "target", now).unwrap();
    let live = authority.issue(tab, "target", now).unwrap();
    let commands = authority.redeem(&live, tab, "target", now).unwrap();
    commands.try_send(()).unwrap();
    (pending, live, commands)
}

#[test]
fn old_tabs_and_one_time_handoffs_cannot_survive_relogin() {
    let mut authority = OrganizationAuthority::activate_synthetic();
    let first = controller("org", "issuer", "subject", "controller");
    let second = controller("org", "issuer", "other-subject", "controller");
    authority.register_controller(first.clone());
    authority.register_controller(second.clone());

    let epoch = authority.begin_login(&first).unwrap();
    let old = authority.open_tab_in_epoch("main", &epoch).unwrap();
    let now = Instant::now();
    let (pending, live, commands) = start(&mut authority, &old, now);

    let next = authority.begin_login(&first).unwrap();
    let current = authority.open_tab_in_epoch("main", &next).unwrap();
    assert!(authority.identity(&old).is_none());
    assert!(authority.issue(&old, "target", now).is_none());
    assert!(authority.redeem(&pending, &old, "target", now).is_none());
    assert!(authority.redeem(&live, &old, "target", now).is_none());
    assert!(
        authority
            .redeem(&pending, &current, "target", now)
            .is_none()
    );
    assert!(authority.redeem(&live, &current, "target", now).is_none());
    assert!(commands.is_closed());
    assert_eq!(authority.receive(&live), None);

    let new_grant = authority.issue(&current, "target", now).unwrap();
    let new_commands = authority
        .redeem(&new_grant, &current, "target", now)
        .unwrap();
    new_commands.try_send(()).unwrap();
    assert_eq!(authority.receive(&new_grant), Some(()));
    assert!(
        authority
            .redeem(&pending, &current, "target", now)
            .is_none()
    );

    // A stale logout notification from the replaced tab does not end the account.
    authority.logout(&old);
    assert!(authority.identity(&current).is_some());
    assert!(!new_commands.is_closed());

    // Switching the same tab to another actor leaves the previous epoch stale
    // and old notifications cannot terminate the replacement account.
    let other_epoch = authority.begin_login(&second).unwrap();
    let replacement = authority.open_tab_in_epoch("main", &other_epoch).unwrap();
    let (other_pending, other_live, other_commands) = start(&mut authority, &replacement, now);
    authority.logout(&current);
    assert!(authority.identity(&current).is_none());
    assert!(authority.identity(&replacement).is_some());
    assert!(!other_commands.is_closed());
    assert_eq!(authority.receive(&other_live), Some(()));
    assert!(
        authority
            .redeem(&other_pending, &replacement, "target", now)
            .is_some()
    );
}

#[test]
fn explicit_logout_and_role_revocation_preserve_unrelated_and_personal_state() {
    let personal = super::load(None);
    let personal_key = *personal.public();
    let mut authority = OrganizationAuthority::activate_synthetic();
    let primary = controller("org", "issuer", "subject", "controller");
    let sibling = controller("org", "issuer", "subject", "other-controller");
    let other = controller("org", "issuer", "other-subject", "controller");
    for controller in [&primary, &sibling, &other] {
        authority.register_controller(controller.clone());
    }

    let now = Instant::now();
    let primary_tab = authority.open_tab("primary", &primary).unwrap();
    let sibling_tab = authority.open_tab("sibling", &sibling).unwrap();
    let other_tab = authority.open_tab("other", &other).unwrap();
    let (primary_pending, primary_live, primary_commands) =
        start(&mut authority, &primary_tab, now);
    let (sibling_pending, sibling_live, sibling_commands) =
        start(&mut authority, &sibling_tab, now);
    let (other_pending, other_live, other_commands) = start(&mut authority, &other_tab, now);

    authority.logout(&primary_tab);
    assert!(authority.identity(&primary_tab).is_none());
    assert!(
        authority
            .redeem(&primary_pending, &primary_tab, "target", now)
            .is_none()
    );
    assert!(
        authority
            .redeem(&primary_live, &primary_tab, "target", now)
            .is_none()
    );
    assert!(primary_commands.is_closed());
    assert!(!sibling_commands.is_closed());
    assert_eq!(authority.receive(&sibling_live), Some(()));
    assert!(
        authority
            .redeem(&sibling_pending, &sibling_tab, "target", now)
            .is_some()
    );

    authority.revoke_role(&primary.actor);
    assert!(authority.identity(&sibling_tab).is_none());
    assert!(
        authority
            .redeem(&sibling_live, &sibling_tab, "target", now)
            .is_none()
    );
    assert!(sibling_commands.is_closed());
    assert!(authority.open_tab("primary", &primary).is_none());
    assert!(!other_commands.is_closed());
    assert_eq!(authority.receive(&other_live), Some(()));
    assert!(
        authority
            .redeem(&other_pending, &other_tab, "target", now)
            .is_some()
    );

    authority.register_controller(primary.clone());
    let relogin = authority.open_tab("primary", &primary).unwrap();
    assert!(authority.identity(&relogin).is_some());
    assert!(
        authority
            .redeem(&sibling_pending, &relogin, "target", now)
            .is_none()
    );
    assert_eq!(*personal.public(), personal_key);
    assert_ne!(
        *authority.identity(&relogin).unwrap().public(),
        personal_key
    );
}
