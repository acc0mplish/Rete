use std::time::{Duration, Instant};

use rete_link::secure::{
    self, Admission, Gate, Identity, Initiated, InitiatorParams, Responded, ResponderParams,
};
use rete_proto::framing;
use rete_proto::handshake::{Confirm, HandshakeInit, HandshakeReply, Pattern, PublicKey};
use rete_proto::session::QualitySettings;

use crate::{Transport, report::MAX_PACKET};

const PAIR_CODE: u32 = 123_456;
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);

pub(crate) struct SyntheticPair {
    host: Identity,
    controller: Identity,
}

impl SyntheticPair {
    pub(crate) fn generate() -> Self {
        Self {
            host: Identity::generate(),
            controller: Identity::generate(),
        }
    }
}

struct KnownController {
    host: Identity,
    controller_key: PublicKey,
}

impl Gate for KnownController {
    fn identity(&self) -> Identity {
        self.host.clone()
    }

    fn is_known(&self, key: &PublicKey) -> bool {
        key == &self.controller_key
    }
}

pub(crate) async fn known_with_pair(
    link: &mut Transport,
    pair: &SyntheticPair,
) -> (Initiated, Responded, [usize; 3]) {
    let deadline = Instant::now() + HANDSHAKE_TIMEOUT;
    if let Transport::Tls443(tls) = link {
        tls.begin_handshake(deadline);
    }
    let result = tokio::time::timeout_at(deadline.into(), exchange(link, pair))
        .await
        .unwrap_or_else(|_| panic!("Known handshake timed out"));
    // A ready future can finish in one poll even after the timer expires.
    check_completion(deadline, Instant::now());
    result
}

fn check_completion(deadline: Instant, completed: Instant) {
    assert!(completed < deadline, "Known handshake timed out");
}

#[test]
fn known_completion_rejects_exact_and_late_deadlines() {
    let start = Instant::now();
    let boundary = start + Duration::from_secs(10);
    let deadline = start + HANDSHAKE_TIMEOUT;
    let tick = Duration::from_nanos(1);
    check_completion(deadline, boundary - tick);
    for completed in [boundary, boundary + tick] {
        assert!(std::panic::catch_unwind(|| check_completion(deadline, completed)).is_err());
    }
}

async fn exchange(
    link: &mut Transport,
    pair: &SyntheticPair,
) -> (Initiated, Responded, [usize; 3]) {
    let gate = KnownController {
        host: pair.host.clone(),
        controller_key: *pair.controller.public(),
    };
    let intro = secure::controller_intro(
        "synthetic controller", "synthetic", QualitySettings::default(), false, vec![], false,
    );
    let (initiator, init) = secure::initiate(InitiatorParams {
        code: PAIR_CODE,
        me: &pair.controller,
        host_key: Some(*pair.host.public()),
        pairing: None,
        intro: &intro,
    })
    .unwrap_or_else(|_| panic!("could not initialize Known handshake"));

    let delivered_init = deliver(link, 0, &init).await;
    let request: HandshakeInit = framing::decode_known(&delivered_init)
        .unwrap_or_else(|_| panic!("invalid handshake init"));
    assert!(request.pattern == Pattern::Known && request.pake.is_none(), "expected Known init");

    let mut reply = Vec::new();
    let (mut host, reader) = secure::respond(
        &delivered_init,
        &mut reply,
        async { panic!("Known handshake used pairing reader") },
        ResponderParams { code: PAIR_CODE, gate: &gate },
    )
    .await
    .unwrap_or_else(|_| panic!("Known handshake response failed"));
    let reader: Option<tokio::io::Empty> = reader;
    assert!(reader.is_none() && host.admission == Admission::Known, "expected Known admission");

    let delivered_reply = deliver(link, 1, &reply).await;
    let response: HandshakeReply = framing::decode_known(frame_body(&delivered_reply))
        .unwrap_or_else(|_| panic!("invalid handshake reply"));
    assert!(response.pake.is_none(), "unexpected pairing data in reply");
    let mut confirm = Vec::new();
    let controller = initiator.finish(&mut delivered_reply.as_slice(), &mut confirm)
        .await
        .unwrap_or_else(|_| panic!("Known handshake finish failed"));

    let delivered_confirm = deliver(link, 2, &confirm).await;
    let mut sealed = frame_body(&delivered_confirm).to_vec();
    host.opener.open(&mut sealed).unwrap_or_else(|_| panic!("could not open Confirm"));
    let _: Confirm = framing::decode_known(&sealed)
        .unwrap_or_else(|_| panic!("invalid Confirm"));

    assert!(controller.secured.peer == *pair.host.public(), "unexpected host identity");
    assert!(host.secured.peer == *pair.controller.public(), "unexpected controller identity");
    assert!(controller.session_version == host.session_version, "session version mismatch");
    (controller, host, [init.len(), reply.len(), confirm.len()])
}

async fn deliver(link: &mut Transport, index: u8, packet: &[u8]) -> Vec<u8> {
    let delivered = link.handshake(index, packet).await;
    assert!(delivered == packet, "handshake carrier delivery mismatch");
    delivered
}

fn frame_body(packet: &[u8]) -> &[u8] {
    let (body, tail) = framing::split(packet, MAX_PACKET - framing::PREFIX)
        .ok()
        .flatten()
        .unwrap_or_else(|| panic!("invalid handshake frame length"));
    assert!(tail.is_empty(), "unexpected bytes after handshake frame");
    body
}
