//! Minimal direct-path surface for the `profile-agent` build.
//!
//! Agent builds exclude `crates/rete-link/src/direct/` (`session.direct` is
//! outside the agent seed). Relay connections still need the socket helpers
//! (`bind`, address canonicalization), and the host loop references
//! `DirectHub`/`HostLink`; this stand-in keeps relay networking functional and
//! reports direct paths as unavailable.

#![allow(dead_code)]

use std::net::{IpAddr, SocketAddr};
use std::sync::{Arc, OnceLock};

use anyhow::Result;
use quinn::{AsyncUdpSocket, Connection, Endpoint, Runtime};
use rete_proto::handshake::RoutePolicy;
use rete_proto::session::DirectOffer;
use tokio::sync::{Notify, mpsc};

use crate::host::{Acks, Outbox, Request};
use crate::lanes::{Feed, Via};
use crate::paths::{DatagramSender, Paths};
use crate::tasks::OwnedTask;

/// Punching handle (inert in the agent profile: direct paths are disabled).
/// The explicit flag records a relay-only transport such as TCP 443 relay.
#[derive(Clone, Debug, Default)]
pub struct Punch {
    relay_only: bool,
}

impl Punch {
    pub fn is_relay_only(&self) -> bool {
        self.relay_only
    }

    pub(crate) fn set_observer(&self, _observer: crate::net::Observer) {}
}

/// Socket, punching handle and runtime, matching `direct::bind`'s triple.
pub(crate) type Bound = (Arc<dyn AsyncUdpSocket>, Punch, Arc<dyn Runtime>);

/// UDP socket binding for relay QUIC. Uses the plain enlarged socket without
/// the punch-packet wrapper.
pub(crate) fn bind(peer: SocketAddr) -> std::io::Result<Bound> {
    let runtime =
        quinn::default_runtime().ok_or_else(|| std::io::Error::other("no async runtime found"))?;
    let socket = crate::udp::bind(peer, false)?;
    let socket = runtime.wrap_udp_socket(socket)?;
    Ok((socket, Punch { relay_only: false }, runtime))
}

/// Wrap an already supplied quinn socket (for example a TCP 443 relay
/// transport) without binding UDP, and mark the punch handle relay-only.
pub(crate) fn relay_only(socket: Arc<dyn AsyncUdpSocket>) -> std::io::Result<Bound> {
    let runtime =
        quinn::default_runtime().ok_or_else(|| std::io::Error::other("no async runtime found"))?;
    Ok((socket, Punch { relay_only: true }, runtime))
}

/// Canonicalize a socket address for IP family comparison.
pub(crate) fn canonical(addr: SocketAddr) -> SocketAddr {
    match addr.ip() {
        IpAddr::V6(v6) => {
            if let Some(v4) = v6.to_ipv4_mapped() {
                SocketAddr::new(IpAddr::V4(v4), addr.port())
            } else {
                addr
            }
        }
        IpAddr::V4(_) => addr,
    }
}

/// Whether an address is usable for direct paths.
pub(crate) fn usable_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => !v4.is_loopback() && !v4.is_link_local() && !v4.is_unspecified(),
        IpAddr::V6(v6) => !v6.is_loopback() && !v6.is_unspecified(),
    }
}

/// Host-side direct connection hub stand-in.
pub struct DirectHub;

impl DirectHub {
    /// No direct path is offered in the agent profile; the returned task just
    /// stays pending until dropped.
    pub fn start(
        _endpoint: &Endpoint,
        _punch: &Punch,
        _relay: &Connection,
    ) -> Result<(Arc<Self>, OwnedTask<()>)> {
        Ok((
            Arc::new(Self),
            OwnedTask(tokio::spawn(std::future::pending())),
        ))
    }
}

/// Per-session direct link handle.
#[derive(Clone)]
pub struct HostLink {
    pub hub: Arc<DirectHub>,
    pub observed: SocketAddr,
}

/// Per-session direct task (no-op in the agent profile).
pub mod host {
    use super::*;

    pub(crate) struct Session {
        pub policy: RoutePolicy,
        pub link: HostLink,
        pub session_id: u64,
        pub paths: Paths,
        pub datagrams: DatagramSender,
        pub echoes: mpsc::Receiver<(Via, u64)>,
        pub feed: Feed,
        pub out: Outbox,
        pub answers: mpsc::Receiver<DirectOffer>,
        pub acks: Arc<OnceLock<Arc<dyn Acks>>>,
        pub keyframe: mpsc::WeakSender<Request>,
        pub started: Arc<Notify>,
    }

    /// Wait until the controller confirms, then keep the no-op task alive.
    pub(crate) async fn run(s: Session) {
        s.started.notified().await;
        std::future::pending::<()>().await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn relay_only_marks_punch_and_keeps_bind_normal() {
        let runtime = quinn::default_runtime().unwrap();
        let raw = crate::udp::bind(SocketAddr::from(([127, 0, 0, 1], 0)), false).unwrap();
        let supplied = raw.local_addr().unwrap();
        let wrapped = runtime.wrap_udp_socket(raw).unwrap();
        let (socket, punch, _runtime) = relay_only(wrapped).unwrap();
        assert!(punch.is_relay_only());
        assert_eq!(socket.local_addr().unwrap(), supplied);

        let (_, normal, _) = bind(SocketAddr::from(([127, 0, 0, 1], 0))).unwrap();
        assert!(!normal.is_relay_only());
    }
}
