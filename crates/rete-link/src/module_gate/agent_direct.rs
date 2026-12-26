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
#[derive(Clone, Default)]
pub struct Punch;

impl Punch {
    pub(crate) fn set_observer(&self, _observer: crate::net::Observer) {}
}

/// UDP socket binding for relay QUIC. Uses the plain enlarged socket without
/// the punch-packet wrapper.
pub(crate) fn bind(
    peer: SocketAddr,
) -> std::io::Result<(Arc<dyn AsyncUdpSocket>, Punch, Arc<dyn Runtime>)> {
    let runtime =
        quinn::default_runtime().ok_or_else(|| std::io::Error::other("no async runtime found"))?;
    let socket = crate::udp::bind(peer, false)?;
    let socket = runtime.wrap_udp_socket(socket)?;
    Ok((socket, Punch, runtime))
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
