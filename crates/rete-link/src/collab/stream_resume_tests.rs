use super::stream_tests::{exchange, ALLOWED, DEADLINE};
use super::*;
use tokio::io::duplex;
use tokio::time::timeout;

#[tokio::test]
async fn stream_reconnect_preserves_member_scope_after_generation_change() {
    let id = [34; 16];
    let now = Instant::now();
    let mut room = Room::new(id, ALLOWED).unwrap();
    let mut replica = Replica::new(id, ALLOWED).unwrap();
    let scoped = MemberPermissions {
        presence: true,
        request_control: true,
        ..MemberPermissions::default()
    };
    let old = room.admit(1, scoped, ALLOWED, now).unwrap();
    let peer = room.admit(2, scoped, ALLOWED, now).unwrap();
    for member in [old, peer] {
        room.submit(ALLOWED, member, 1, Intent::SetReady(true), now)
            .unwrap();
        room.submit(ALLOWED, member, 2, Intent::RequestControl, now)
            .unwrap();
    }
    assert!(exchange(&room, None, &mut replica).await.unwrap());
    let checkpoint = replica.checkpoint();
    let before = replica.trusted_view(ALLOWED).unwrap();

    // Keep an earlier frame in flight on a separate stream until after convergence.
    let (mut old_writer, mut delayed) = duplex(4096);
    timeout(DEADLINE, room.send_updates(ALLOWED, None, &mut old_writer))
        .await
        .expect("earlier frame did not fit the delayed stream")
        .unwrap();
    drop(old_writer);

    room.disconnect(old).unwrap();
    assert_eq!(
        room.submit(ALLOWED, old, 3, Intent::SetReady(false), now),
        Err(RoomError::Membership)
    );
    let resumed = room.admit(1, scoped, ALLOWED, now).unwrap();
    assert_eq!(room.disconnect(old), Err(RoomError::Membership));
    assert_eq!(
        room.submit(ALLOWED, old, 3, Intent::CancelOwnRequest, now),
        Err(RoomError::Membership)
    );
    assert_eq!(
        room.submit(ALLOWED, resumed, 1, Intent::CancelOwnRequest, now),
        Err(RoomError::Invalid)
    );
    assert_eq!(
        room.submit(ALLOWED, resumed, 1, Intent::Chat("out of scope".into()), now),
        Err(RoomError::Permission)
    );
    room.submit(ALLOWED, resumed, 1, Intent::SetReady(false), now)
        .unwrap();
    room.submit(ALLOWED, resumed, 2, Intent::RequestControl, now)
        .unwrap();
    room.submit(ALLOWED, resumed, 3, Intent::CancelOwnRequest, now)
        .unwrap();
    assert_eq!(
        room.submit(ALLOWED, resumed, 2, Intent::RequestControl, now),
        Err(RoomError::Replay)
    );

    assert_eq!(replica.trusted_view(ALLOWED).unwrap(), before);
    assert!(
        exchange(&room, Some(&checkpoint), &mut replica)
            .await
            .unwrap()
    );
    let after = replica.trusted_view(ALLOWED).unwrap();
    assert_ne!(after, before);
    let LoroValue::Map(view) = &after else {
        panic!("room view must be a map");
    };
    let Some(LoroValue::Map(presence)) = view.get("presence") else {
        panic!("room view must contain presence");
    };
    assert_eq!(presence.len(), 2);
    assert_eq!(presence.get("1"), Some(&LoroValue::Bool(false)));
    assert_eq!(presence.get("2"), Some(&LoroValue::Bool(true)));
    let Some(LoroValue::List(queue)) = view.get("control_requests") else {
        panic!("room view must contain the control queue");
    };
    assert_eq!(&queue[..], &[LoroValue::I64(2)]);
    assert!(!view.contains_key("chat"));

    assert!(
        timeout(DEADLINE, replica.receive_updates(ALLOWED, &mut delayed))
            .await
            .unwrap()
            .unwrap()
    );
    assert_eq!(replica.trusted_view(ALLOWED).unwrap(), after);
}
