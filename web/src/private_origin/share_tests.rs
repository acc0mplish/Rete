use std::path::Path;
use std::sync::Arc;

use axum::Router;
use axum::body::{Body, to_bytes};
use axum::http::header::{AUTHORIZATION, CACHE_CONTROL, CONTENT_TYPE, COOKIE, HOST, SET_COOKIE};
use axum::http::{Request, StatusCode};
use axum::response::Response;
use rete_link::LinkConfig;
use tower::ServiceExt;

use super::PATH;
use crate::auth::Auth;
use crate::http::{self, App, Conn};
use crate::private_origin::PrivateOrigin;

const HOSTNAME: &str = "viewer.example:8443";
const ORIGIN: &str = "https://viewer.example:8443";
const BASIC: &str = "Basic dXNlcjpzZWNyZXQ=";

fn router(gate: bool, auth: bool) -> Router {
    let app = Arc::new(App {
        link: Arc::new(LinkConfig::new("relay.example:4433", "", "test", "test").unwrap()),
        organization_trust: None,
        relay_trust_file: None,
        auth: auth.then(|| Auth::new("secret".into())),
        identity: rete_link::secure::Identity::generate(),
        branding: Arc::new(crate::branding::Branding::base()),
    });
    let router = http::router(app, Path::new("."));
    if gate {
        PrivateOrigin::parse(ORIGIN).unwrap().protect(router)
    } else {
        router
    }
}

fn request() -> axum::http::request::Builder {
    Request::builder()
        .uri(PATH)
        .header(HOST, HOSTNAME)
        .extension(Conn { tls: true })
}

async fn send(router: &Router, request: axum::http::request::Builder) -> Response {
    let response = router
        .clone()
        .oneshot(request.body(Body::empty()).unwrap())
        .await
        .unwrap();
    assert_eq!(response.headers()[CACHE_CONTROL], "no-store");
    response
}

#[tokio::test]
async fn disabled_entry_returns_empty_not_found() {
    for (gate, auth) in [(false, false), (false, true), (true, false)] {
        let router = router(gate, auth);
        for request in [request(), request().header(AUTHORIZATION, BASIC)] {
            let response = send(&router, request).await;
            assert_eq!(response.status(), StatusCode::NOT_FOUND);
            assert!(!response.headers().contains_key(SET_COOKIE));
            assert!(to_bytes(response.into_body(), 0).await.unwrap().is_empty());
        }
    }
}

#[tokio::test]
async fn enabled_entry_requires_auth_and_get() {
    let router = router(true, true);
    let denied = send(&router, request().header(COOKIE, "rete_auth=forged")).await;
    assert_eq!(denied.status(), StatusCode::UNAUTHORIZED);

    let response = send(&router, request().header(AUTHORIZATION, BASIC)).await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.headers()[CONTENT_TYPE], "application/json");
    let cookie = response.headers()[SET_COOKIE]
        .to_str()
        .unwrap()
        .split(';')
        .next()
        .unwrap()
        .to_owned();
    let bytes = to_bytes(response.into_body(), 4096).await.unwrap();
    let body: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(body["origin"], ORIGIN);
    assert_eq!(body.as_object().unwrap().len(), 2);
    let rows = body["rows"].as_array().unwrap();
    assert!(rows.len() >= 21);
    for row in rows {
        let row = row.as_str().unwrap();
        assert_eq!(row.len(), rows.len());
        assert!(row.bytes().all(|bit| matches!(bit, b'0' | b'1')));
    }
    assert!(rows[0].as_str().unwrap().starts_with("1111111"));
    let response = send(&router, request().header(COOKIE, cookie)).await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(to_bytes(response.into_body(), 4096).await.unwrap(), bytes);

    for method in ["HEAD", "POST", "OPTIONS"] {
        let response = send(&router, request().method(method).header(AUTHORIZATION, BASIC)).await;
        assert_eq!(response.status(), StatusCode::METHOD_NOT_ALLOWED);
        assert_eq!(response.headers()["allow"], "GET");
    }
}

#[tokio::test]
async fn forwarded_headers_cannot_supply_gate_proof() {
    let router = router(true, true);
    for (host, tls) in [(HOSTNAME, false), ("other.example:8443", true)] {
        let request = Request::builder()
            .uri(PATH)
            .header(HOST, host)
            .extension(Conn { tls })
            .header(AUTHORIZATION, BASIC)
            .header("forwarded", format!("proto=https;host=\"{HOSTNAME}\""))
            .header("x-forwarded-proto", "https")
            .header("x-forwarded-host", HOSTNAME);
        let response = send(&router, request).await;
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
        assert!(!response.headers().contains_key(SET_COOKIE));
    }
}
