use super::organization::{Actor, Controller, OrganizationAuthority};

pub(super) fn controller(org: &str, issuer: &str, subject: &str, name: &str) -> Controller {
    Controller {
        actor: Actor {
            organization: org.to_owned(),
            issuer: issuer.to_owned(),
            subject: subject.to_owned(),
        },
        name: name.to_owned(),
    }
}

#[test]
fn only_registered_controllers_get_isolated_identities() {
    let mut authority = OrganizationAuthority::activate_synthetic();
    let primary = controller("org", "issuer", "subject", "controller");
    let alternatives = [
        controller("other-org", "issuer", "subject", "controller"),
        controller("org", "other-issuer", "subject", "controller"),
        controller("org", "issuer", "other-subject", "controller"),
        controller("org", "issuer", "subject", "other-controller"),
    ];
    assert!(authority.open_tab("primary", &primary).is_none());

    authority.register_controller(primary.clone());
    let tab = authority.open_tab("primary", &primary).unwrap();
    let key = *authority.identity(&tab).unwrap().public();

    for alternative in alternatives {
        assert!(authority.open_tab("primary", &alternative).is_none());
        assert!(authority.identity(&tab).unwrap().public() == &key);
        authority.register_controller(alternative.clone());
        let other = authority.open_tab("other", &alternative).unwrap();
        assert!(authority.identity(&other).unwrap().public() != &key);
    }

    authority.register_controller(primary.clone());
    let second = authority.open_tab("second", &primary).unwrap();
    assert!(authority.identity(&second).unwrap().public() == &key);
}

#[test]
fn synthetic_authorities_have_independent_state() {
    let mut first = OrganizationAuthority::activate_synthetic();
    let mut second = OrganizationAuthority::activate_synthetic();
    let controller = controller("org", "issuer", "subject", "controller");
    first.register_controller(controller.clone());
    let first_tab = first.open_tab("tab", &controller).unwrap();
    assert!(second.open_tab("tab", &controller).is_none());

    second.register_controller(controller.clone());
    let second_tab = second.open_tab("tab", &controller).unwrap();
    assert!(second.identity(&first_tab).is_none());
    assert!(first.identity(&second_tab).is_none());
    assert!(
        first.identity(&first_tab).unwrap().public()
            != second.identity(&second_tab).unwrap().public()
    );
}
