use rete_link::secure::{Opener, Sealer};
use rete_link::transport;
use rete_proto::framing;
use rete_proto::media::{self, VideoHeader};
use rete_proto::session::{Codec, ControllerMsg, InputEvent, QualitySettings};

use crate::{Picture, Transport, handshake, presentation::Presentation, report::MAX_PACKET};

const SIDES: [u16; 2] = [64, 256];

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
    pub(crate) async fn new(generation: u8, link: &mut Transport) -> (Self, [usize; 3]) {
        assert!((1..=4).contains(&generation), "invalid generation");
        let pair = handshake::SyntheticPair::generate();
        Self::new_with_pair(generation, link, &pair).await
    }

    pub(crate) async fn new_with_pair(
        generation: u8,
        link: &mut Transport,
        pair: &handshake::SyntheticPair,
    ) -> (Self, [usize; 3]) {
        assert!((1..=4).contains(&generation), "invalid generation");
        let (mut controller, mut host, handshake_bytes) =
            handshake::known_with_pair(link, pair).await;
        let session = Self {
            generation,
            round: 0,
            phase: Phase::Video,
            video_sealer: host.secured.video.remove(0).sealer,
            video_opener: controller.secured.video.remove(0).opener,
            input_sealer: controller.sealer,
            input_opener: host.opener,
            pending: Vec::new(),
        };
        (session, handshake_bytes)
    }

    pub(crate) fn video(&mut self, picture: &Picture) -> Vec<u8> {
        self.check_picture(picture, Phase::Video);
        let header = self.header(picture).encode();
        let frame = media::frame(&header, &[&picture.bytes]);
        self.pending = seal(frame, &mut self.video_sealer);
        self.phase = Phase::Display;
        self.pending.clone()
    }

    pub(crate) async fn display(
        &mut self,
        picture: &Picture,
        packet: Vec<u8>,
        presentation: Option<&mut Presentation>,
    ) -> Vec<u8> {
        self.check_picture(picture, Phase::Display);
        assert!(packet == self.pending, "video carrier changed packet");
        let body = open(&packet, &mut self.video_opener);
        let header = self.header(picture);
        assert!(VideoHeader::decode(&body) == Some(header), "incorrect video header");
        let encoded = header.encode();
        let payload = body.strip_prefix(&*encoded).expect("incorrect video payload");
        assert!(payload == picture.bytes.as_slice(), "incorrect video payload");
        if let Some(view) = presentation {
            view.present(self.generation, picture.side, payload).await;
        }
        self.pending = seal(framing::encode(&self.input_sample()), &mut self.input_sealer);
        self.phase = Phase::Receive;
        self.pending.clone()
    }

    pub(crate) fn rejects_foreign_video(&mut self, packet: &[u8]) -> bool {
        assert!(self.phase == Phase::Video, "foreign video checked out of order");
        let result = open_result(packet, &mut self.video_opener);
        assert!(self.phase == Phase::Video, "foreign video changed session phase");
        result.is_err()
    }

    pub(crate) async fn receive(
        &mut self,
        picture: &Picture,
        packet: Vec<u8>,
        presentation: Option<&mut Presentation>,
    ) {
        self.check_picture(picture, Phase::Receive);
        assert!(packet == self.pending, "input carrier changed packet");
        let body = open(&packet, &mut self.input_opener);
        let message: ControllerMsg = framing::decode_known(&body)
            .unwrap_or_else(|_| panic!("could not decode input"));
        assert!(matches!(message, ControllerMsg::Input { .. }), "expected controller input");
        let expected = framing::encode(&self.input_sample());
        assert!(body == expected[framing::PREFIX..], "incorrect input sample");
        if let Some(view) = presentation {
            let ControllerMsg::Input { t: 0, events } = message else {
                panic!("unexpected presentation input");
            };
            let [InputEvent::MouseMove { x, y, stream: 0 }] = events.as_slice() else {
                panic!("unexpected presentation event");
            };
            view.point(self.generation, picture.side, *x, *y).await;
        }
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
    open_result(packet, opener).unwrap_or_else(|_| panic!("could not open session frame"))
}

fn open_result(packet: &[u8], opener: &mut Opener) -> Result<Vec<u8>, ()> {
    if packet.len() > MAX_PACKET {
        return Err(());
    }
    let Ok(Some((body, tail))) = framing::split(packet, MAX_PACKET - framing::PREFIX) else {
        return Err(());
    };
    if !tail.is_empty() {
        return Err(());
    }
    let mut body = body.to_vec();
    opener.open(&mut body).map_err(|_| ())?;
    Ok(body)
}

#[tokio::test]
async fn fresh_reauth_rejects_stale_and_partial_frames_and_remains_usable() {
    let picture = Picture { side: 64, bytes: vec![0x5a; 512] };
    let mut stale_link = Transport::Memory;
    let (mut stale, _) = Session::new(1, &mut stale_link).await;
    let stale_packet = stale.video(&picture);
    let partial = &stale_packet[..crate::partial_prefix(stale_packet.len())];

    let mut fresh_link = Transport::Memory;
    let (mut fresh, _) = Session::new(2, &mut fresh_link).await;
    assert!(fresh.rejects_foreign_video(&stale_packet), "stale frame opened under fresh keys");
    assert!(fresh.rejects_foreign_video(partial), "partial frame opened under fresh keys");

    let packet = fresh.video(&picture);
    assert!(packet != stale_packet, "fresh session reused stale ciphertext");
    let input = fresh.display(&picture, packet, None).await;
    fresh.receive(&picture, input, None).await;
}
