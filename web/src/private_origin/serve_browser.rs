use std::{net::SocketAddr, time::Instant};

use axum::{
    extract::ws::{Message, WebSocketUpgrade},
    http::Request,
    response::Response,
};
use tokio::net::UnixStream;

use crate::identity::serve_bridge::{ServeAuthority, ServeController, assert_eof};

use super::{
    EntryEvidence, Ingress, PrivateOrigin, Selection, ServePolicy, identity::HandoffEntry,
};

#[path = "serve_browser_routes.rs"]
mod routes;
#[cfg(feature = "organization-session-preview")]
#[path = "serve_organization_tests.rs"]
mod organization;
#[path = "serve_browser_tests.rs"]
mod tests;
#[path = "serve_browser_tls.rs"]
mod tls;

const FRAME: &[u8; 22] = b"serve-socket-sentinel!";

#[derive(Clone, Copy)]
enum Mode {
    Direct,
    Serve,
    Public,
    Unknown,
    NonLoopback,
    NoOperator,
    NoPassword,
    NoConsent,
}

struct Fixture {
    mode: Mode,
    origin: String,
    backend: SocketAddr,
    credential: String,
}

impl Fixture {
    fn selection() -> Selection<'static> {
        Selection {
            tab: "browser-tab",
            target: "synthetic-view",
        }
    }

    fn entry(&self, peer: SocketAddr) -> EntryEvidence<'_> {
        EntryEvidence {
            ingress: match self.mode {
                Mode::Public => Ingress::PublicFunnel,
                Mode::Unknown => Ingress::Unknown,
                _ => Ingress::PrivateHttps {
                    origin: &self.origin,
                },
            },
            backend: self.backend,
            peer,
            approved_org_operator: !matches!(self.mode, Mode::NoOperator),
            password_verified: !matches!(self.mode, Mode::NoPassword),
            host_approved_selection: (!matches!(self.mode, Mode::NoConsent)).then(Self::selection),
        }
    }

    fn admits(&self, peer: SocketAddr) -> bool {
        let origin = PrivateOrigin::parse(&self.origin).unwrap();
        matches!(self.mode, Mode::Direct) || self.policy(&origin).accepts_entry(self.entry(peer))
    }

    fn policy<'a>(&self, origin: &'a PrivateOrigin) -> ServePolicy<'a> {
        ServePolicy {
            origin,
            backend: self.backend,
            local_selection: Self::selection(),
        }
    }

    fn upgrade(&self, peer: SocketAddr, request: Request<()>, ws: WebSocketUpgrade) -> Response {
        if matches!(self.mode, Mode::Direct) {
            return ws.on_upgrade(|mut socket| async move {
                socket
                    .send(Message::Text("direct-sentinel".into()))
                    .await
                    .unwrap();
            });
        }

        let origin = PrivateOrigin::parse(&self.origin).unwrap();
        let policy = self.policy(&origin);
        let mut authority = ServeAuthority::synthetic();
        let operator = ServeController::new("fixture-org", "fixture-issuer", "operator", "device");
        authority.approve(&operator);
        let login = authority.login(&operator).unwrap();
        let tab = authority.open_tab(Self::selection().tab, &login).unwrap();
        let entry = HandoffEntry {
            evidence: self.entry(peer),
            tab: &tab,
            host_approved_tab: Some(&tab),
            redirect_origin: &self.origin,
        };
        let now = Instant::now();
        let handoff = policy
            .issue_handoff(&mut authority, entry, &request, now)
            .unwrap();
        let (stream, mut live_peer) = UnixStream::pair().unwrap();
        policy
            .redeem_socket(&mut authority, &handoff, entry, &request, now, stream)
            .unwrap();

        let (replay, mut replay_peer) = UnixStream::pair().unwrap();
        assert!(
            policy
                .redeem_socket(&mut authority, &handoff, entry, &request, now, replay)
                .is_none()
        );
        authority.queue_socket_data(&handoff.grant, FRAME).unwrap();
        ws.on_upgrade(move |mut socket| async move {
            assert_eof(&mut replay_peer).await;
            let mut frame = [0; FRAME.len()];
            tokio::time::timeout(
                std::time::Duration::from_secs(3),
                tokio::io::AsyncReadExt::read_exact(&mut live_peer, &mut frame),
            )
            .await
            .unwrap()
            .unwrap();
            assert_eq!(&frame, FRAME);
            socket
                .send(Message::Binary(frame.to_vec().into()))
                .await
                .unwrap();
            drop(authority);
        })
    }
}
