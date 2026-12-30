#![cfg(all(target_os = "linux", feature = "client"))]

#[path = "restricted_session/corpus.rs"]
mod corpus;
#[path = "restricted_session/environment.rs"]
mod environment;
#[path = "restricted_session/handshake.rs"]
mod handshake;
#[path = "restricted_session/presentation.rs"]
mod presentation;
#[path = "restricted_session/quic.rs"]
mod quic;
#[path = "restricted_session/recovery.rs"]
mod recovery;
#[path = "restricted_session/report.rs"]
mod report;
#[path = "restricted_session/session.rs"]
mod session;
#[path = "restricted_session/tls.rs"]
mod tls;

use presentation::Presentation;
use report::{Carrier, Generation, MAX_PACKET, Round, elapsed_us};
use session::Session;
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::future::Future;
use std::time::{Duration, Instant};
use tokio::time::timeout;

pub(crate) struct Picture {
    pub(crate) side: u16,
    pub(crate) bytes: Vec<u8>,
}

#[derive(Clone, Copy, Debug)]
pub(crate) struct PartialFrame {
    pub(crate) declared_bytes: usize,
    pub(crate) partial_bytes: usize,
}

pub(crate) fn partial_prefix(len: usize) -> usize {
    assert!(len >= 2, "frame too short for partial delivery");
    len / 2
}

const ORDER: [[(u8, u16); 2]; 4] = [
    [(1, 64), (1, 256)],
    [(2, 64), (2, 256)],
    [(3, 64), (3, 256)],
    [(4, 64), (4, 256)],
];
const PHASE_DEADLINE: Duration = Duration::from_secs(12);
const TRIAL_DEADLINE: Duration = Duration::from_secs(120);

enum Transport {
    Tls443(tls::Tls),
    Quic(quic::Quic),
    Memory,
}

impl Transport {
    pub(crate) async fn connect(carrier: Carrier, generation: u8) -> Self {
        match carrier {
            Carrier::Tls443 => Self::Tls443(tls::Tls::connect(generation).await),
            Carrier::Quic => Self::Quic(quic::Quic::connect(generation).await),
        }
    }

    pub(crate) async fn connect_lossy(carrier: Carrier, generation: u8) -> Self {
        match carrier {
            Carrier::Tls443 => Self::Tls443(tls::Tls::connect_lossy(generation).await),
            Carrier::Quic => Self::Quic(quic::Quic::connect(generation).await),
        }
    }

    pub(crate) async fn handshake(&mut self, index: u8, packet: &[u8]) -> Vec<u8> {
        assert!(index <= 2, "invalid handshake packet index");
        assert!((1..=MAX_PACKET).contains(&packet.len()), "invalid handshake packet length");
        match self {
            Self::Tls443(link) => link.handshake(index, packet).await,
            Self::Quic(link) => link.handshake(index, packet).await,
            Self::Memory => packet.to_vec(),
        }
    }

    pub(crate) async fn video(&mut self, packet: &[u8]) -> Vec<u8> {
        match self {
            Self::Tls443(link) => link.video(packet).await,
            Self::Quic(link) => link.video(packet).await,
            Self::Memory => packet.to_vec(),
        }
    }

    pub(crate) async fn input(&mut self, packet: &[u8]) -> Vec<u8> {
        match self {
            Self::Tls443(link) => link.input(packet).await,
            Self::Quic(link) => link.input(packet).await,
            Self::Memory => packet.to_vec(),
        }
    }

    pub(crate) async fn break_during_video(&mut self, packet: &[u8]) -> PartialFrame {
        match self {
            Self::Tls443(link) => link.break_during_video(packet),
            Self::Quic(link) => link.break_during_video(packet).await,
            Self::Memory => {
                let partial = partial_prefix(packet.len());
                PartialFrame { declared_bytes: packet.len(), partial_bytes: partial }
            }
        }
    }

    pub(crate) async fn abort(self) {
        match self {
            Self::Tls443(link) => link.abort(),
            Self::Quic(link) => link.abort().await,
            Self::Memory => {}
        }
    }

    pub(crate) async fn close(self) {
        match self {
            Self::Tls443(link) => link.close().await,
            Self::Quic(link) => link.close().await,
            Self::Memory => {}
        }
    }
}

pub(crate) async fn bounded<T>(phase: &str, operation: impl Future<Output = T>) -> T {
    timeout(PHASE_DEADLINE, operation)
        .await
        .unwrap_or_else(|_| panic!("{phase} exceeded the session deadline"))
}

pub(crate) fn check_packet(packet: &[u8], seen: &mut HashSet<[u8; 32]>) {
    assert!((1..=MAX_PACKET).contains(&packet.len()), "packet size outside lab limit");
    assert!(seen.insert(Sha256::digest(packet).into()), "repeated sealed packet");
}

