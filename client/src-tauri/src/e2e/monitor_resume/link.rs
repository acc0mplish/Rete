use std::sync::Arc;
use std::time::Duration;

use rete_link::controller::{Established, establish};
use rete_link::host::Router;
use rete_link::net::Signal;
use rete_link::secure::{self, Identity, InitiatorParams};
use rete_link::wire::{read_msg, write_msg};
use rete_proto::MAX_SIGNAL_MSG;
use rete_proto::handshake::PublicKey;
use rete_proto::session::QualitySettings;
use rete_proto::signal::{ClientMsg, ResumeToken, ServerMsg, connect_outcome};

pub(super) async fn open(
    sig: &mut Signal,
    router: &Arc<Router>,
    me: &Identity,
    code: u32,
    pairing: Option<&str>,
    previous: Option<(PublicKey, ResumeToken)>,
    req_id: u32,
) -> (Established, ResumeToken) {
    let (host_key, resume, pairing) = match previous {
        Some((peer, token)) => (Some(peer), Some(token), None),
        None => (None, None, pairing),
    };
    let intro = secure::controller_intro(
        "e2e",
        "test",
        QualitySettings::default(),
        false,
        Vec::new(),
        false,
    );
    let (initiator, init) = secure::initiate(InitiatorParams {
        code,
        me,
        host_key,
        pairing,
        intro: &intro,
    })
    .unwrap_or_else(|_| panic!("failed to initiate fixture handshake"));

    let response = tokio::time::timeout(Duration::from_secs(10), async {
        write_msg(
            &mut sig.send,
            &ClientMsg::Connect {
                req_id,
                code,
                resume,
                init,
            },
        )
        .await
        .unwrap_or_else(|_| panic!("failed to send fixture connect request"));

        let mut buf = Vec::new();
        read_msg::<_, ServerMsg>(&mut sig.recv, MAX_SIGNAL_MSG, &mut buf)
            .await
            .unwrap_or_else(|_| panic!("failed to read fixture connect response"))
            .expect("fixture signal closed before connect response")
    })
    .await
    .expect("fixture connect request timed out");

    let ServerMsg::ConnectResult {
        req_id: received_id,
        grant,
        error,
    } = response
    else {
        panic!("unexpected fixture connect response");
    };
    assert_eq!(received_id, req_id, "fixture connect response ID mismatch");
    let grant = connect_outcome(grant, error)
        .unwrap_or_else(|_| panic!("fixture connect request was not approved"));
    let link = tokio::time::timeout(
        Duration::from_secs(30),
        establish(router, &sig.conn, grant.session_id, initiator),
    )
    .await
    .expect("fixture handshake timed out")
    .unwrap_or_else(|_| panic!("fixture handshake failed"));
    if let Some(peer) = host_key {
        assert!(link.peer == peer, "fixture resumed with a different host");
    }
    (link, grant.resume)
}
