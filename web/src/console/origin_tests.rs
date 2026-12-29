use std::net::IpAddr;

use axum::http::{HeaderMap, HeaderName, HeaderValue};

use super::origin::permits;

const LOOPBACK: IpAddr = IpAddr::V4(std::net::Ipv4Addr::LOCALHOST);

fn headers(pairs: &[(&str, &str)]) -> HeaderMap {
    let mut headers = HeaderMap::new();
    for (name, value) in pairs {
        headers.append(
            HeaderName::from_bytes(name.as_bytes()).unwrap(),
            HeaderValue::from_str(value).unwrap(),
        );
    }
    headers
}

#[test]
fn accepts_matching_tls_and_loopback_origins() {
    for (tls, host, origin) in [
        (true, "nas:8080", "https://nas:8080"),
        (true, "NAS:8080", "https://nas:8080"),
        (true, "nas:443", "https://nas"),
        (true, "[2001:0db8::1]:8443", "https://[2001:db8::1]:8443"),
        (true, "console.example.", "https://console.example."),
        (false, "LOCALHOST:8080", "http://localhost:8080"),
        (false, "127.0.0.1:80", "http://127.0.0.1"),
        (false, "[::1]:8080", "http://[::1]:8080"),
    ] {
        let request = headers(&[("host", host), ("origin", origin)]);
        assert!(permits(&request, tls, LOOPBACK), "{host} {origin}");
    }
}

#[test]
fn rejects_wrong_transport_and_cross_origin() {
    for (tls, host, origin) in [
        (true, "nas:8080", "http://nas:8080"),
        (false, "localhost:8080", "https://localhost:8080"),
        (false, "nas:8080", "http://nas:8080"),
        (true, "localhost:8080", "https://evil.example"),
        (false, "localhost:8080", "http://localhost:8081"),
        (true, "localhost", "https://127.0.0.1"),
        (true, "nas:8080", "null"),
    ] {
        let request = headers(&[("host", host), ("origin", origin)]);
        assert!(!permits(&request, tls, LOOPBACK), "{host} {origin}");
    }
    let request = headers(&[("host", "localhost"), ("origin", "http://localhost")]);
    assert!(!permits(&request, false, "192.0.2.10".parse().unwrap()));
}

#[test]
fn rejects_missing_duplicate_and_malformed_values() {
    let host = ("host", "nas:8080");
    let origin = ("origin", "https://nas:8080");
    for pairs in [vec![host], vec![origin], vec![host, host, origin], vec![host, origin, origin]] {
        assert!(!permits(&headers(&pairs), true, LOOPBACK), "{pairs:?}");
    }
    for bad in [
        "nas:8080,nas:8080", "nas:8080 nas:8080", "user@nas:8080",
        "nas:8080/", "nas:8080?x", "nas:8080#x", "nas\\path", "nas%2eexample",
        "[::1", "[]", "nas:", "nas:0", "nas:65536", "nas:+8080",
    ] {
        let matching = format!("https://{bad}");
        let request = headers(&[("host", bad), ("origin", &matching)]);
        assert!(!permits(&request, true, LOOPBACK), "{bad}");
    }
    let mut request = headers(&[host]);
    request.insert("origin", HeaderValue::from_bytes(b"https://nas:\xff").unwrap());
    assert!(!permits(&request, true, LOOPBACK));
}

#[test]
fn forwarding_headers_cannot_replace_transport_or_host() {
    let forwarded = [
        ("forwarded", "proto=https;host=rete.example.com"),
        ("x-forwarded-host", "rete.example.com"),
        ("x-forwarded-proto", "https"),
    ];
    let mut request = headers(&forwarded);
    request.extend(headers(&[
        ("host", "127.0.0.1:8080"),
        ("origin", "https://rete.example.com"),
    ]));
    assert!(!permits(&request, true, LOOPBACK));
    request.insert("host", HeaderValue::from_static("rete.example.com"));
    assert!(!permits(&request, false, LOOPBACK));
    assert!(permits(&request, true, LOOPBACK));
}
