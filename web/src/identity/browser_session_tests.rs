use axum::{
    http::{
        HeaderMap, HeaderValue, StatusCode,
        header::{CACHE_CONTROL, COOKIE, SET_COOKIE},
    },
    response::Response,
};

use super::browser_session::BrowserSessions;

pub(super) fn cookie_headers(cookie: &str) -> HeaderMap {
    let mut headers = HeaderMap::new();
    headers.insert(COOKIE, cookie.parse().unwrap());
    headers
}

pub(super) fn session_cookie(response: Response) -> String {
    assert_eq!(response.status(), StatusCode::NO_CONTENT);
    assert_eq!(response.headers()[CACHE_CONTROL], "no-store");
    assert_eq!(response.headers().get_all(SET_COOKIE).iter().count(), 1);
    let value = response.headers()[SET_COOKIE].to_str().unwrap();
    let (pair, attributes) = value.split_once(';').unwrap();
    let id = pair.strip_prefix("__Host-rete_org=").unwrap();
    assert_eq!(id.len(), 64);
    assert!(id.bytes().all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f')));
    assert_eq!(attributes, " Path=/; Secure; HttpOnly; SameSite=Strict");
    pair.to_owned()
}

pub(super) fn assert_expired(response: Response) {
    assert_eq!(response.status(), StatusCode::NO_CONTENT);
    assert_eq!(response.headers()[CACHE_CONTROL], "no-store");
    assert_eq!(response.headers().get_all(SET_COOKIE).iter().count(), 1);
    assert_eq!(
        response.headers()[SET_COOKIE],
        "__Host-rete_org=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0"
    );
}

#[test]
fn provider_and_registration_required_before_cookie_rotation() {
    use super::organization_tests::controller;

    let registered = controller("org", "issuer", "alice", "desk");
    let unregistered = controller("org", "issuer", "bob", "desk");
    let mut browser =
        BrowserSessions::synthetic([("alice", registered.clone()), ("bob", unregistered)]);
    browser.authority.register_controller(registered);
    let first = session_cookie(browser.login(&HeaderMap::new(), Some("alice")));
    let mut request = cookie_headers(&first);
    request.insert("x-synthetic-login", HeaderValue::from_static("alice"));
    for (assertion, status) in [
        (None, StatusCode::UNAUTHORIZED),
        (Some("unknown"), StatusCode::UNAUTHORIZED),
        (Some("bob"), StatusCode::FORBIDDEN),
    ] {
        let response = browser.login(&request, assertion);
        assert_eq!(response.status(), status);
        assert!(!response.headers().contains_key(SET_COOKIE));
        assert!(browser.account(&request).is_some());
    }

    let old_tab = browser.open_tab(&request, "main").unwrap();
    let second = session_cookie(browser.login(&request, Some("alice")));
    assert_ne!(first, second);
    assert!(browser.account(&request).is_none());
    assert!(browser.authority.identity(&old_tab).is_none());
    assert_eq!(browser.logout(&request).status(), StatusCode::UNAUTHORIZED);

    let current = cookie_headers(&second);
    let replay = browser.login(&request, Some("alice"));
    assert_eq!(replay.status(), StatusCode::UNAUTHORIZED);
    assert!(!replay.headers().contains_key(SET_COOKIE));
    assert!(browser.account(&current).is_some());
    let mut duplicate = current.clone();
    duplicate.append(COOKIE, second.parse().unwrap());
    assert!(browser.account(&duplicate).is_none());
    assert_eq!(browser.logout(&duplicate).status(), StatusCode::UNAUTHORIZED);
    assert!(
        browser
            .account(&cookie_headers("__Host-rete_org=unknown"))
            .is_none()
    );
    assert!(browser.account(&current).is_some());
}

#[test]
fn competing_replacements_consume_one_cookie_once() {
    use super::organization_tests::controller;

    // Exercise both serializations of the two requests sharing the same cookie.
    for (winner, loser) in [("a", "b"), ("b", "a")] {
        let a = controller("org", "issuer", "alice", "a");
        let b = controller("org", "issuer", "alice", "b");
        let mut browser = BrowserSessions::synthetic([("a", a.clone()), ("b", b.clone())]);
        browser.authority.register_controller(a);
        browser.authority.register_controller(b);
        let first = session_cookie(browser.login(&HeaderMap::new(), Some("a")));
        let shared = cookie_headers(&first);
        let next = session_cookie(browser.login(&shared, Some(winner)));
        let current = cookie_headers(&next);
        let tab = browser.open_tab(&current, "active").unwrap();
        let history = browser.account(&current).unwrap().2.to_vec();
        let rejected = browser.login(&shared, Some(loser));
        assert_eq!(rejected.status(), StatusCode::UNAUTHORIZED);
        assert!(!rejected.headers().contains_key(SET_COOKIE));
        assert!(browser.authority.identity(&tab).is_some());
        assert_eq!(browser.account(&current).unwrap().2, history.as_slice());
        assert!(browser.account(&shared).is_none());
    }
}

#[cfg(unix)]
#[tokio::test(flavor = "current_thread")]
async fn browser_lifecycle_cancels_existing_sockets_and_pending_grants() {
    use std::time::Instant;

    use super::{
        organization_tests::controller,
        socket_fixture::{TARGET, View},
    };

    let alice = controller("org", "issuer", "alice", "desk");
    let bob = controller("org", "issuer", "bob", "desk");
    let other = controller("org", "issuer", "other", "desk");
    let mut browser = BrowserSessions::synthetic([
        ("alice", alice.clone()),
        ("bob", bob.clone()),
        ("other", other.clone()),
    ]);
    for controller in [&alice, &bob, &other] {
        browser.authority.register_controller(controller.clone());
    }

    let mut request = HeaderMap::new();
    let other_cookie = session_cookie(browser.login(&request, Some("other")));
    let other_tab = browser
        .open_tab(&cookie_headers(&other_cookie), "main")
        .unwrap();
    let now = Instant::now();
    let mut unaffected = View::open(&mut browser.authority, other_tab, now);

    let alice_cookie = session_cookie(browser.login(&request, Some("alice")));
    request = cookie_headers(&alice_cookie);
    let tab = browser.open_tab(&request, "main").unwrap();
    let sibling = browser.open_tab(&request, "sibling").unwrap();
    let mut switched = View::open(&mut browser.authority, tab, now);
    switched.assert_open(&browser.authority).await;
    assert!(
        browser
            .authority
            .redeem(&switched.pending, &unaffected.tab, TARGET, now)
            .is_none()
    );
    switched.queue_pending(&browser.authority);
    let bob_cookie = session_cookie(browser.login(&request, Some("bob")));
    switched.assert_revoked(&mut browser.authority, now).await;
    assert!(browser.authority.identity(&sibling).is_none());
    assert!(browser.open_tab(&request, "main").is_none());
    unaffected.assert_open(&browser.authority).await;

    assert_eq!(browser.logout(&request).status(), StatusCode::UNAUTHORIZED);
    request = cookie_headers(&bob_cookie);
    let tab = browser.open_tab(&request, "main").unwrap();
    let mut logged_out = View::open(&mut browser.authority, tab, now);
    logged_out.assert_open(&browser.authority).await;
    logged_out.queue_pending(&browser.authority);
    assert_expired(browser.logout(&request));
    logged_out.assert_revoked(&mut browser.authority, now).await;
    assert!(browser.account(&request).is_none());
    unaffected.assert_open(&browser.authority).await;

    let next = session_cookie(browser.login(&HeaderMap::new(), Some("bob")));
    request = cookie_headers(&next);
    let tab = browser.open_tab(&request, "main").unwrap();
    let mut revoked = View::open(&mut browser.authority, tab, now);
    revoked.assert_open(&browser.authority).await;
    revoked.queue_pending(&browser.authority);
    browser.revoke(&bob.actor);
    revoked.assert_revoked(&mut browser.authority, now).await;
    assert!(browser.account(&request).is_none());
    assert_eq!(
        browser.login(&request, Some("bob")).status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        browser.login(&HeaderMap::new(), Some("bob")).status(),
        StatusCode::FORBIDDEN
    );
    unaffected.assert_open(&browser.authority).await;
    assert_eq!(browser.authority.counts(), (1, 1));
    assert!(
        browser
            .authority
            .redeem(&unaffected.pending, &unaffected.tab, TARGET, now)
            .is_some()
    );
}
