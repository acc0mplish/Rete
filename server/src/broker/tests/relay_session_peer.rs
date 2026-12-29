use super::super::*;
use rete_link::controller::Established;
use rete_proto::SessionHeader;

pub(super) const IO_TIMEOUT: Duration = Duration::from_secs(5);

pub(super) struct Peer {
    pub signal: Signal,
    pub resume: ResumeToken,
    pub host: HostStreams,
    pub link: Established,
    _kick: watch::Sender<ByeReason>,
    _routing: rete_link::tasks::OwnedTask<()>,
}

pub(super) async fn connect(
    cfg: &LinkConfig,
    host: &mut Signal,
    host_router: &Arc<Router>,
    code: u32,
    gate: &KnownGate,
    resume: Option<ResumeToken>,
) -> Peer {
    timeout(IO_TIMEOUT, async {
        let mut signal = connect_signal(cfg, Role::Controller, None)
            .await
            .unwrap_or_else(|_| panic!("controller signal connection failed"));
        let (router, routing) = Router::start(&signal.conn);
        let (initiator, init) = initiate(code);
        let grant = ask_with(&mut signal, 1, code, resume, init)
            .await
            .unwrap_or_else(|_| panic!("broker session grant failed"));
        let msg = next(host).await;
        assert!(matches!(&msg, ServerMsg::Incoming { .. }));
        let (inc, kick) = incoming(host, host_router, code, msg);
        let (host, link) = tokio::join!(
            HostStreams::open(&inc, 2, 16, gate),
            establish(&router, &signal.conn, grant.session_id, initiator)
        );
        let (mut host, _) = host.unwrap_or_else(|_| panic!("host handshake failed"));
        let link = link.unwrap_or_else(|_| panic!("controller handshake failed"));
        host.incoming
            .confirmation()
            .await
            .unwrap_or_else(|_| panic!("host confirmation failed"));
        host.incoming.confirmed();
        Peer {
            signal,
            resume: grant.resume,
            host,
            link,
            _kick: kick,
            _routing: routing,
        }
    })
    .await
    .expect("session setup timed out")
}

pub(super) async fn reject_stale_input(conn: &quinn::Connection, sid: u64, sealed: Vec<u8>) {
    timeout(IO_TIMEOUT, async {
        // Send the old authenticated input with its original routing header on the new connection.
        let mut rejected = conn
            .open_uni()
            .await
            .unwrap_or_else(|_| panic!("could not open stale input stream"));
        let mut frame = SessionHeader::new(sid, SessionLane::Control)
            .encode()
            .to_vec();
        frame.extend(sealed);
        // Keep the stream open so successful delivery cannot look like a rejection.
        assert!(rejected.write_all(&frame).await.is_ok());
        assert!(
            matches!(rejected.stopped().await, Ok(Some(_))),
            "broker did not reject the stale input stream"
        );
    })
    .await
    .expect("stale input rejection timed out");
}
