use super::*;
use crate::wire::WireError;
use std::future::Future;
use std::io::ErrorKind;
use std::pin::pin;
use std::task::{Context, Poll, Waker};
use tokio::io::duplex;
use tokio::time::timeout;

const BUFFER: usize = 8;
pub(super) const DEADLINE: Duration = Duration::from_secs(5);
pub(super) const ALLOWED: RoomGates = RoomGates {
    enabled: true,
    organization_allows: true,
    entitled: true,
    peer_supported: true,
};
pub(super) const DENIED: RoomGates = RoomGates {
    entitled: false,
    ..ALLOWED
};

pub(super) async fn exchange(
    room: &Room,
    cursor: Option<&ReplicaCursor>,
    replica: &mut Replica,
) -> Result<bool, SyncError> {
    let (mut writer, mut reader) = duplex(BUFFER);
    let (sent, received) = timeout(DEADLINE, async {
        tokio::join!(
            async move { room.send_updates(ALLOWED, cursor, &mut writer).await },
            replica.receive_updates(ALLOWED, &mut reader),
        )
    })
    .await
    .expect("bounded stream transfer stalled");
    sent.expect("host stream send failed");
    received
}

#[tokio::test]
async fn stream_reconnect_after_partial_frame_under_backpressure() {
    let id = [31; 16];
    let now = Instant::now();
    let mut room = Room::new(id, ALLOWED).unwrap();
    let mut replica = Replica::new(id, ALLOWED).unwrap();
    let member = room
        .admit(
            1,
            MemberPermissions {
                chat: true,
                ..MemberPermissions::default()
            },
            ALLOWED,
            now,
        )
        .unwrap();
    room.submit(ALLOWED, member, 1, Intent::Chat("before".into()), now)
        .unwrap();
    assert!(exchange(&room, None, &mut replica).await.unwrap());
    let before = replica.trusted_view(ALLOWED).unwrap();
    let checkpoint = replica.checkpoint();

    room.submit(ALLOWED, member, 2, Intent::Chat("after".into()), now)
        .unwrap();
    let (mut writer, mut reader) = duplex(BUFFER);
    {
        // With no reader polled, the prefix and part of the payload fit.
        let mut send = pin!(room.send_updates(ALLOWED, Some(&checkpoint), &mut writer));
        let mut context = Context::from_waker(Waker::noop());
        assert!(matches!(send.as_mut().poll(&mut context), Poll::Pending));
    }
    drop(writer);
    assert!(matches!(
        timeout(DEADLINE, replica.receive_updates(ALLOWED, &mut reader))
            .await
            .unwrap(),
        Err(SyncError::Wire(WireError::Io(error))) if error.kind() == ErrorKind::UnexpectedEof
    ));
    drop(reader);
    assert_eq!(replica.trusted_view(ALLOWED).unwrap(), before);

    let mut current = Replica::new(id, ALLOWED).unwrap();
    assert!(exchange(&room, None, &mut current).await.unwrap());
    let expected = current.trusted_view(ALLOWED).unwrap();
    assert_ne!(expected, before);
    for _ in 0..2 {
        assert!(
            exchange(&room, Some(&checkpoint), &mut replica)
                .await
                .unwrap()
        );
        assert_eq!(replica.trusted_view(ALLOWED).unwrap(), expected);
    }

    // A full resend would also converge, so inspect the emitted Loro update.
    let (mut writer, mut reader) = duplex(BUFFER);
    let (sent, frame) = timeout(DEADLINE, async {
        tokio::join!(
            room.send_updates(ALLOWED, Some(&checkpoint), &mut writer),
            crate::wire::read_packet(&mut reader, 4096),
        )
    })
    .await
    .expect("delta inspection stalled");
    sent.unwrap();
    let frame = frame.unwrap().unwrap();
    let meta = LoroDoc::decode_import_blob_meta(&frame[1 + id.len()..], true).unwrap();
    assert!(!meta.mode.is_snapshot());
    assert!(!meta.start_frontiers.is_empty());
}

#[tokio::test]
async fn stream_rejects_denied_and_wrong_room_updates() {
    let id = [32; 16];
    let mut room = Room::new(id, ALLOWED).unwrap();
    let mut replica = Replica::new(id, ALLOWED).unwrap();
    let mut other = Replica::new([33; 16], ALLOWED).unwrap();
    let before = replica.trusted_view(ALLOWED).unwrap();
    let other_before = other.trusted_view(ALLOWED).unwrap();
    let now = Instant::now();
    let viewer = room.admit_viewer(1, ALLOWED, now).unwrap();
    room.publish_synthetic_frame(ALLOWED, b"pending").unwrap();
    let member = room
        .admit(
            2,
            MemberPermissions {
                presence: true,
                ..MemberPermissions::default()
            },
            ALLOWED,
            now,
        )
        .unwrap();
    room.submit(ALLOWED, member, 1, Intent::SetReady(true), now)
        .unwrap();

    let foreign = other.checkpoint();
    for (gates, expected) in [
        (DENIED, RoomError::GateDenied),
        (ALLOWED, RoomError::WrongRoom),
    ] {
        let (mut writer, mut reader) = duplex(BUFFER);
        assert!(matches!(
            timeout(DEADLINE, room.send_updates(gates, Some(&foreign), &mut writer))
                .await
                .unwrap(),
            Err(SyncError::Room(error)) if error == expected
        ));
        drop(writer);
        assert!(!replica.receive_updates(ALLOWED, &mut reader).await.unwrap());
        assert_eq!(replica.trusted_view(ALLOWED).unwrap(), before);
    }
    assert_eq!(viewer.closed(), Some(ViewerClosed::GateDenied));
    assert_eq!(
        room.poll_viewer_frame(ALLOWED, &viewer),
        Err(RoomError::Membership)
    );

    assert!(matches!(
        exchange(&room, None, &mut other).await,
        Err(SyncError::Room(RoomError::WrongRoom))
    ));
    assert_eq!(other.trusted_view(ALLOWED).unwrap(), other_before);

    let (mut writer, mut reader) = duplex(BUFFER);
    timeout(DEADLINE, async {
        let (sent, ()) = tokio::join!(room.send_updates(ALLOWED, None, &mut writer), async {
            assert!(matches!(
                replica.receive_updates(DENIED, &mut reader).await,
                Err(SyncError::Room(RoomError::GateDenied))
            ));
            assert_eq!(replica.trusted_view(ALLOWED).unwrap(), before);
            assert!(replica.receive_updates(ALLOWED, &mut reader).await.unwrap());
        });
        sent.unwrap();
    })
    .await
    .expect("receiver gate check stalled");
    assert_ne!(replica.trusted_view(ALLOWED).unwrap(), before);
}
