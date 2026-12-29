use super::room_tests::{ALL_INTENTS, ALLOWED};
use super::*;

#[tokio::test]
async fn three_viewers_receive_bytes_while_slow_reader_leaves_coordination_responsive() {
    let now = Instant::now();
    let id = [3; 16];
    let mut room = Room::new(id, ALLOWED).unwrap();
    let fast = room.admit_viewer(1, ALLOWED, now).unwrap();
    let slow = room.admit_viewer(2, ALLOWED, now).unwrap();
    let other = room.admit_viewer(3, ALLOWED, now).unwrap();
    let coordinator = room.admit(4, ALL_INTENTS, ALLOWED, now).unwrap();

    for value in 0..8u8 {
        let pixels = [value, 0x40, 0x80, 0xff];
        room.publish_synthetic_frame(ALLOWED, &pixels).unwrap();
        for viewer in [&fast, &other] {
            assert_eq!(
                room.poll_viewer_frame(ALLOWED, viewer).unwrap().as_deref(),
                Some(pixels.as_slice())
            );
        }
    }

    assert_eq!(
        room.submit(ALLOWED, slow.membership, 1, Intent::RequestControl, now),
        Err(RoomError::Permission)
    );
    room.submit(ALLOWED, coordinator, 1, Intent::RequestControl, now)
        .unwrap();
    assert_eq!(room.request_index(4), Some(0));

    let mut response = Vec::new();
    room.send_updates(ALLOWED, None, &mut response)
        .await
        .unwrap();
    let mut replica = Replica::new(id, ALLOWED).unwrap();
    assert!(
        replica
            .receive_updates(ALLOWED, &mut response.as_slice())
            .await
            .unwrap()
    );
    assert_eq!(
        replica.trusted_view(ALLOWED).unwrap(),
        room.doc.get_deep_value()
    );

    for value in [6, 7] {
        assert_eq!(
            room.poll_viewer_frame(ALLOWED, &slow).unwrap().as_deref(),
            Some(&[value, 0x40, 0x80, 0xff][..])
        );
    }
    assert_eq!(room.poll_viewer_frame(ALLOWED, &slow), Ok(None));
}
