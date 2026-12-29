use super::room_tests::{ALL_INTENTS, ALLOWED};
use super::*;

#[tokio::test]
async fn trusted_framing_converges_after_reconnect_and_replay() {
    let id = [7; 16];
    let now = Instant::now();
    let mut host = Room::new(id, ALLOWED).unwrap();
    let mut backend = Replica::new(id, ALLOWED).unwrap();
    let first = host.admit(1, ALL_INTENTS, ALLOWED, now).unwrap();
    let second = host.admit(2, ALL_INTENTS, ALLOWED, now).unwrap();
    for (member, sequence, intent) in [
        (first, 1, Intent::SetReady(true)),
        (first, 2, Intent::RequestControl),
        (first, 3, Intent::Propose("old".into())),
        (second, 1, Intent::RequestControl),
        (second, 2, Intent::Propose("switch view".into())),
    ] {
        host.submit(ALLOWED, member, sequence, intent, now).unwrap();
    }
    let mut initial = Vec::new();
    host.send_updates(ALLOWED, None, &mut initial)
        .await
        .unwrap();
    assert!(
        backend
            .receive_updates(ALLOWED, &mut initial.as_slice())
            .await
            .unwrap()
    );
    assert_eq!(
        backend.trusted_view(ALLOWED).unwrap(),
        host.doc.get_deep_value()
    );
    let checkpoint = backend.checkpoint();

    host.disconnect(first).unwrap();
    assert!(host.doc.get_map("presence").get("1").is_none());
    assert!(host.doc.get_map("proposals").get("1:1:3").is_none());
    assert!(host.doc.get_map("proposals").get("2:1:2").is_some());
    assert_eq!(host.request_index(1), None);
    let stale = first;
    let first = host.admit(1, ALL_INTENTS, ALLOWED, now).unwrap();
    host.submit(ALLOWED, first, 1, Intent::RequestControl, now)
        .unwrap();
    assert_eq!(host.disconnect(stale), Err(RoomError::Membership));
    assert_eq!(host.request_index(1), Some(1));
    host.move_request(ALLOWED, 1, 0).unwrap();
    host.submit(
        ALLOWED,
        first,
        2,
        Intent::Annotate {
            x: 20,
            y: 30,
            text: "here".into(),
        },
        now,
    )
    .unwrap();
    host.submit(ALLOWED, second, 3, Intent::Chat("ready".into()), now)
        .unwrap();
    assert_ne!(
        backend.trusted_view(ALLOWED).unwrap(),
        host.doc.get_deep_value()
    );

    let mut gap = Vec::new();
    host.send_updates(ALLOWED, Some(&checkpoint), &mut gap)
        .await
        .unwrap();
    let mut truncated = &gap[..gap.len() - 1];
    let before = backend.trusted_view(ALLOWED).unwrap();
    assert!(matches!(
        backend.receive_updates(ALLOWED, &mut truncated).await,
        Err(SyncError::Wire(_))
    ));
    assert_eq!(backend.trusted_view(ALLOWED).unwrap(), before);
    for mut frame in [gap.as_slice(), gap.as_slice(), initial.as_slice()] {
        assert!(backend.receive_updates(ALLOWED, &mut frame).await.unwrap());
        assert_eq!(
            backend.trusted_view(ALLOWED).unwrap(),
            host.doc.get_deep_value()
        );
    }
    let LoroValue::Map(schema) = backend.trusted_view(ALLOWED).unwrap() else {
        panic!("room view must be a map");
    };
    assert_eq!(schema.len(), 5);
    for name in [
        "presence",
        "control_requests",
        "proposals",
        "annotations",
        "chat",
    ] {
        assert!(schema.contains_key(name), "missing {name}");
    }
}

