use std::collections::HashSet;
use std::time::Instant;

use crate::presentation::Presentation;
use crate::report::{Carrier, Generation, Loss, elapsed_us};
use crate::session::Session;
use crate::{Picture, Transport, bounded, handshake, round};

pub(crate) struct RecoveryOutcome {
    pub(crate) loss: Loss,
    pub(crate) reconnect: Generation,
    pub(crate) stale_rejected: bool,
    pub(crate) partial_rejected: bool,
}

pub(crate) async fn run(
    carrier: Carrier,
    pictures: &[[Picture; 2]; 4],
    mut presentation: Option<Presentation>,
) -> RecoveryOutcome {
    assert!(pictures[0][0].side == 64 && pictures[1][0].side == 64, "invalid recovery order");
    assert!(pictures[1][1].side == 256, "invalid recovery order");

    // Start an initial session, begin an active screen frame, and cut the network
    // after only a prefix of that frame crosses the carrier. Both connections use
    // the same long-lived host and controller identities, each with a fresh handshake.
    let pair = handshake::SyntheticPair::generate();
    let start = Instant::now();
    let mut old_link = bounded("lossy carrier admission", Transport::connect_lossy(carrier, 1)).await;
    let loss_connect_us = elapsed_us(start);
    let start = Instant::now();
    let (mut old_session, loss_handshake_bytes) =
        bounded("lossy Known handshake", Session::new_with_pair(1, &mut old_link, &pair)).await;
    let loss_handshake_us = elapsed_us(start);
    let lost_packet = old_session.video(&pictures[0][0]);
    let partial = bounded("partial frame loss", old_link.break_during_video(&lost_packet)).await;
    assert!(partial.declared_bytes == lost_packet.len(), "partial frame length mismatch");
    assert!(partial.partial_bytes < lost_packet.len(), "partial frame completed");
    bounded("lost carrier teardown", old_link.abort()).await;
    drop(old_session);

    // Reconnect with a new generation, fresh admission and fresh Known handshake.
    let start = Instant::now();
    let mut link = bounded("recovery carrier admission", Transport::connect(carrier, 2)).await;
    let reconnect_connect_us = elapsed_us(start);
    let start = Instant::now();
    let (mut session, reconnect_handshake_bytes) =
        bounded("recovered Known handshake", Session::new_with_pair(2, &mut link, &pair)).await;
    let reconnect_handshake_us = elapsed_us(start);

    // Neither the full old-connection frame nor its partial prefix may open under
    // the re-authenticated session keys, and rejection must leave it usable.
    let stale_rejected = session.rejects_foreign_video(&lost_packet);
    let partial_frame = &lost_packet[..partial.partial_bytes];
    let partial_rejected = session.rejects_foreign_video(partial_frame);
    assert!(stale_rejected, "stale old-connection frame opened under new keys");
    assert!(partial_rejected, "partial old-connection frame opened under new keys");

    let mut seen = HashSet::with_capacity(4);
    let [small_picture, large_picture] = &pictures[1];
    let small_round = bounded(
        "recovered 64px round trip",
        round(&mut link, &mut session, small_picture, &mut seen, &mut presentation),
    )
    .await;
    let large_round = bounded(
        "recovered 256px round trip",
        round(&mut link, &mut session, large_picture, &mut seen, &mut presentation),
    )
    .await;
    bounded("recovered carrier close", link.close()).await;
    assert!(seen.len() == 4, "incomplete recovered sealed packet sequence");

    RecoveryOutcome {
        loss: Loss {
            generation: 1,
            connect_us: loss_connect_us,
            handshake_us: loss_handshake_us,
            handshake_bytes: loss_handshake_bytes,
            side: pictures[0][0].side,
            declared_bytes: partial.declared_bytes,
            partial_bytes: partial.partial_bytes,
            completed: false,
        },
        reconnect: Generation {
            generation: 2,
            connect_us: reconnect_connect_us,
            handshake_us: reconnect_handshake_us,
            handshake_bytes: reconnect_handshake_bytes,
            rounds: [small_round, large_round],
        },
        stale_rejected,
        partial_rejected,
    }
}

#[tokio::test]
async fn partial_wire_frame_is_rejected_at_every_cut() {
    let packet = vec![0x5a; 64];
    let wire = rete_proto::framing::frame(&packet);
    for cut in 1..wire.len() {
        let mut reader = &wire[..cut];
        let mut out = Vec::new();
        assert!(
            rete_link::wire::read_frame(&mut reader, 32 * 1024, &mut out).await.is_err(),
            "partial wire frame accepted at cut {cut}"
        );
    }
    let mut reader = wire.as_slice();
    let mut out = Vec::new();
    assert!(rete_link::wire::read_frame(&mut reader, 32 * 1024, &mut out).await.unwrap());
    assert_eq!(out, packet);
}