pub(crate) async fn round(
    link: &mut Transport,
    session: &mut Session,
    picture: &Picture,
    seen: &mut HashSet<[u8; 32]>,
    presentation: &mut Option<Presentation>,
) -> Round {
    let video = session.video(picture);
    check_packet(&video, seen);
    let start = Instant::now();
    let delivered = link.video(&video).await;
    assert!(delivered == video, "video carrier delivery mismatch");
    let input = session.display(picture, delivered, presentation.as_mut()).await;
    assert!((1..=MAX_PACKET).contains(&input.len()), "input packet size outside lab limit");
    let delivered = link.input(&input).await;
    assert!(delivered == input, "input carrier delivery mismatch");
    if presentation.is_some() {
        check_packet(&input, seen);
    }
    session.receive(picture, delivered, presentation.as_mut()).await;
    let elapsed_us = elapsed_us(start);
    if presentation.is_none() {
        check_packet(&input, seen);
    }
    Round {
        side: picture.side,
        screen_bytes: video.len(),
        input_bytes: input.len(),
        elapsed_us,
    }
}

async fn run(
    carrier: Carrier,
    pictures: [[Picture; 2]; 4],
    mut presentation: Option<Presentation>,
) -> [Generation; 4] {
    let mut generations = Vec::with_capacity(ORDER.len());
    let mut seen = HashSet::with_capacity(16);
    for ([(generation, small), (_, large)], [first, second]) in ORDER.into_iter().zip(pictures) {
        assert!((first.side, second.side) == (small, large), "invalid round order");
        let start = Instant::now();
        let mut link = bounded("carrier admission", Transport::connect(carrier, generation)).await;
        let connect_us = elapsed_us(start);
        let start = Instant::now();
        let (mut session, handshake_bytes) = Session::new(generation, &mut link).await;
        let handshake_us = elapsed_us(start);
        let small_round = bounded(
            "64px round trip",
            round(&mut link, &mut session, &first, &mut seen, &mut presentation),
        )
        .await;
        let large_round = bounded(
            "256px round trip",
            round(&mut link, &mut session, &second, &mut seen, &mut presentation),
        )
        .await;
        bounded("carrier close", link.close()).await;
        generations.push(Generation {
            generation,
            connect_us,
            handshake_us,
            handshake_bytes,
            rounds: [small_round, large_round],
        });
    }
    assert!(seen.len() == 16, "incomplete sealed packet sequence");
    generations.try_into().ok().expect("incomplete generation sequence")
}

fn trial(carrier: Carrier) {
    let uid = environment::require_isolation(carrier);
    let isolated = presentation::enabled();
    let corpus::Corpus { sha256, pictures } = corpus::load(uid);
    let udp = environment::observe_udp(carrier);
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("cannot create session runtime");
    let generations = runtime.block_on(async {
        let presentation = isolated.then(|| Presentation::attach(uid));
        timeout(TRIAL_DEADLINE, run(carrier, pictures, presentation))
            .await
            .expect("restricted session trial exceeded deadline")
    });
    report::emit(carrier, udp, sha256, generations, isolated);
}

fn recovery_trial(carrier: Carrier) {
    let uid = environment::require_isolation(carrier);
    let isolated = presentation::enabled();
    let corpus::Corpus { sha256, pictures } = corpus::load(uid);
    let udp = environment::observe_udp(carrier);
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("cannot create recovery runtime");
    let outcome = runtime.block_on(async {
        let presentation = isolated.then(|| Presentation::attach(uid));
        timeout(TRIAL_DEADLINE, recovery::run(carrier, &pictures, presentation))
            .await
            .expect("restricted recovery trial exceeded deadline")
    });
    report::emit_recovery(
        carrier,
        udp,
        sha256,
        outcome.loss,
        outcome.reconnect,
        outcome.stale_rejected,
        outcome.partial_rejected,
        isolated,
    );
}

#[test]
#[ignore = "requires opt-in, verified corpus and isolated Linux with UDP denied"]
fn restricted_tls443() {
    trial(Carrier::Tls443);
}

#[test]
#[ignore = "requires opt-in, verified corpus and isolated Linux with UDP available"]
fn restricted_quic() {
    trial(Carrier::Quic);
}

#[test]
#[ignore = "requires opt-in, verified corpus and isolated Linux with UDP denied"]
fn restricted_recovery_tls443() {
    recovery_trial(Carrier::Tls443);
}

#[test]
#[ignore = "requires opt-in, verified corpus and isolated Linux with UDP available"]
fn restricted_recovery_quic() {
    recovery_trial(Carrier::Quic);
}