#[tokio::test]
async fn full_room_revocation_survives_reconnect_and_old_delta_replay() {
    let start = Instant::now();
    let (mut host, first, other) = room_tests::full_room(start);
    let now = start + WINDOW * MAX_WRITES;
    let mut backend = Replica::new(host.id, ALLOWED).unwrap();
    let mut initial = Vec::new();
    host.send_updates(ALLOWED, None, &mut initial)
        .await
        .unwrap();
    assert!(
        backend
            .receive_updates(ALLOWED, &mut initial.as_slice())
            .await
            .unwrap()
    );
    let checkpoint = backend.checkpoint();
    assert_eq!(
        host.submit(ALLOWED, first, 5, Intent::CancelOwnRequest, now),
        Err(RoomError::Capacity)
    );
    let observer = host
        .admit(1, MemberPermissions::default(), ALLOWED, now)
        .unwrap();
    assert_eq!(
        host.submit(ALLOWED, first, 5, Intent::RequestControl, now),
        Err(RoomError::Membership)
    );
    assert_eq!(
        host.submit(ALLOWED, observer, 1, Intent::SetReady(true), now),
        Err(RoomError::Permission)
    );
    assert_eq!(host.request_index(1), None);
    assert_eq!(host.request_index(11), Some(0));
    assert_eq!(host.doc.get_map("presence").len(), 1);
    assert_eq!(host.doc.get_map("proposals").len(), 2);
    assert!(host.doc.get_map("presence").get("11").is_some());
    assert!(host.doc.get_map("proposals").get("11:1:3").is_some());
    assert!(host.doc.get_map("proposals").get("11:1:4").is_some());
    host.remove_request(ALLOWED, 11).unwrap();
    assert_eq!(host.request_index(11), None);
    assert_eq!(
        host.submit(ALLOWED, other, 509, Intent::RequestControl, now),
        Err(RoomError::Capacity)
    );
    host.disconnect(other).unwrap();
    assert_eq!(host.doc.get_map("presence").len(), 0);
    assert_eq!(host.doc.get_map("proposals").len(), 0);
    assert_eq!(host.writes, MAX_WRITES);
    let mut gap = Vec::new();
    host.send_updates(ALLOWED, Some(&checkpoint), &mut gap)
        .await
        .unwrap();
    for mut frame in [gap.as_slice(), initial.as_slice()] {
        assert!(backend.receive_updates(ALLOWED, &mut frame).await.unwrap());
        assert_eq!(
            backend.trusted_view(ALLOWED).unwrap(),
            host.doc.get_deep_value()
        );
    }
}

#[tokio::test]
async fn wrong_room_schema_and_oversize_are_rejected_before_import() {
    let mut other = Replica::new([2; 16], ALLOWED).unwrap();
    let now = Instant::now();
    let mut host = Room::new([1; 16], ALLOWED).unwrap();
    let member = host.admit(1, ALL_INTENTS, ALLOWED, now).unwrap();
    host.submit(ALLOWED, member, 1, Intent::Chat("private room".into()), now)
        .unwrap();
    let before = other.trusted_view(ALLOWED).unwrap();
    let mut packet = Vec::new();
    assert!(matches!(
        host.send_updates(ALLOWED, Some(&other.checkpoint()), &mut packet)
            .await,
        Err(SyncError::Room(RoomError::WrongRoom))
    ));
    assert!(packet.is_empty());
    host.send_updates(ALLOWED, None, &mut packet).await.unwrap();
    assert!(matches!(
        other.receive_updates(ALLOWED, &mut packet.as_slice()).await,
        Err(SyncError::Room(RoomError::WrongRoom))
    ));

    packet[4] = 255;
    assert!(matches!(
        other.receive_updates(ALLOWED, &mut packet.as_slice()).await,
        Err(SyncError::Schema)
    ));
    let prefix = u32::MAX.to_le_bytes();
    assert!(matches!(
        other.receive_updates(ALLOWED, &mut prefix.as_slice()).await,
        Err(SyncError::Wire(_))
    ));
    assert_eq!(other.trusted_view(ALLOWED).unwrap(), before);
}
