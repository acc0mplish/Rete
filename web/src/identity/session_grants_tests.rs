use std::time::{Duration, Instant};

use super::{
    organization::OrganizationAuthority, organization_tests::controller,
    session_grants::HANDOFF_TTL,
};

#[test]
fn handoff_matches_the_entire_scope_and_has_one_successful_use() {
    let mut authority = OrganizationAuthority::activate_synthetic();
    let primary = controller("org", "issuer", "subject", "controller");
    authority.register_controller(primary.clone());
    let tab = authority.open_tab("primary", &primary).unwrap();
    let now = Instant::now();
    let grant = authority.issue(&tab, "target", now).unwrap();
    assert!(
        authority
            .redeem(&grant, &tab, "other-target", now)
            .is_none()
    );

    let other_tab = authority.open_tab("other", &primary).unwrap();
    assert!(
        authority
            .redeem(&grant, &other_tab, "target", now)
            .is_none()
    );
    for alternative in [
        controller("other-org", "issuer", "subject", "controller"),
        controller("org", "other-issuer", "subject", "controller"),
        controller("org", "issuer", "other-subject", "controller"),
        controller("org", "issuer", "subject", "other-controller"),
    ] {
        authority.register_controller(alternative.clone());
        let other = authority.open_tab("other", &alternative).unwrap();
        assert!(authority.redeem(&grant, &other, "target", now).is_none());
    }

    let commands = authority.redeem(&grant, &tab, "target", now).unwrap();
    assert!(authority.redeem(&grant, &tab, "target", now).is_none());
    let other_grant = authority.issue(&tab, "other-target", now).unwrap();
    let other_commands = authority
        .redeem(&other_grant, &tab, "other-target", now)
        .unwrap();
    commands.try_send(()).unwrap();
    assert_eq!(authority.receive(&other_grant), None);
    assert_eq!(authority.receive(&grant), Some(()));
    assert_eq!(authority.counts(), (0, 2));
    drop(authority);
    assert!(commands.is_closed());
    assert!(other_commands.is_closed());
}

#[test]
fn grant_expires_at_boundary_and_disconnect_reclaims_live_entry() {
    let mut authority = OrganizationAuthority::activate_synthetic();
    let controller = controller("org", "issuer", "subject", "controller");
    authority.register_controller(controller.clone());
    let tab = authority.open_tab("tab", &controller).unwrap();
    let now = Instant::now();
    let expired = authority.issue(&tab, "target", now).unwrap();
    let accepted = authority.issue(&tab, "target", now).unwrap();
    let commands = authority
        .redeem(
            &accepted,
            &tab,
            "target",
            now + HANDOFF_TTL - Duration::from_millis(1),
        )
        .unwrap();

    let boundary = now + HANDOFF_TTL;
    assert!(
        authority
            .redeem(&expired, &tab, "target", boundary)
            .is_none()
    );
    assert_eq!(authority.counts(), (0, 1));
    commands.try_send(()).unwrap();
    assert_eq!(authority.receive(&accepted), Some(()));
    drop(commands);
    authority.cleanup(boundary);
    assert_eq!(authority.counts(), (0, 0));
    assert!(
        authority
            .redeem(&accepted, &tab, "target", boundary)
            .is_none()
    );
}

#[test]
fn grants_cannot_cross_authorities_with_matching_local_numbers() {
    let mut first = OrganizationAuthority::activate_synthetic();
    let mut second = OrganizationAuthority::activate_synthetic();
    let controller = controller("org", "issuer", "subject", "controller");
    first.register_controller(controller.clone());
    second.register_controller(controller.clone());
    let first_tab = first.open_tab("tab", &controller).unwrap();
    let second_tab = second.open_tab("tab", &controller).unwrap();
    let now = Instant::now();
    let first_grant = first.issue(&first_tab, "target", now).unwrap();
    let second_grant = second.issue(&second_tab, "target", now).unwrap();
    assert!(
        second
            .redeem(&first_grant, &second_tab, "target", now)
            .is_none()
    );
    let commands = second
        .redeem(&second_grant, &second_tab, "target", now)
        .unwrap();
    commands.try_send(()).unwrap();
    assert_eq!(second.receive(&first_grant), None);
    assert_eq!(second.receive(&second_grant), Some(()));
}
