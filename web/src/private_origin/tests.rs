use axum::http::{
    HeaderMap, HeaderValue,
    header::{HOST, ORIGIN},
};

use super::PrivateOrigin;

const HOST_VALUE: &str = "rete.example:8443";
const ORIGIN_VALUE: &str = "https://rete.example:8443";

fn request_headers(host: &'static str, origin: Option<&'static str>) -> HeaderMap {
    let mut headers = HeaderMap::new();
    headers.insert(HOST, HeaderValue::from_static(host));
    if let Some(origin) = origin {
        headers.insert(ORIGIN, HeaderValue::from_static(origin));
    }
    headers
}

#[test]
fn accepts_canonical_origins() {
    for authority in [
        "rete.example",
        "localhost",
        "my-rete.example:1",
        "rete.example:65535",
        "127.0.0.1",
        "127.0.0.1:8443",
        "[::1]",
        "[::ffff:7f00:1]:8443",
        "[::ffff:0:0]",
        "[2001:db8::1]:8443",
        "123.example",
        "rete.123abc",
        "rete.0xhost",
    ] {
        let raw = format!("https://{authority}");
        let origin = PrivateOrigin::parse(&raw).unwrap_or_else(|_| panic!("rejected {raw}"));
        let mut headers = HeaderMap::new();
        headers.insert(HOST, HeaderValue::from_str(authority).unwrap());
        headers.insert(ORIGIN, HeaderValue::from_str(&raw).unwrap());
        assert!(origin.permits(true, "/ws", &headers), "{raw}");
    }
}

#[test]
fn rejects_noncanonical_origins() {
    let inputs = [
        "",
        "https://",
        "http://rete.example",
        "HTTPS://rete.example",
        "https://Rete.example",
        "https://réte.example",
        " https://rete.example",
        "https://rete.example\n",
        "https://rete.example/",
        "https://rete.example/path",
        "https://rete.example?",
        "https://rete.example#",
        "https://user@rete.example",
        "https://rete.example,https://other.example",
        "https://rete.example https://other.example",
        "https://rete.example.",
        "https://rete..example",
        "https://-rete.example",
        "https://rete-.example",
        "https://rete_example",
        "https://rete.123",
        "https://rete.0x",
        "https://0x",
        "https://rete.0x1af",
        "https://127.000.0.1",
        "https://127.1",
        "https://2130706433",
        "https://0x7f000001",
        "https://::1",
        "https://[0:0:0:0:0:0:0:1]",
        "https://[::ffff:127.0.0.1]:8443",
        "https://[2001:DB8::1]",
        "https://[fe80::1%25lo0]",
        "https://rete.example:",
        "https://rete.example:0",
        "https://rete.example:443",
        "https://rete.example:08443",
        "https://rete.example:65536",
    ];
    for raw in inputs {
        assert!(PrivateOrigin::parse(raw).is_err(), "accepted {raw:?}");
    }

    let long_label = format!("https://{}.example", "a".repeat(64));
    let long_name = format!("https://{}", vec!["a".repeat(63); 4].join("."));
    assert!(PrivateOrigin::parse(&long_label).is_err());
    assert!(PrivateOrigin::parse(&long_name).is_err());
}

#[test]
fn requires_direct_tls_and_exact_single_host() {
    let origin = PrivateOrigin::parse(ORIGIN_VALUE).unwrap();
    let mut headers = request_headers(HOST_VALUE, Some(ORIGIN_VALUE));
    assert!(!origin.permits(false, "/ws", &headers));
    assert!(!origin.permits(false, "/", &headers));

    headers.append(HOST, HeaderValue::from_static(HOST_VALUE));
    assert!(!origin.permits(true, "/ws", &headers));
    assert!(!origin.permits(true, "/", &headers));

    headers.remove(HOST);
    assert!(!origin.permits(true, "/ws", &headers));
    assert!(!origin.permits(true, "/", &headers));

    for host in [
        "rete.example",
        "rete.example:443",
        "other.example:8443",
        "RETE.example:8443",
        "rete.example:8443, rete.example:8443",
    ] {
        let headers = request_headers(host, Some(ORIGIN_VALUE));
        assert!(!origin.permits(true, "/ws", &headers), "{host}");
        assert!(!origin.permits(true, "/", &headers), "{host}");
    }
}

#[test]
fn requires_exact_single_origin_for_websocket_and_validates_optional_get_origin() {
    let origin = PrivateOrigin::parse(ORIGIN_VALUE).unwrap();
    let mut headers = request_headers(HOST_VALUE, None);
    assert!(!origin.permits(true, "/ws", &headers));
    assert!(origin.permits(true, "/", &headers));

    headers.insert(ORIGIN, HeaderValue::from_static(ORIGIN_VALUE));
    assert!(origin.permits(true, "/ws", &headers));
    assert!(origin.permits(true, "/", &headers));

    headers.append(ORIGIN, HeaderValue::from_static(ORIGIN_VALUE));
    assert!(!origin.permits(true, "/ws", &headers));
    assert!(!origin.permits(true, "/", &headers));

    for value in [
        "null",
        "http://rete.example:8443",
        "https://other.example:8443",
        "https://rete.example",
        "https://rete.example:8443/",
        "https://rete.example:8443, https://rete.example:8443",
        "https://rete.example:8443 https://other.example:8443",
    ] {
        let headers = request_headers(HOST_VALUE, Some(value));
        assert!(!origin.permits(true, "/ws", &headers), "{value}");
        assert!(!origin.permits(true, "/", &headers), "{value}");
    }
}

#[test]
fn ignores_forwarded_scheme_and_host() {
    let origin = PrivateOrigin::parse(ORIGIN_VALUE).unwrap();
    let mut headers = request_headers("other.example:8443", Some(ORIGIN_VALUE));
    headers.insert(
        "forwarded",
        HeaderValue::from_static("proto=https;host=\"rete.example:8443\""),
    );
    headers.insert("x-forwarded-proto", HeaderValue::from_static("https"));
    headers.insert("x-forwarded-host", HeaderValue::from_static(HOST_VALUE));

    assert!(!origin.permits(true, "/ws", &headers));
    headers.remove(HOST);
    assert!(!origin.permits(true, "/ws", &headers));

    headers.insert(HOST, HeaderValue::from_static(HOST_VALUE));
    assert!(!origin.permits(false, "/ws", &headers));

    headers.insert(
        "forwarded",
        HeaderValue::from_static("proto=http;host=other.example"),
    );
    headers.insert("x-forwarded-proto", HeaderValue::from_static("http"));
    headers.insert(
        "x-forwarded-host",
        HeaderValue::from_static("other.example"),
    );
    assert!(origin.permits(true, "/ws", &headers));
}
