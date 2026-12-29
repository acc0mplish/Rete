use std::net::{Ipv4Addr, Ipv6Addr};

use axum::http::{HeaderMap, header};

mod gate;
#[cfg(test)]
mod serve;
pub(crate) mod share;
#[cfg(test)]
mod tests;

pub struct PrivateOrigin {
    origin: String,
    authority: String,
}

impl PrivateOrigin {
    pub fn parse(raw: &str) -> anyhow::Result<Self> {
        let authority = raw
            .strip_prefix("https://")
            .filter(|authority| valid_authority(authority))
            .ok_or_else(|| anyhow::anyhow!("invalid RETE_WEB_PRIVATE_ORIGIN"))?;

        Ok(Self {
            origin: raw.to_owned(),
            authority: authority.to_owned(),
        })
    }

    pub fn permits(&self, tls: bool, path: &str, headers: &HeaderMap) -> bool {
        if !tls {
            return false;
        }

        let hosts = headers.get_all(header::HOST);
        let mut hosts = hosts.iter();
        if hosts.next().map(|host| host.as_bytes()) != Some(self.authority.as_bytes())
            || hosts.next().is_some()
        {
            return false;
        }

        let origins = headers.get_all(header::ORIGIN);
        let mut origins = origins.iter();
        match origins.next() {
            Some(origin) => origin.as_bytes() == self.origin.as_bytes() && origins.next().is_none(),
            None => path != "/ws",
        }
    }
}

fn valid_authority(authority: &str) -> bool {
    if let Some(bracketed) = authority.strip_prefix('[') {
        let Some((host, suffix)) = bracketed.split_once(']') else {
            return false;
        };
        let Ok(address) = host.parse::<Ipv6Addr>() else {
            return false;
        };
        let canonical = if address.to_ipv4_mapped().is_some() {
            format!(
                "::ffff:{:x}:{:x}",
                address.segments()[6],
                address.segments()[7]
            )
        } else {
            address.to_string()
        };
        return canonical == host
            && (suffix.is_empty() || suffix.strip_prefix(':').is_some_and(valid_port));
    }

    let host = match authority.split_once(':') {
        Some((host, port)) if valid_port(port) => host,
        Some(_) => return false,
        None => authority,
    };

    match host.parse::<Ipv4Addr>() {
        Ok(address) => address.to_string() == host,
        Err(_) => valid_dns(host),
    }
}

fn valid_port(port: &str) -> bool {
    !port.starts_with('0')
        && port.bytes().all(|byte| byte.is_ascii_digit())
        && port
            .parse::<u16>()
            .is_ok_and(|number| number != 0 && number != 443)
}

fn valid_dns(host: &str) -> bool {
    if host.len() > 253
        || !host.split('.').all(|label| {
            !label.is_empty()
                && label.len() <= 63
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .bytes()
                    .all(|byte| byte.is_ascii_lowercase() || byte == b'-' || byte.is_ascii_digit())
        })
    {
        return false;
    }

    let last = host.rsplit('.').next().unwrap_or_default();
    !last.bytes().all(|byte| byte.is_ascii_digit())
        && !last
            .strip_prefix("0x")
            .is_some_and(|digits| digits.bytes().all(|byte| byte.is_ascii_hexdigit()))
}
