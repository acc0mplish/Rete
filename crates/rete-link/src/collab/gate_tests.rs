use super::room_tests::ALLOWED;
use super::*;
use std::sync::Arc;

const DENIED: RoomGates = RoomGates {
    entitled: false,
    ..ALLOWED
};

#[tokio::test]
async fn room_denial_purges_frames_before_any_other_validation() {
    for entry in ["move", "remove", "submit", "sync"] {
        let mut room = Room::new([8; 16], ALLOWED).unwrap();
        let now = Instant::now();
        let first = room.admit_viewer(1, ALLOWED, now).unwrap();
        let second = room.admit_viewer(2, ALLOWED, now).unwrap();
        room.publish_synthetic_frame(ALLOWED, b"old").unwrap();
        let sample = room.poll_viewer_frame(ALLOWED, &first).unwrap().unwrap();
        assert_eq!(Arc::strong_count(&sample), 2);
        room.publish_synthetic_frame(ALLOWED, b"pending").unwrap();

        match entry {
            "move" => assert_eq!(room.move_request(DENIED, 0, 1), Err(RoomError::GateDenied)),
            "remove" => assert_eq!(room.remove_request(DENIED, 1), Err(RoomError::GateDenied)),
            "submit" => assert_eq!(
                room.submit(DENIED, first.membership, 1, Intent::RequestControl, now),
                Err(RoomError::GateDenied)
            ),
            "sync" => {
                let mut output = Vec::new();
                assert!(matches!(
                    room.send_updates(DENIED, None, &mut output).await,
                    Err(SyncError::Room(RoomError::GateDenied))
                ));
                assert!(output.is_empty());
            }
            _ => unreachable!(),
        }

        assert_eq!(Arc::strong_count(&sample), 1);
        for viewer in [&first, &second] {
            assert_eq!(viewer.closed(), Some(ViewerClosed::GateDenied));
            assert_eq!(
                room.poll_viewer_frame(ALLOWED, viewer),
                Err(RoomError::Membership)
            );
        }
        let fresh = room.admit_viewer(1, ALLOWED, now).unwrap();
        assert_eq!(room.poll_viewer_frame(ALLOWED, &fresh), Ok(None));
        room.publish_synthetic_frame(ALLOWED, b"new").unwrap();
        assert_eq!(
            room.poll_viewer_frame(ALLOWED, &first),
            Err(RoomError::Membership)
        );
        assert_eq!(
            &*room.poll_viewer_frame(ALLOWED, &fresh).unwrap().unwrap(),
            b"new"
        );
    }
}
