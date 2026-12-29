use std::time::Instant;

use tokio::sync::mpsc::{Sender, error::TrySendError};

use super::{
    organization::{OrganizationAuthority, Tab},
    organization_tests::controller,
    session_grants::Grant,
};

fn start(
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

fn assert_revoked(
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
    assert!(matches!(
        commands.try_send(()),
        Err(TrySendError::Closed(()))
    ));
    assert_eq!(authority.receive(live), None);
}

#[test]
fn account_replacement_revokes_only_the_replaced_tab() {
    let mut authority = OrganizationAuthority::activate_synthetic();
    let first = controller("org", "issuer", "first", "controller");
    let second = controller("org", "issuer", "second", "controller");
    authority.register_controller(first.clone());
    authority.register_controller(second.clone());
    let old = authority.open_tab("tab", &first).unwrap();
    let sibling = authority.open_tab("sibling", &first).unwrap();
    let now = Instant::now();
    let (pending, live, commands) = start(&mut authority, &old, now);
    let (other_pending, other_live, other_commands) = start(&mut authority, &sibling, now);

    let replacement = authority.open_tab("tab", &second).unwrap();
    assert_revoked(&mut authority, &old, &pending, &live, &commands, now);
    assert!(
        authority
            .redeem(&pending, &replacement, "target", now)
            .is_none()
    );
    assert!(
        authority
            .redeem(&live, &replacement, "target", now)
            .is_none()
    );
    assert_eq!(authority.counts(), (1, 1));
    authority.logout(&old);
    assert!(authority.identity(&replacement).is_some());
    assert!(!other_commands.is_closed());
    assert_eq!(authority.receive(&other_live), Some(()));
    assert!(
        authority
            .redeem(&other_pending, &sibling, "target", now)
            .is_some()
    );
}

#[test]
fn logout_and_same_account_relogin_do_not_restore_old_authority() {
    let mut authority = OrganizationAuthority::activate_synthetic();
    let controller = controller("org", "issuer", "subject", "controller");
    authority.register_controller(controller.clone());
    let old = authority.open_tab("tab", &controller).unwrap();
    let now = Instant::now();
    let (pending, live, commands) = start(&mut authority, &old, now);

    authority.logout(&old);
    assert_revoked(&mut authority, &old, &pending, &live, &commands, now);
    assert_eq!(authority.counts(), (0, 0));
    let current = authority.open_tab("tab", &controller).unwrap();
    assert!(
        authority
            .redeem(&pending, &current, "target", now)
            .is_none()
    );
    assert!(authority.redeem(&live, &current, "target", now).is_none());
    let (pending, live, commands) = start(&mut authority, &current, now);
    let newest = authority.open_tab("tab", &controller).unwrap();
    assert_revoked(&mut authority, &current, &pending, &live, &commands, now);
    assert!(authority.redeem(&pending, &newest, "target", now).is_none());
    assert!(authority.issue(&newest, "target", now).is_some());
}

#[test]
fn role_revocation_closes_all_actor_resources_and_preserves_other_scopes() {
    let mut authority = OrganizationAuthority::activate_synthetic();
    let primary = controller("org", "issuer", "subject", "controller");
    let sibling = controller("org", "issuer", "subject", "other-controller");
    authority.register_controller(primary.clone());
    authority.register_controller(sibling.clone());
    let tab = authority.open_tab("primary", &primary).unwrap();
    let sibling_tab = authority.open_tab("sibling", &sibling).unwrap();
    let previous_key = *authority.identity(&tab).unwrap().public();
    let now = Instant::now();
    let (pending, live, commands) = start(&mut authority, &tab, now);
    let (sibling_pending, sibling_live, sibling_commands) =
        start(&mut authority, &sibling_tab, now);

    let mut unaffected = Vec::new();
    for (index, other) in [
        controller("other-org", "issuer", "subject", "controller"),
        controller("org", "other-issuer", "subject", "controller"),
        controller("org", "issuer", "other-subject", "controller"),
    ]
    .into_iter()
    .enumerate()
    {
        authority.register_controller(other.clone());
        let other_tab = authority
            .open_tab(&format!("other-{index}"), &other)
            .unwrap();
        let resources = start(&mut authority, &other_tab, now);
        unaffected.push((other_tab, resources));
    }

    authority.revoke_role(&primary.actor);
    assert_revoked(&mut authority, &tab, &pending, &live, &commands, now);
    assert_revoked(
        &mut authority,
        &sibling_tab,
        &sibling_pending,
        &sibling_live,
        &sibling_commands,
        now,
    );
    assert_eq!(authority.counts(), (3, 3));
    assert!(authority.open_tab("primary", &primary).is_none());
    assert!(authority.open_tab("sibling", &sibling).is_none());
    for (tab, (pending, live, commands)) in unaffected {
        assert!(!commands.is_closed());
        assert_eq!(authority.receive(&live), Some(()));
        assert!(authority.redeem(&pending, &tab, "target", now).is_some());
    }

    authority.register_controller(primary.clone());
    let current = authority.open_tab("primary", &primary).unwrap();
    assert!(authority.identity(&current).unwrap().public() != &previous_key);
    assert!(
        authority
            .redeem(&pending, &current, "target", now)
            .is_none()
    );
    assert!(authority.redeem(&live, &current, "target", now).is_none());
}
