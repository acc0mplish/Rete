use std::net::{IpAddr, Ipv6Addr};

use axum::http::header::{HOST, HeaderName, ORIGIN};
use axum::http::HeaderMap;

pub(super) fn permits(headers: &HeaderMap, tls: bool, peer: IpAddr) -> bool {
    let (scheme, default_port) = if tls {
        ("https://", 443)
    } else if peer.to_canonical().is_loopback() {
        ("http://", 80)
    } else {
        return false;
    };

    let Some(host) = single(headers, HOST).and_then(|value| authority(value, default_port))
    else {
        return false;
    };
    let Some(origin) = single(headers, ORIGIN)
        .and_then(|value| value.strip_prefix(scheme))
        .and_then(|value| authority(value, default_port))
    else {
        return false;
    };

    (tls || host.0.is_loopback()) && host.1 == origin.1 && host.0.matches(origin.0)
}

fn single(headers: &HeaderMap, name: HeaderName) -> Option<&str> {
    let values = headers.get_all(name);
    let mut values = values.iter();
    let value = values.next()?.to_str().ok()?;
    values.next().is_none().then_some(value)
}

enum Host<'a> {
    Ip(IpAddr),
    Name(&'a str),
}

impl Host<'_> {
    fn is_loopback(&self) -> bool {
        match self {
            Self::Ip(address) => address.to_canonical().is_loopback(),
            Self::Name(name) => name.eq_ignore_ascii_case("localhost"),
        }
    }

    fn matches(&self, other: Self) -> bool {
        match (self, other) {
            (Self::Ip(left), Self::Ip(right)) => *left == right,
            (Self::Name(left), Self::Name(right)) => left.eq_ignore_ascii_case(right),
            _ => false,
        }
    }
}

fn authority(value: &str, default_port: u16) -> Option<(Host<'_>, u16)> {
    let (host, port) = if let Some(value) = value.strip_prefix('[') {
        let (literal, suffix) = value.split_once(']')?;
        let address = literal.parse::<Ipv6Addr>().ok()?;
        let port = if suffix.is_empty() {
            default_port
        } else {
            parse_port(suffix.strip_prefix(':')?)?
        };
        (Host::Ip(IpAddr::V6(address)), port)
    } else {
        let (name, port) = match value.split_once(':') {
            Some((name, port)) => (name, parse_port(port)?),
            None => (value, default_port),
        };
        let host = match name.parse::<std::net::Ipv4Addr>() {
            Ok(address) => Host::Ip(IpAddr::V4(address)),
            Err(_) if valid_name(name) => Host::Name(name),
            Err(_) => return None,
        };
        (host, port)
    };
    Some((host, port))
}

fn parse_port(value: &str) -> Option<u16> {
    if !value.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    let port = value.parse::<u16>().ok()?;
    (port != 0).then_some(port)
}

fn valid_name(name: &str) -> bool {
    let labels = name.strip_suffix('.').unwrap_or(name);
    labels.len() <= 253
        && labels.split('.').all(|label| {
            !label.is_empty()
                && label.len() <= 63
                && label.bytes().all(|byte| {
                    byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_')
                })
        })
}
