use super::super::*;
use rete_link::controller::{Established, FromHost};
use rete_link::host::Admission;
use rete_proto::envelope::{EnvelopeHeader, EnvelopeKind, Negotiated};
use rete_proto::framing;
use rete_proto::handshake::SessionMode;
use rete_proto::negotiation::SESSION_2;
use rete_proto::session::{ControllerMsg, HostMsg};

pub(super) struct TrustedPeer {
    host: Identity,
    backend: Identity,
}

impl TrustedPeer {
    pub(super) fn new() -> Self {
        Self {
            host: Identity::generate(),
            backend: Identity::generate(),
        }
    }
}

impl Gate for TrustedPeer {
    fn identity(&self) -> Identity {
        self.host.clone()
    }

    fn is_known(&self, key: &PublicKey) -> bool {
        key == self.backend.public()
    }

    fn view_only(&self) -> watch::Receiver<bool> {
        watch::channel(true).1
    }
}

pub(super) struct Connection {
    signal: Signal,
    pub(super) resume: ResumeToken,
    host: HostStreams,
    link: Established,
    _kick: watch::Sender<ByeReason>,
    _routing: rete_link::tasks::OwnedTask<()>,
}

impl Connection {
    pub(super) async fn open(
        cfg: &LinkConfig,
        host: &mut Signal,
        host_router: &Arc<Router>,
        code: u32,
        peer: &TrustedPeer,
        resume: Option<ResumeToken>,
    ) -> Self {
        let mut signal = connect_signal(cfg, Role::Controller, None).await.unwrap();
        let (router, routing) = Router::start(&signal.conn);
        let intro = secure::controller_intro(
            "synthetic-backend",
            "test",
            QualitySettings::default(),
            false,
            Vec::new(),
            false,
        );
        assert_eq!(intro.version, SESSION_2);
        let (initiator, init) = secure::initiate(InitiatorParams {
            code,
            me: &peer.backend,
            host_key: Some(*peer.host.public()),
            pairing: None,
            intro: &intro,
        })
        .unwrap();
        let grant = ask_with(&mut signal, 1, code, resume, init).await.unwrap();
        let message = next(host).await;
        let (incoming, kick) = incoming(host, host_router, code, message);
        let (host, link) = tokio::join!(
            HostStreams::open(&incoming, 2, 16, peer),
            establish(&router, &signal.conn, grant.session_id, initiator),
        );
        let (mut host, admitted) = host.unwrap();
        assert_eq!(&admitted.key, peer.backend.public());
        assert!(matches!(admitted.admission, Admission::Known));
        assert!(matches!(admitted.mode, SessionMode::ViewOnly));
        let link = link.unwrap();
        assert_eq!(&link.peer, peer.host.public());
        host.incoming.confirmation().await.unwrap();
        host.incoming.confirmed();
        Self {
            signal,
            resume: grant.resume,
            host,
            link,
            _kick: kick,
            _routing: routing,
        }
    }

    pub(super) fn session_id(&self) -> u64 {
        self.link.session_id
    }

    pub(super) async fn negotiate_room(&mut self, epoch: u16) -> EnvelopeHeader {
        // The fixture prearranges a backend-opened scope, then verifies the
        // host Accept over the authenticated control lane.
        let mut scope = EnvelopeHeader {
            extension_id: 60_576,
            kind: EnvelopeKind::Accept,
            wire_version: 1,
            subsession_id: 1,
            envelope_generation: epoch,
            negotiated: Some(Negotiated {
                selected_wire: 1,
                read_only: true,
                expires_in_secs: None,
                subsession_limit: 1,
            }),
            refuse_reason: None,
            payload: None,
        };
        self.host.out.send(&HostMsg::ModuleControl(scope.clone())).unwrap();
        assert!(matches!(self.recv().await, HostMsg::ModuleControl(accepted) if accepted == scope));
        scope.kind = EnvelopeKind::Data;
        scope.negotiated = None;
        scope
    }

    pub(super) async fn relay_room(&mut self, data: EnvelopeHeader) -> EnvelopeHeader {
        let message = HostMsg::ModuleBulk(data);
        assert_eq!(message.lane(), SessionLane::Bulk);
        self.host.out.send(&message).unwrap();
        match self.recv().await {
            HostMsg::ModuleBulk(received) => received,
            _ => panic!("expected a typed room bulk envelope"),
        }
    }

    async fn recv(&mut self) -> HostMsg {
        loop {
            match self.link.receiver.recv().await.unwrap() {
                FromHost::Control(HostMsg::MediaPath { direct: false }) => {}
                FromHost::Control(message) => return message,
                _ => panic!("unexpected message on the protected relay session"),
            }
        }
    }

    pub(super) fn close(mut self) -> Vec<u8> {
        let mut stale = framing::encode(&ControllerMsg::Settings(QualitySettings::default()));
        self.link.control.1.seal_frame(&mut stale).unwrap();
        self.signal.conn.close(0u32.into(), b"");
        stale
    }

    pub(super) async fn reject_old_session(&self, old_id: u64, sealed: &[u8]) {
        let mut stream = open_lane(&self.signal.conn, old_id, SessionLane::Control)
            .await
            .unwrap();
        // A broker can stop the stream before the body write completes.
        match stream.write_all(sealed).await {
            Ok(()) | Err(quinn::WriteError::Stopped(_)) => {}
            Err(error) => panic!("old session write failed: {error}"),
        }
        assert_eq!(stream.stopped().await.unwrap(), Some(VarInt::from_u32(1)));
    }
}
