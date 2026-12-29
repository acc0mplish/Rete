use axum::Router;
use axum::http::{HeaderName, HeaderValue, Request, StatusCode, header};
use axum::routing::get;
use tower::ServiceExt;

use super::super::tests::{HOST, ORIGIN, fixture};
use super::super::{EntryEvidence, Ingress, PrivateOrigin, Selection};
use super::ServePolicy;
use crate::http::Conn;

fn request(uri: &str, origin: Option<&str>) -> Request<()> {
    let mut builder = Request::builder().uri(uri).header(header::HOST, HOST);
    if let Some(origin) = origin {
        builder = builder.header(header::ORIGIN, origin);
    }
    builder.body(()).unwrap()
}

#[test]
fn requires_opt_in_and_non_http_entry_evidence() {
    let origin = PrivateOrigin::parse(ORIGIN).unwrap();
    let (policy, evidence) = fixture(&origin);
    let mut req = request("/ws", Some(ORIGIN));
    assert!(ServePolicy::permits(Some(&policy), Some(evidence), &req));

    for (name, value) in [
        ("tailscale-user-login", "ordinary@example.test"),
        ("tailscale-user-name", "Ordinary User"),
        ("forwarded", "proto=https;host=console.example:8443"),
        ("x-forwarded-proto", "https"),
        ("x-forwarded-host", HOST),
        ("x-forwarded-for", "127.0.0.1"),
    ] {
        req.headers_mut().insert(
            HeaderName::from_static(name),
            HeaderValue::from_static(value),
        );
    }
    assert!(!ServePolicy::permits(None, Some(evidence), &req));
    assert!(!ServePolicy::permits(Some(&policy), None, &req));

    for denied in [
        EntryEvidence {
            ingress: Ingress::PublicFunnel,
            ..evidence
        },
        EntryEvidence {
            ingress: Ingress::Unknown,
            ..evidence
        },
        EntryEvidence {
            ingress: Ingress::PrivateHttps {
                origin: "https://other.example",
            },
            ..evidence
        },
        EntryEvidence {
            backend: "0.0.0.0:8443".parse().unwrap(),
            ..evidence
        },
        EntryEvidence {
            backend: "127.0.0.1:4443".parse().unwrap(),
            ..evidence
        },
        EntryEvidence {
            peer: "192.0.2.10:49152".parse().unwrap(),
            ..evidence
        },
        EntryEvidence {
            approved_org_operator: false,
            ..evidence
        },
        EntryEvidence {
            password_verified: false,
            ..evidence
        },
        EntryEvidence {
            host_approved_selection: None,
            ..evidence
        },
        EntryEvidence {
            host_approved_selection: Some(Selection {
                tab: "other-tab",
                target: "host-1",
            }),
            ..evidence
        },
        EntryEvidence {
            host_approved_selection: Some(Selection {
                tab: "tab-1",
                target: "other-host",
            }),
            ..evidence
        },
    ] {
        assert!(!ServePolicy::permits(Some(&policy), Some(denied), &req));
    }

    req.headers_mut()
        .insert(header::HOST, HeaderValue::from_static("other.example"));
    assert!(!ServePolicy::permits(Some(&policy), Some(evidence), &req));
    req.headers_mut().remove(header::HOST);
    assert!(!ServePolicy::permits(Some(&policy), Some(evidence), &req));
}

#[test]
fn matching_non_loopback_backend_is_still_denied() {
    let origin = PrivateOrigin::parse(ORIGIN).unwrap();
    let (mut policy, mut evidence) = fixture(&origin);
    policy.backend = "192.0.2.10:8443".parse().unwrap();
    evidence.backend = policy.backend;
    assert!(!ServePolicy::permits(
        Some(&policy),
        Some(evidence),
        &request("/", None),
    ));
}

#[test]
fn validates_request_target_host_and_websocket_origin() {
    let origin = PrivateOrigin::parse(ORIGIN).unwrap();
    let (policy, evidence) = fixture(&origin);
    let permits =
        |request: &Request<()>| ServePolicy::permits(Some(&policy), Some(evidence), request);

    assert!(permits(&request("/", None)));
    assert!(permits(&request("/ws?session=synthetic", Some(ORIGIN))));
    for bad in [
        None,
        Some("null"),
        Some("http://console.example:8443"),
        Some("https://console.example"),
        Some("https://console.example:8443/"),
        Some("https://other.example"),
        Some("https://console.example:8443, https://console.example:8443"),
    ] {
        assert!(!permits(&request("/ws", bad)));
    }
    assert!(!permits(&request("/", Some("https://other.example"))));
    let mut post = request("/", None);
    *post.method_mut() = axum::http::Method::POST;
    assert!(!permits(&post));

    let mut req = request("/ws", Some(ORIGIN));
    req.headers_mut()
        .append(header::ORIGIN, HeaderValue::from_static(ORIGIN));
    assert!(!permits(&req));
    let mut req = request("/ws", Some(ORIGIN));
    req.headers_mut()
        .append(header::HOST, HeaderValue::from_static(HOST));
    assert!(!permits(&req));
    for uri in [
        "https://console.example:8443/ws",
        "*",
        "//console.example:8443/ws",
    ] {
        assert!(!permits(&request(uri, Some(ORIGIN))));
    }
}

#[tokio::test]
async fn preserves_direct_tls_gate() {
    let origin = PrivateOrigin::parse(ORIGIN).unwrap();
    let router = origin.protect(
        Router::new()
            .route("/", get(|| async { StatusCode::OK }))
            .route("/ws", get(|| async { StatusCode::OK })),
    );
    for (uri, origin, tls, expected) in [
        ("/", None, true, StatusCode::OK),
        ("/ws", Some(ORIGIN), true, StatusCode::OK),
        ("/ws", None, true, StatusCode::FORBIDDEN),
        ("/ws", Some(ORIGIN), false, StatusCode::FORBIDDEN),
    ] {
        let mut req = request(uri, origin).map(|()| axum::body::Body::empty());
        req.extensions_mut().insert(Conn { tls });
        let response = router.clone().oneshot(req).await.unwrap();
        assert_eq!(response.status(), expected);
    }
}
