use std::time::Instant;

use axum::http::{HeaderMap, StatusCode, header::SET_COOKIE};
use rete_link::secure::Identity;

use super::{
    browser_session_tests::{assert_expired, cookie_headers, session_cookie},
    organization_runtime::{OrganizationRuntime, PreverifiedLogin},
    organization_tests::controller,
};

#[test]
fn fixed_registration_and_multi_tab_replacement() {
    let registered = controller("org", "issuer", "alice", "desk");
    let identity = Identity::generate();
    let public = *identity.public();
    let mut runtime = OrganizationRuntime::new(registered.clone(), identity).unwrap();
    let verified = || Some(PreverifiedLogin::from_authenticated_controller(registered.clone()));
    let first = session_cookie(runtime.login(&HeaderMap::new(), verified()));
    let headers = cookie_headers(&first);
    let (actor, key, _) = runtime.account(&headers).unwrap();
    assert!(*actor == registered.actor);
    assert_eq!(*key, public);

    for wrong in [
        controller("other", "issuer", "alice", "desk"),
        controller("org", "other", "alice", "desk"),
        controller("org", "issuer", "bob", "desk"),
        controller("org", "issuer", "alice", "laptop"),
    ] {
        let denied = runtime.login(&headers, Some(PreverifiedLogin::from_authenticated_controller(wrong)));
        assert_eq!(denied.status(), StatusCode::UNAUTHORIZED);
        assert!(!denied.headers().contains_key(SET_COOKIE));
        assert!(runtime.account(&headers).is_some());
    }
    assert_eq!(runtime.login(&headers, None).status(), StatusCode::UNAUTHORIZED);

    let now = Instant::now();
    let main = runtime.open_tab(&headers, "main").unwrap();
    let sibling = runtime.open_tab(&headers, "sibling").unwrap();
    assert!(runtime.approved_account(&headers, &main, &main));
    assert!(!runtime.approved_account(&headers, &sibling, &main));
    assert!(!runtime.approved_account(&HeaderMap::new(), &main, &main));
    let pending = runtime.issue(&main, "view", now).unwrap();
    let live = runtime.issue(&sibling, "view", now).unwrap();
    assert!(runtime.redeem(&live, &main, "view", now).is_none());
    let commands = runtime.redeem(&live, &sibling, "view", now).unwrap();
    assert!(runtime.redeem(&live, &sibling, "view", now).is_none());
    commands.try_send(()).unwrap();
    assert_eq!(runtime.receive(&live), Some(()));

    let replacement = session_cookie(runtime.login(&headers, verified()));
    assert_ne!(first, replacement);
    assert!(runtime.account(&headers).is_none());
    assert!(!runtime.approved_account(&headers, &main, &main));
    assert!(runtime.open_tab(&headers, "main").is_none());
    assert!(runtime.redeem(&pending, &main, "view", now).is_none());
    assert!(commands.is_closed());
    let replay = runtime.login(&headers, verified());
    assert_eq!(replay.status(), StatusCode::UNAUTHORIZED);
    assert!(!replay.headers().contains_key(SET_COOKIE));

    let current = cookie_headers(&replacement);
    assert!(!runtime.approved_account(&current, &main, &main));
    assert_expired(runtime.logout(&current));
    assert!(runtime.account(&current).is_none());

    let latest = cookie_headers(&session_cookie(runtime.login(&HeaderMap::new(), verified())));
    let tab = runtime.open_tab(&latest, "main").unwrap();
    let grant = runtime.issue(&tab, "view", now).unwrap();
    let commands = runtime.redeem(&grant, &tab, "view", now).unwrap();
    runtime.revoke_role();
    assert!(commands.is_closed());
    assert!(runtime.account(&latest).is_none());
    let revoked = runtime.login(&HeaderMap::new(), verified());
    assert_eq!(revoked.status(), StatusCode::FORBIDDEN);
    assert!(!revoked.headers().contains_key(SET_COOKIE));
}

#[test]
fn blank_registration_is_rejected() {
    let invalid = controller("org", "issuer", " ", "desk");
    assert!(OrganizationRuntime::new(invalid, Identity::generate()).is_none());
}

#[test]
fn disabled_registration_closes_live_and_pending_access() {
    let device = controller("org", "issuer", "alice", "desk");
    let mut runtime = OrganizationRuntime::new(device.clone(), Identity::generate()).unwrap();
    let verified = || Some(PreverifiedLogin::from_authenticated_controller(device.clone()));
    let headers = cookie_headers(&session_cookie(runtime.login(&HeaderMap::new(), verified())));
    let tab = runtime.open_tab(&headers, "main").unwrap();
    let other = runtime.open_tab(&headers, "other").unwrap();
    let now = Instant::now();
    let live = runtime.issue(&tab, "view", now).unwrap();
    let pending = runtime.issue(&other, "view", now).unwrap();
    let session = runtime.redeem(&live, &tab, "view", now).unwrap();
    runtime.disable();
    assert!(session.is_closed());
    assert!(!runtime.approved_account(&headers, &tab, &tab));
    assert!(runtime.redeem(&pending, &other, "view", now).is_none());
    assert_eq!(runtime.login(&HeaderMap::new(), verified()).status(), StatusCode::FORBIDDEN);
}
