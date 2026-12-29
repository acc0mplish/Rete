use std::time::Instant;

use super::{
    login_epochs::LoginEpochs, organization::OrganizationAuthority, organization_tests::controller,
};

#[path = "login_epoch_fixture.rs"]
mod login_epoch_fixture;

use self::login_epoch_fixture::{assert_alive, assert_rejects_foreign_epoch, assert_stale, start};

#[test]
fn identical_logins_do_not_transfer_between_live_or_recreated_authorities() {
    let primary = controller("org", "issuer", "subject", "controller");
    let mut issuer = OrganizationAuthority::activate_synthetic();
    issuer.register_controller(primary.clone());
    let foreign = issuer.begin_login(&primary).unwrap();
    assert_rejects_foreign_epoch(&foreign);
    assert!(issuer.open_tab_in_epoch("main", &foreign).is_some());
    drop(issuer);
    assert_rejects_foreign_epoch(&foreign);
}

#[test]
fn epochs_are_monotonic_and_end_only_the_current_generation() {
    let mut epochs = LoginEpochs::default();
    let primary = controller("org", "issuer", "subject", "controller");
    let first = epochs.begin(&primary).unwrap();
    let second = epochs.begin(&primary).unwrap();
    assert_ne!(first.generation(), second.generation());
    assert!(!epochs.is_current(&first));
    epochs.end(&first);
    assert!(epochs.is_current(&second));
    epochs.end(&second);
    assert!(!epochs.is_current(&second));
    epochs.retain_controllers(|controller| controller != &primary);
}

#[test]
fn epochs_bind_a_registered_controller_to_its_authorized_actor() {
    let mut authority = OrganizationAuthority::activate_synthetic();
    let primary = controller("org", "issuer", "subject", "controller");
    let other = controller("org", "issuer", "other-subject", "controller");
    assert!(authority.begin_login(&primary).is_none());
    authority.register_controller(primary.clone());
    let epoch = authority.begin_login(&primary).unwrap();
    assert!(epoch.controller() == &primary);
    assert!(epoch.actor() == &primary.actor);
    let tab = authority.open_tab_in_epoch("tab", &epoch).unwrap();
    let key = *authority.identity(&tab).unwrap().public();
    assert!(authority.open_tab_in_epoch("sibling", &epoch).is_some());
    assert!(authority.begin_login(&other).is_none());
    authority.register_controller(other.clone());
    let other_epoch = authority.begin_login(&other).unwrap();
    let other_tab = authority.open_tab_in_epoch("other", &other_epoch).unwrap();
    assert_ne!(*authority.identity(&other_tab).unwrap().public(), key);
    assert_eq!(*authority.identity(&tab).unwrap().public(), key);
    assert_eq!(authority.counts(), (0, 0));
}

#[test]
fn relogin_revokes_prior_epoch_tabs_handoffs_and_sessions_only() {
    let mut authority = OrganizationAuthority::activate_synthetic();
    let primary = controller("org", "issuer", "subject", "controller");
    let sibling = controller("org", "issuer", "subject", "other-controller");
    let outsider = controller("other-org", "issuer", "subject", "controller");
    for item in [&primary, &sibling, &outsider] {
        authority.register_controller(item.clone());
    }
    let first = authority.begin_login(&primary).unwrap();
    let old = authority.open_tab_in_epoch("old", &first).unwrap();
    let key = *authority.identity(&old).unwrap().public();
    let now = Instant::now();
    let (old_pending, old_live, old_commands) = start(&mut authority, &old, now);
    let sibling_epoch = authority.begin_login(&sibling).unwrap();
    let sibling_tab = authority
        .open_tab_in_epoch("sibling", &sibling_epoch)
        .unwrap();
    let (sibling_pending, sibling_live, sibling_commands) =
        start(&mut authority, &sibling_tab, now);
    let outsider_epoch = authority.begin_login(&outsider).unwrap();
    let outsider_tab = authority.open_tab_in_epoch("out", &outsider_epoch).unwrap();
    let (outsider_pending, outsider_live, outsider_commands) =
        start(&mut authority, &outsider_tab, now);
    let second = authority.begin_login(&primary).unwrap();
    assert_ne!(second.generation(), first.generation());
    assert_stale(
        &mut authority,
        &old,
        &old_pending,
        &old_live,
        &old_commands,
        now,
    );
    assert!(authority.open_tab_in_epoch("stale", &first).is_none());
    let current = authority.open_tab_in_epoch("current", &second).unwrap();
    assert_eq!(*authority.identity(&current).unwrap().public(), key);
    assert_alive(
        &mut authority,
        &sibling_tab,
        &sibling_pending,
        &sibling_live,
        &sibling_commands,
        now,
    );
    assert_alive(
        &mut authority,
        &outsider_tab,
        &outsider_pending,
        &outsider_live,
        &outsider_commands,
        now,
    );
}

#[test]
fn logout_matches_the_login_epoch_and_preserves_unrelated_sessions() {
    let mut authority = OrganizationAuthority::activate_synthetic();
    let primary = controller("org", "issuer", "subject", "controller");
    let other_controller = controller("org", "issuer", "subject", "other-controller");
    let other_actor = controller("org", "issuer", "other-subject", "controller");
    for item in [&primary, &other_controller, &other_actor] {
        authority.register_controller(item.clone());
    }
    let first = authority.begin_login(&primary).unwrap();
    let old = authority.open_tab_in_epoch("old", &first).unwrap();
    let now = Instant::now();
    let (old_pending, old_live, old_commands) = start(&mut authority, &old, now);
    let other_epoch = authority.begin_login(&other_controller).unwrap();
    let other_tab = authority.open_tab_in_epoch("other", &other_epoch).unwrap();
    let (other_pending, other_live, other_commands) = start(&mut authority, &other_tab, now);
    let actor_epoch = authority.begin_login(&other_actor).unwrap();
    let actor_tab = authority.open_tab_in_epoch("actor", &actor_epoch).unwrap();
    let (actor_pending, actor_live, actor_commands) = start(&mut authority, &actor_tab, now);
    let second = authority.begin_login(&primary).unwrap();
    let current = authority.open_tab_in_epoch("current", &second).unwrap();
    let (current_pending, current_live, current_commands) = start(&mut authority, &current, now);
    assert_stale(
        &mut authority,
        &old,
        &old_pending,
        &old_live,
        &old_commands,
        now,
    );
    authority.logout(&old);
    assert!(authority.identity(&current).is_some());
    assert!(!current_commands.is_closed());
    assert_eq!(authority.receive(&current_live), Some(()));
    let sibling = authority.open_tab_in_epoch("sibling", &second).unwrap();
    let sibling_grant = authority.issue(&sibling, "target", now).unwrap();
    authority.logout(&sibling);
    assert!(authority.identity(&current).is_none());
    assert!(authority.identity(&sibling).is_none());
    assert!(
        authority
            .redeem(&current_pending, &current, "target", now)
            .is_none()
    );
    assert!(
        authority
            .redeem(&current_live, &current, "target", now)
            .is_none()
    );
    assert!(
        authority
            .redeem(&sibling_grant, &sibling, "target", now)
            .is_none()
    );
    assert!(current_commands.is_closed());
    assert!(authority.open_tab_in_epoch("late", &second).is_none());
    assert_alive(
        &mut authority,
        &other_tab,
        &other_pending,
        &other_live,
        &other_commands,
        now,
    );
    assert_alive(
        &mut authority,
        &actor_tab,
        &actor_pending,
        &actor_live,
        &actor_commands,
        now,
    );
}
