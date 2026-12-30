use std::{path::Path, sync::Arc};

use axum::{
    body::Body,
    http::{
        Request, StatusCode,
        header::{AUTHORIZATION, COOKIE, SET_COOKIE},
    },
};
use rete_link::{LinkConfig, secure::Identity};
use tower::ServiceExt;

use super::{
    browser_session::BrowserSessions,
    browser_session_tests::{assert_expired, cookie_headers, session_cookie},
    organization_tests::controller,
};

#[tokio::test]
async fn account_history_and_personal_cookie_remain_isolated() {
    let primary = controller("org", "issuer", "alice", "desk");
    let laptop = controller("org", "issuer", "alice", "laptop");
    let others = [
        controller("org", "issuer", "bob", "desk"),
        controller("org", "other-issuer", "alice", "desk"),
        controller("other-org", "issuer", "alice", "desk"),
    ];
    let mut browser = BrowserSessions::synthetic([
        ("primary", primary.clone()),
        ("laptop", laptop.clone()),
        ("subject", others[0].clone()),
        ("issuer", others[1].clone()),
        ("org", others[2].clone()),
    ]);
    for device in [&primary, &laptop].into_iter().chain(others.iter()) {
        browser.authority.register_controller(device.clone());
    }

    let personal_router = crate::http::router(
        Arc::new(crate::http::App {
            link: Arc::new(
                LinkConfig::new(
                    "synthetic.invalid:4433",
                    &"ab".repeat(32),
                    "personal",
                    "test",
                )
                .unwrap(),
            ),
            organization_trust: None,
            relay_trust_file: None,
            auth: Some(crate::auth::Auth::new("secret".into())),
            identity: Identity::generate(),
            branding: Arc::new(crate::branding::Branding::base()),
        }),
        Path::new("."),
    );
    let request = || Request::builder().uri("/api/management/trust");
    let personal_login = personal_router
        .clone()
        .oneshot(
            request()
                .header(AUTHORIZATION, "Basic dXNlcjpzZWNyZXQ=")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(personal_login.status(), StatusCode::OK);
    let personal = personal_login.headers()[SET_COOKIE]
        .to_str()
        .unwrap()
        .split(';')
        .next()
        .unwrap();
    assert!(personal.starts_with("rete_auth="));

    let personal_headers = cookie_headers(personal);
    assert!(browser.account(&personal_headers).is_none());
    let first = session_cookie(browser.login(&personal_headers, Some("primary")));
    let initial = cookie_headers(&format!("{first}; {personal}"));
    let key = *browser.account(&initial).unwrap().1;
    let next = session_cookie(browser.login(&initial, Some("laptop")));
    let combined = cookie_headers(&format!("{personal}; {next}"));
    let (actor, laptop_key, history) = browser.account(&combined).unwrap();
    assert!(*actor == primary.actor);
    assert_ne!(*laptop_key, key);
    assert_eq!(history, &["laptop", "desk"]);
    assert!(browser.account(&initial).is_none());

    let mut independent = Vec::new();
    for (assertion, device) in ["subject", "issuer", "org"].into_iter().zip(others.iter()) {
        let cookie = session_cookie(browser.login(&personal_headers, Some(assertion)));
        let headers = cookie_headers(&cookie);
        let (actor, public_key, history) = browser.account(&headers).unwrap();
        assert!(*actor == device.actor);
        assert_ne!(*public_key, key);
        assert_eq!(history, &["desk"]);
        independent.push(headers);
    }

    let org_only = personal_router
        .clone()
        .oneshot(
            request()
                .header(COOKIE, next.as_str())
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(org_only.status(), StatusCode::UNAUTHORIZED);
    assert_expired(browser.logout(&combined));
    assert!(browser.account(&combined).is_none());
    let repeated = session_cookie(browser.login(&personal_headers, Some("primary")));
    let repeated_headers = cookie_headers(&repeated);
    let (_, public_key, history) = browser.account(&repeated_headers).unwrap();
    assert_eq!(*public_key, key);
    assert_eq!(history, &["desk", "laptop"]);

    let sibling = session_cookie(browser.login(&personal_headers, Some("laptop")));
    let sibling_headers = cookie_headers(&sibling);
    browser.revoke(&primary.actor);
    assert!(browser.account(&repeated_headers).is_none());
    assert!(browser.account(&sibling_headers).is_none());
    for headers in independent {
        assert!(browser.account(&headers).is_some());
    }
    browser.authority.register_controller(primary);
    let restored = session_cookie(browser.login(&personal_headers, Some("primary")));
    assert_eq!(
        browser.account(&cookie_headers(&restored)).unwrap().2,
        &["desk"]
    );

    let personal_after = personal_router
        .oneshot(
            request()
                .header(COOKIE, format!("{personal}; {next}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(personal_after.status(), StatusCode::OK);
    assert!(!personal_after.headers().contains_key(SET_COOKIE));
}

#[test]
fn ambiguous_cookie_cannot_switch_accounts_or_log_out() {
    let alice = controller("org", "issuer", "alice", "desk");
    let bob = controller("org", "issuer", "bob", "desk");
    let mut browser = BrowserSessions::synthetic([("a", alice.clone()), ("b", bob.clone())]);
    browser.authority.register_controller(alice);
    browser.authority.register_controller(bob);
    let personal = cookie_headers("rete_auth=personal");
    let a = session_cookie(browser.login(&personal, Some("a")));
    let b = session_cookie(browser.login(&personal, Some("b")));
    let valid = cookie_headers(&format!("rete_auth=personal; {a}"));
    let other = cookie_headers(&b);
    let mut split = valid.clone();
    split.append(COOKIE, b.parse().unwrap());
    for headers in [
        split,
        cookie_headers(&format!("{a}; {a}")),
        cookie_headers(&format!("{a}; __Host-rete_org=")),
        cookie_headers(&format!("__Host-rete_org; {a}")),
        cookie_headers("__Host-rete_org =invalid"),
        cookie_headers("__Host-rete_org=bad"),
    ] {
        assert!(browser.account(&headers).is_none());
        for response in [browser.login(&headers, Some("b")), browser.logout(&headers)] {
            assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
            assert!(!response.headers().contains_key(SET_COOKIE));
        }
        assert!(browser.account(&valid).is_some());
        assert!(browser.account(&other).is_some());
    }
    let switched = session_cookie(browser.login(&valid, Some("b")));
    assert!(browser.account(&valid).is_none());
    assert_expired(browser.logout(&cookie_headers(&switched)));
}

#[test]
fn random_failure_preserves_current_cookie_and_epoch() {
    let alice = controller("org", "issuer", "alice", "desk");
    let mut browser = BrowserSessions::synthetic([("alice", alice.clone())]);
    browser.authority.register_controller(alice.clone());
    let first = session_cookie(browser.login(&cookie_headers("rete_auth=personal"), Some("alice")));
    let headers = cookie_headers(&first);
    let tab = browser.open_tab(&headers, "main").unwrap();
    let id = first.strip_prefix("__Host-rete_org=").unwrap();
    for unavailable in [None, Some(id.to_owned())] {
        let response = browser.login_with_test_random(&headers, &alice, unavailable);
        assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert!(!response.headers().contains_key(SET_COOKIE));
        assert!(browser.account(&headers).is_some());
        assert!(browser.authority.identity(&tab).is_some());
    }
}
