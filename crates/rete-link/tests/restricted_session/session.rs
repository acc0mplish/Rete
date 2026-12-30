use std::time::Duration;

use rete_link::secure::{
    self, Admission, Gate, Identity, InitiatorParams, Opener, ResponderParams, Sealer,
};
use rete_link::{transport, wire};
use rete_proto::framing;
use rete_proto::handshake::{Confirm, PublicKey};
use rete_proto::media::{self, VideoHeader};
use rete_proto::session::{Codec, ControllerMsg, InputEvent, QualitySettings};

use crate::Picture;

const PAIR_CODE: u32 = 123_456;
const MAX_PACKET: usize = 32 * 1024;
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);
const SIDES: [u16; 2] = [64, 256];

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

#[derive(Clone, Copy, PartialEq, Eq)]
enum Phase {
    Video,
    Display,
    Receive,
    Done,
}

pub(crate) struct Session {
    generation: u8,
    round: usize,
    phase: Phase,
    video_sealer: Sealer,
    video_opener: Opener,
    input_sealer: Sealer,
    input_opener: Opener,
    pending: Vec<u8>,
}

impl Session {
    pub(crate) async fn new(generation: u8) -> Self {
        assert!((1..=4).contains(&generation), "invalid generation");
        let controller = Identity::generate();
        let gate = KnownController {
            host: Identity::generate(),
            controller_key: *controller.public(),
        };
        let intro = secure::controller_intro(
            "synthetic controller", "synthetic", QualitySettings::default(), false, vec![], false,
        );
        let (initiator, init) = secure::initiate(InitiatorParams {
            code: PAIR_CODE,
            me: &controller,
            host_key: Some(*gate.host.public()),
            pairing: None,
            intro: &intro,
        })
        .unwrap_or_else(|_| panic!("could not initialize Known handshake"));

        let (controller_pipe, host_pipe) = tokio::io::duplex(MAX_PACKET);
        let (mut cr, mut cw) = tokio::io::split(controller_pipe);
        let (mut hr, mut hw) = tokio::io::split(host_pipe);
        let controller_handshake = async move { initiator.finish(&mut cr, &mut cw).await };
        let host_handshake = async {
            let params = ResponderParams { code: PAIR_CODE, gate: &gate };
            let (mut host, reader) =
                secure::respond(&init, &mut hw, async { Ok(&mut hr) }, params).await?;
            assert!(reader.is_none(), "Known handshake used pairing reader");
            assert!(host.admission == Admission::Known, "expected Known admission");
            let mut confirm = Vec::new();
            let received = wire::read_frame(&mut hr, MAX_PACKET - framing::PREFIX, &mut confirm).await?;
            assert!(received, "missing Confirm");
            host.opener.open(&mut confirm)?;
            let _: Confirm = framing::decode_known(&confirm)?;
            Ok(host)
        };
        let (mut controller, mut host) = tokio::time::timeout(HANDSHAKE_TIMEOUT, async {
            tokio::try_join!(controller_handshake, host_handshake)
        })
        .await
        .unwrap_or_else(|_| panic!("Known handshake timed out"))
        .unwrap_or_else(|_| panic!("Known handshake or Confirm failed"));

        assert!(controller.secured.peer == *gate.host.public(), "unexpected host identity");
        assert!(host.secured.peer == gate.controller_key, "unexpected controller identity");
        assert!(controller.session_version == host.session_version, "session version mismatch");
        Self {
            generation,
            round: 0,
            phase: Phase::Video,
            video_sealer: host.secured.video.remove(0).sealer,
            video_opener: controller.secured.video.remove(0).opener,
            input_sealer: controller.sealer,
            input_opener: host.opener,
            pending: Vec::new(),
        }
    }

    pub(crate) fn video(&mut self, picture: &Picture) -> Vec<u8> {
        self.check_picture(picture, Phase::Video);
        let header = self.header(picture).encode();
        let frame = media::frame(&header, &[&picture.bytes]);
        self.pending = seal(frame, &mut self.video_sealer);
        self.phase = Phase::Display;
        self.pending.clone()
    }

    pub(crate) fn display(&mut self, picture: &Picture, packet: Vec<u8>) -> Vec<u8> {
        self.check_picture(picture, Phase::Display);
        assert!(packet == self.pending, "video carrier changed packet");
        let body = open(&packet, &mut self.video_opener);
        let header = self.header(picture);
        assert!(VideoHeader::decode(&body) == Some(header), "incorrect video header");
        let encoded = header.encode();
        assert!(
            body.strip_prefix(&*encoded) == Some(picture.bytes.as_slice()),
            "incorrect video payload"
        );
        self.pending = seal(framing::encode(&self.input_sample()), &mut self.input_sealer);
        self.phase = Phase::Receive;
        self.pending.clone()
    }

    pub(crate) fn receive(&mut self, picture: &Picture, packet: Vec<u8>) {
        self.check_picture(picture, Phase::Receive);
        assert!(packet == self.pending, "input carrier changed packet");
        let body = open(&packet, &mut self.input_opener);
        let message: ControllerMsg = framing::decode_known(&body)
            .unwrap_or_else(|_| panic!("could not decode input"));
        assert!(matches!(message, ControllerMsg::Input { .. }), "expected controller input");
        let expected = framing::encode(&self.input_sample());
        assert!(body == expected[framing::PREFIX..], "incorrect input sample");
        self.pending.clear();
        self.round += 1;
        self.phase = if self.round == SIDES.len() { Phase::Done } else { Phase::Video };
    }

    fn check_picture(&self, picture: &Picture, phase: Phase) {
        assert!(self.phase == phase, "session operation out of order");
        assert!(picture.side == SIDES[self.round], "picture size out of order");
        assert!((1..=30_000).contains(&picture.bytes.len()), "invalid picture length");
    }

    fn header(&self, picture: &Picture) -> VideoHeader {
        VideoHeader {
            seq: self.round as u32 + 1,
            stream: 0,
            key: true,
            codec: Codec::H264,
            width: picture.side,
            height: picture.side,
            capture_us: 0,
            reference: None,
        }
    }

    fn input_sample(&self) -> ControllerMsg {
        let quadrant = self.generation - 1;
        ControllerMsg::Input {
            t: 0,
            events: vec![InputEvent::MouseMove {
                x: if quadrant & 1 == 0 { 0.25 } else { 0.75 },
                y: if quadrant & 2 == 0 { 0.25 } else { 0.75 },
                stream: 0,
            }],
        }
    }
}

fn seal(frame: Vec<u8>, sealer: &mut Sealer) -> Vec<u8> {
    let packet = transport::seal(frame.into(), sealer)
        .unwrap_or_else(|_| panic!("could not seal session frame"));
    assert!(packet.len() <= MAX_PACKET, "sealed packet too large");
    packet.to_vec()
}

fn open(packet: &[u8], opener: &mut Opener) -> Vec<u8> {
    assert!(packet.len() <= MAX_PACKET, "received packet too large");
    let (body, tail) = framing::split(packet, MAX_PACKET - framing::PREFIX)
        .ok()
        .flatten()
        .unwrap_or_else(|| panic!("invalid session frame length"));
    assert!(tail.is_empty(), "unexpected bytes after session frame");
    let mut body = body.to_vec();
    opener.open(&mut body).unwrap_or_else(|_| panic!("could not open session frame"));
    body
}
