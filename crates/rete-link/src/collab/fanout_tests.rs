use super::room_tests::ALLOWED;
use super::*;

fn viewers(room: &mut Room) -> [ViewerFrames; 3] {
    let now = Instant::now();
    std::array::from_fn(|index| room.admit_viewer(index as MemberId, ALLOWED, now).unwrap())
}

#[test]
fn replacement_and_revocation_discard_pending_frames() {
    let mut room = Room::new([1; 16], ALLOWED).unwrap();
    let [first, second, third] = viewers(&mut room);
    room.publish_synthetic_frame(ALLOWED, &[0x11, 0x22])
        .unwrap();

    let replacement = room
        .admit_viewer(first.membership.member, ALLOWED, Instant::now())
        .unwrap();
    assert_eq!(first.closed(), Some(ViewerClosed::Replaced));
    assert_eq!(
        room.poll_viewer_frame(ALLOWED, &first),
        Err(RoomError::Membership)
    );
    assert_eq!(room.revoke_viewer(&first), Err(RoomError::Membership));
    assert_eq!(room.poll_viewer_frame(ALLOWED, &replacement), Ok(None));

    room.revoke_viewer(&second).unwrap();
    assert_eq!(second.closed(), Some(ViewerClosed::Revoked));
    assert_eq!(
        room.poll_viewer_frame(ALLOWED, &second),
        Err(RoomError::Membership)
    );
    assert_eq!(
        room.poll_viewer_frame(ALLOWED, &third).unwrap().as_deref(),
        Some(&[0x11, 0x22][..])
    );

    room.publish_synthetic_frame(ALLOWED, &[0x33, 0x44])
        .unwrap();
    assert_eq!(
        room.poll_viewer_frame(ALLOWED, &replacement)
            .unwrap()
            .as_deref(),
        Some(&[0x33, 0x44][..])
    );
    room.end();
    assert_eq!(third.closed(), Some(ViewerClosed::HostEnded));
    assert_eq!(replacement.closed(), Some(ViewerClosed::HostEnded));
    assert_eq!(second.closed(), Some(ViewerClosed::Revoked));
}

#[test]
fn each_runtime_gate_purges_every_viewer_before_the_next_poll() {
    for denied in [
        RoomGates {
            enabled: false,
            ..ALLOWED
        },
        RoomGates {
            organization_allows: false,
            ..ALLOWED
        },
        RoomGates {
            entitled: false,
            ..ALLOWED
        },
        RoomGates {
            peer_supported: false,
            ..ALLOWED
        },
    ] {
        let mut room = Room::new([2; 16], ALLOWED).unwrap();
        let viewers = viewers(&mut room);
        room.publish_synthetic_frame(ALLOWED, &[0x42]).unwrap();
        assert_eq!(room.update_viewer_gates(denied), Err(RoomError::GateDenied));
        for viewer in &viewers {
            assert_eq!(viewer.closed(), Some(ViewerClosed::GateDenied));
        }

        room.update_viewer_gates(ALLOWED).unwrap();
        for viewer in &viewers {
            assert_eq!(
                room.poll_viewer_frame(ALLOWED, viewer),
                Err(RoomError::Membership)
            );
        }
        let fresh = room.admit_viewer(0, ALLOWED, Instant::now()).unwrap();
        assert_eq!(room.poll_viewer_frame(ALLOWED, &fresh), Ok(None));
    }
}

#[test]
fn reused_room_id_does_not_grant_revocation_to_a_previous_mailbox() {
    let mut previous = Room::new([1; 16], ALLOWED).unwrap();
    let old = previous.admit_viewer(0, ALLOWED, Instant::now()).unwrap();
    previous.end();
    let mut room = Room::new([1; 16], ALLOWED).unwrap();
    let current = room.admit_viewer(0, ALLOWED, Instant::now()).unwrap();
    room.publish_synthetic_frame(ALLOWED, &[42]).unwrap();
    assert_eq!(room.revoke_viewer(&old), Err(RoomError::Membership));
    assert_eq!(current.closed(), None);
    assert_eq!(
        room.poll_viewer_frame(ALLOWED, &current)
            .unwrap()
            .as_deref(),
        Some(&[42][..])
    );
    room.revoke_viewer(&current).unwrap();
    assert_eq!(current.closed(), Some(ViewerClosed::Revoked));
}
