use std::{net::SocketAddr, sync::Arc, time::Instant};

use axum::{
    Router,
    extract::{ConnectInfo, Request, State, ws::{Message, WebSocketUpgrade}},
    http::{HeaderMap, StatusCode, header},
    response::{Html, IntoResponse, Response},
    routing::get,
};
use rete_link::secure::Identity;
use tokio::sync::Mutex;

use crate::{
    identity::organization_runtime::{
        Actor, Controller, Grant, OrganizationRuntime, PreverifiedLogin, Tab,
    },
    private_origin::serve::{OrganizationRoute, ServeConnection},
};

use super::{Mode, EntryEvidence, Ingress, PrivateOrigin, Selection, ServePolicy};

const PROTOCOL: &str = "rete-preview";
const TARGET: &str = "synthetic-view";

struct Peer {
    runtime: OrganizationRuntime,
    cookie: String,
    primary: (String, Tab),
    sibling: (String, Tab),
    grant: Option<Grant>,
}

fn random_proof() -> String {
    let mut bytes = [0; 32];
    rustls::crypto::ring::default_provider().secure_random.fill(&mut bytes).unwrap();
    rete_link::secure::hex(&bytes)
}

impl Peer {
    fn new(subject: &str) -> Self {
        let controller = Controller {
            actor: Actor {
                organization: "fixture-org".into(),
                issuer: "fixture-issuer".into(),
                subject: subject.into(),
            },
            name: "fixture-controller".into(),
        };
        let device = Identity::generate();
        let public = *device.public();
        let mut runtime = OrganizationRuntime::new(controller.clone(), device).unwrap();
        let login = runtime.login(
            &HeaderMap::new(),
            Some(PreverifiedLogin::from_authenticated_controller(controller)),
        );
        assert_eq!(login.status(), StatusCode::NO_CONTENT);
        let cookie = login.headers()[header::SET_COOKIE].to_str().unwrap()
            .split(';').next().unwrap().to_owned();
        let mut headers = HeaderMap::new();
        headers.insert(header::COOKIE, cookie.parse().unwrap());
        assert_eq!(*runtime.account(&headers).unwrap().1, public);
        let primary = (random_proof(), runtime.open_tab(&headers, "primary").unwrap());
        let sibling = (random_proof(), runtime.open_tab(&headers, "sibling").unwrap());
        Self { runtime, cookie, primary, sibling, grant: None }
    }
}

struct Fixture {
    origin: String,
    backend: SocketAddr,
    mode: Mode,
    action: &'static str,
    peers: Mutex<[Peer; 2]>,
}

pub(super) fn router(backend: SocketAddr, mode: Mode, action: &'static str) -> (Router, serde_json::Value) {
    let peers = [Peer::new("affected"), Peer::new("control")];
    let credentials = peers.each_ref().map(|peer| serde_json::json!({
        "cookie": peer.cookie,
        "primary": peer.primary.0,
        "sibling": peer.sibling.0,
    }));
    let fixture = Arc::new(Fixture {
        origin: format!("https://{backend}"),
        backend,
        mode, action,
        peers: Mutex::new(peers),
    });
    let router = Router::new()
        .route("/", get(|| async { Html("<!doctype html><title>Organization fixture</title>") })
            .post(control))
        .route("/ws", get(upgrade))
        .with_state(fixture);
    let origin = PrivateOrigin::parse(&format!("https://{backend}")).unwrap();
    (origin.protect(router), serde_json::json!(credentials))
}

impl Fixture {
    fn route<'a>(&'a self, origin: &'a PrivateOrigin, peer: SocketAddr) -> OrganizationRoute<'a> {
        let selection = Selection { tab: "primary", target: TARGET };
        match self.mode {
            Mode::Direct => OrganizationRoute::Direct { origin, selection, approved: Some(selection) },
            Mode::Serve => OrganizationRoute::Serve {
                policy: ServePolicy { origin, backend: self.backend, local_selection: selection },
                entry: EntryEvidence {
                    ingress: Ingress::PrivateHttps { origin: &self.origin },
                    backend: self.backend, peer,
                    approved_org_operator: true, password_verified: true,
                    host_approved_selection: Some(selection),
                },
                connection: ServeConnection { local: self.backend, peer },
            },
            _ => panic!("unsupported organization fixture route"),
        }
    }
}

async fn control(
    State(fixture): State<Arc<Fixture>>,
    ConnectInfo(remote): ConnectInfo<SocketAddr>,
    request: Request,
) -> Response {
    let mut peers = fixture.peers.lock().await;
    let proof = request.headers().get("x-fixture-tab").and_then(|v| v.to_str().ok());
    let Some(peer) = peers.iter_mut().find(|peer| proof == Some(peer.primary.0.as_str())) else {
        return StatusCode::FORBIDDEN.into_response();
    };
    let origin = PrivateOrigin::parse(&fixture.origin).unwrap();
    let Some(selection) = fixture.route(&origin, remote).authorize(
        &peer.runtime, &peer.primary.1, &peer.primary.1, &request,
    ) else { return StatusCode::FORBIDDEN.into_response() };
    match request.headers().get("x-fixture-action").map(|v| v.as_bytes()) {
        Some(b"issue") => {
            peer.grant = peer.runtime.issue(&peer.primary.1, selection.target, Instant::now());
            if peer.grant.is_none() {
                return StatusCode::FORBIDDEN.into_response();
            }
        }
        Some(b"invalidate") if fixture.action == "disabled" => peer.runtime.disable(),
        Some(b"invalidate") if fixture.action == "offboarding" => peer.runtime.revoke_role(),
        Some(b"invalidate") if fixture.action == "logout" => return peer.runtime.logout(request.headers()),
        _ => return StatusCode::FORBIDDEN.into_response(),
    }
    StatusCode::NO_CONTENT.into_response()
}

async fn upgrade(
    State(fixture): State<Arc<Fixture>>,
    ConnectInfo(remote): ConnectInfo<SocketAddr>,
    ws: WebSocketUpgrade,
    request: Request,
) -> Response {
    let denied = || StatusCode::FORBIDDEN.into_response();
    let mut protocols = request.headers().get_all(header::SEC_WEBSOCKET_PROTOCOL).iter();
    let Some(proof) = protocols.next().and_then(|v| v.to_str().ok())
        .and_then(|v| v.split_once(','))
        .filter(|(protocol, _)| *protocol == PROTOCOL)
        .map(|(_, proof)| proof.trim()) else { return denied() };
    if protocols.next().is_some() {
        return denied();
    }
    let mut peers = fixture.peers.lock().await;
    let Some(peer) = peers.iter_mut().find(|peer| proof == peer.primary.0 || proof == peer.sibling.0)
        else { return denied() };
    let Some(grant) = &peer.grant else { return denied() };
    let tab = if proof == peer.primary.0 { &peer.primary.1 } else { &peer.sibling.1 };
    let origin = PrivateOrigin::parse(&fixture.origin).unwrap();
    let Some(session) = fixture.route(&origin, remote).upgrade(
        &mut peer.runtime, grant, tab, &peer.primary.1, &request, Instant::now(),
    ) else { return denied() };
    ws.protocols([PROTOCOL]).on_upgrade(move |mut socket| async move {
        loop {
            let text = tokio::select! {
                biased;
                _ = session.closed() => break,
                frame = socket.recv() => match frame {
                    Some(Ok(Message::Text(text))) => text,
                    _ => break,
                },
            };
            tokio::select! {
                biased;
                _ = session.closed() => break,
                result = socket.send(Message::Text(text)) => if result.is_err() { break },
            }
        }
    })
}
