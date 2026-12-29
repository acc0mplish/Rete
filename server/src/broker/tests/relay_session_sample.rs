use super::super::*;
use super::peer::{IO_TIMEOUT, Peer};
use rete_link::controller::{Established, FromHost, HostReceiver};
use rete_link::merge::Video;
use rete_proto::framing;
use rete_proto::media::{self, VideoHeader};
use rete_proto::session::{Codec, ControllerMsg, HostMsg, InputEvent};

const WARMUP: usize = 64;
const SAMPLES: usize = 768;

// Allow one initial relay announcement across the whole session, including quiet checks.
// Direct offers, direct media announcements, and video loss events remain failures.
async fn receive(receiver: &mut HostReceiver, relay_seen: &mut bool) -> FromHost {
    loop {
        match receiver.recv().await {
            Ok(FromHost::Control(HostMsg::MediaPath { direct: false })) if !*relay_seen => {
                *relay_seen = true;
            }
            Ok(message) => return message,
            Err(_) => panic!("host receiver returned an error"),
        }
    }
}

fn unexpected_host(message: &FromHost) -> (&'static str, Option<usize>) {
    match message {
        FromHost::Control(HostMsg::MediaPath { direct: false }) => ("MediaPath(relay)", None),
        FromHost::Control(HostMsg::MediaPath { direct: true }) => ("MediaPath(direct)", None),
        FromHost::Control(HostMsg::Direct(_)) => ("Direct", None),
        FromHost::Control(HostMsg::PathReport(_)) => ("PathReport", None),
        FromHost::Control(HostMsg::Bye(_)) => ("Bye", None),
        FromHost::Control(_) => ("Control", None),
        FromHost::Pong(_) => ("Pong", None),
        FromHost::Video {
            direct: true,
            packet,
            ..
        } => ("Video(direct)", Some(packet.len())),
        FromHost::Video {
            stream: 0, packet, ..
        } => ("Video(relay)", Some(packet.len())),
        FromHost::Video { packet, .. } => ("Video(other stream)", Some(packet.len())),
        FromHost::VideoEvent(_, Video::Skipped { .. }) => ("VideoEvent(Skipped)", None),
        FromHost::VideoEvent(_, Video::Lost { .. }) => ("VideoEvent(Lost)", None),
        FromHost::VideoEvent(_, Video::Keyframe { .. }) => ("VideoEvent(Keyframe)", None),
        FromHost::VideoEvent(_, Video::Frame(frame)) => {
            ("VideoEvent(Frame)", Some(frame.data.len()))
        }
        FromHost::Audio(packet) => ("Audio", Some(packet.len())),
    }
}

pub(super) fn seal_input(link: &mut Established, t: u64, text: String) -> Vec<u8> {
    let mut frame = framing::encode(&ControllerMsg::Input {
        t,
        events: vec![InputEvent::Text { text }],
    });
    assert!(link.control.1.seal_frame(&mut frame).is_ok());
    frame
}

pub(super) async fn measure(peer: &mut Peer, phase: &str, marker: u8) {
    let epoch = Instant::now();
    let mut seq = 0;
    let mut relay_seen = false;
    for size in [16 * 1024, 256 * 1024] {
        let payload = vec![marker; size];
        let mut video = Samples::new();
        let mut input = Samples::new();
        for sample in 0..WARMUP + SAMPLES {
            seq += 1;
            let header = VideoHeader {
                seq,
                stream: 0,
                key: true,
                codec: Codec::H264,
                width: 8,
                height: 8,
                capture_us: 0,
                reference: None,
            }
            .encode();
            let packet = media::frame(&header, &[&payload]);
            // The wire reader consumes the four-byte framing prefix before decryption.
            let expected = &packet[4..];
            let outbound = packet.clone().into();
            let start = Instant::now();
            let received = timeout(IO_TIMEOUT, async {
                assert!(peer.host.video[0].send(outbound).await.is_ok());
                receive(&mut peer.link.receiver, &mut relay_seen).await
            })
            .await
            .expect("video delivery timed out");
            let video_elapsed = start.elapsed();
            if !matches!(&received, FromHost::Video { stream: 0, direct: false, packet, .. } if packet.as_slice() == expected)
            {
                panic!(
                    "wrong video frame or route: expected {} bytes, received {:?}",
                    expected.len(),
                    unexpected_host(&received)
                );
            }

            // Sequence and phase distinguish duplicate or stale input. The receiver only
            // inspects the decoded request in memory and never dispatches it to a platform.
            let text = format!("{}{seq:08}", char::from(marker));
            let start = Instant::now();
            let frame = seal_input(
                &mut peer.link,
                epoch.elapsed().as_micros() as u64,
                text.clone(),
            );
            let request = timeout(IO_TIMEOUT, async {
                assert!(peer.link.control.0.write_all(&frame).await.is_ok());
                peer.host.incoming.recv().await
            })
            .await
            .expect("input delivery timed out");
            let input_elapsed = start.elapsed();
            assert!(
                matches!(request, Some(Request::Input(events)) if matches!(events.as_slice(), [InputEvent::Text { text: received }] if received == &text)),
                "wrong input notice"
            );

            if sample >= WARMUP {
                video.record(video_elapsed, payload.len());
                input.record(input_elapsed, text.len());
            }
        }

        let quiet = Duration::from_millis(100);
        let (extra_video, extra_input) = tokio::join!(
            timeout(quiet, receive(&mut peer.link.receiver, &mut relay_seen)),
            timeout(quiet, peer.host.incoming.recv())
        );
        if let Ok(message) = extra_video {
            panic!(
                "unexpected host message during quiet check: {:?}",
                unexpected_host(&message)
            );
        }
        assert!(extra_input.is_err(), "unexpected input or session closure");
        video.report(phase, size, "video");
        input.report(phase, size, "input");
    }
}

struct Samples {
    times: Vec<Duration>,
    bytes: usize,
}

impl Samples {
    fn new() -> Self {
        Self {
            times: Vec::with_capacity(SAMPLES),
            bytes: 0,
        }
    }

    fn record(&mut self, elapsed: Duration, bytes: usize) {
        self.times.push(elapsed);
        self.bytes += bytes;
    }

    fn report(mut self, phase: &str, video_size: usize, kind: &str) {
        assert_eq!(self.times.len(), SAMPLES);
        self.times.sort_unstable();
        let p50 = self.times[(SAMPLES * 50).div_ceil(100) - 1];
        let p95 = self.times[(SAMPLES * 95).div_ceil(100) - 1];
        let seconds = self.times.iter().sum::<Duration>().as_secs_f64();
        let frames_per_sec = SAMPLES as f64 / seconds;
        let bytes_per_sec = self.bytes as f64 / seconds;
        assert!(p50 <= p95 && frames_per_sec.is_finite() && bytes_per_sec.is_finite());
        println!(
            "{phase} {kind} video_payload_bytes={video_size} samples={SAMPLES} p50_us={} p95_us={} frames_per_sec={frames_per_sec:.1} application_bytes_per_sec={bytes_per_sec:.1}",
            p50.as_micros(),
            p95.as_micros(),
        );
    }
}
