//! Relay transport selection for the dedicated TCP 443 mode.
//!
//! `RETE_RELAY_TRANSPORT` accepts exactly `udp` (the default) or `tcp443`.
//! TCP 443 mode requires an explicit `RETE_LISTEN` SocketAddr on port 443 so
//! the server never silently binds a different transport or port.

use std::ffi::OsStr;
use std::net::SocketAddr;

use anyhow::{Context, Result};

pub const TRANSPORT_ENV: &str = "RETE_RELAY_TRANSPORT";
pub const TCP443_PORT: u16 = 443;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Transport {
    Udp,
    Tcp443,
}

/// Parse `RETE_RELAY_TRANSPORT`; unset or `udp` keeps the UDP default.
pub fn parse_transport(mode: Option<&OsStr>) -> Result<Transport> {
    match mode {
        None => Ok(Transport::Udp),
        Some(mode) if mode == "udp" => Ok(Transport::Udp),
        Some(mode) if mode == "tcp443" => Ok(Transport::Tcp443),
        Some(mode) => {
            anyhow::bail!("RETE_RELAY_TRANSPORT must be exactly `udp` or `tcp443` (got {mode:?})")
        }
    }
}

/// Validate `RETE_LISTEN` for the chosen transport. UDP keeps its existing
/// default-binding behavior; TCP 443 requires an explicit SocketAddr on port
/// 443 and never changes the configured address.
pub fn parse_listen(transport: Transport, configured: Option<&str>) -> Result<Option<SocketAddr>> {
    match transport {
        Transport::Udp => Ok(None),
        Transport::Tcp443 => {
            let configured = configured.context(
                "RETE_RELAY_TRANSPORT=tcp443 requires an explicit RETE_LISTEN SocketAddr on port 443",
            )?;
            let addr: SocketAddr = configured
                .parse()
                .with_context(|| format!("invalid RETE_LISTEN: {configured:?}"))?;
            anyhow::ensure!(
                addr.port() == TCP443_PORT,
                "RETE_RELAY_TRANSPORT=tcp443 requires port 443 in RETE_LISTEN (got {})",
                addr.port()
            );
            Ok(Some(addr))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::ffi::{OsStr, OsString};
    use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

    fn os(s: &str) -> OsString {
        OsString::from(s)
    }

    #[test]
    fn transport_is_exact_and_udp_is_default() {
        assert_eq!(parse_transport(None).unwrap(), Transport::Udp);
        assert_eq!(
            parse_transport(Some(OsStr::new("udp"))).unwrap(),
            Transport::Udp
        );
        assert_eq!(
            parse_transport(Some(OsStr::new("tcp443"))).unwrap(),
            Transport::Tcp443
        );
        for mode in ["", "tcp", "tcp-443", "TCP443", "UDP", "tcp443 ", " tcp443"] {
            let mode = os(mode);
            assert!(
                parse_transport(Some(mode.as_os_str())).is_err(),
                "{mode:?} must be rejected"
            );
        }
    }

    #[test]
    fn tcp443_requires_explicit_socket_addr_on_port_443() {
        assert_eq!(parse_listen(Transport::Udp, None).unwrap(), None);
        assert!(parse_listen(Transport::Tcp443, None).is_err());
        assert!(parse_listen(Transport::Tcp443, Some("")).is_err());
        assert!(parse_listen(Transport::Tcp443, Some("127.0.0.1:8443")).is_err());
        assert!(parse_listen(Transport::Tcp443, Some("localhost:443")).is_err());
        assert!(parse_listen(Transport::Tcp443, Some("not an address")).is_err());

        let v4: SocketAddr = (Ipv4Addr::LOCALHOST, 443).into();
        assert_eq!(
            parse_listen(Transport::Tcp443, Some("127.0.0.1:443")).unwrap(),
            Some(v4)
        );
        let v6: SocketAddr = (Ipv6Addr::UNSPECIFIED, 443).into();
        assert_eq!(
            parse_listen(Transport::Tcp443, Some("[::]:443")).unwrap(),
            Some(v6)
        );
        assert_eq!(v6.ip(), IpAddr::V6(Ipv6Addr::UNSPECIFIED));
    }
}
