use super::*;

pub(super) const ALLOWED: RoomGates = RoomGates {
    enabled: true,
    organization_allows: true,
    entitled: true,
    peer_supported: true,
};

pub(super) const ALL_INTENTS: MemberPermissions = MemberPermissions {
    presence: true,
    request_control: true,
    proposal: true,
    annotation: true,
    chat: true,
};

#[test]
fn each_non_build_layer_denies_before_document_write() {
    let now = Instant::now();
    let mut room = Room::new([1; 16], ALLOWED).unwrap();
    let member = room.admit(1, ALL_INTENTS, ALLOWED, now).unwrap();
    for gates in [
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
        assert!(matches!(
            Room::new([1; 16], gates),
            Err(RoomError::GateDenied)
        ));
        assert_eq!(
            room.submit(gates, member, 1, Intent::SetReady(true), now),
            Err(RoomError::GateDenied)
        );
    }
    assert_eq!(room.writes, 0);
}

#[test]
fn own_requests_are_scoped_and_only_host_reorders() {
    let now = Instant::now();
    let mut room = Room::new([1; 16], ALLOWED).unwrap();
    let first = room.admit(1, ALL_INTENTS, ALLOWED, now).unwrap();
    let second = room.admit(2, ALL_INTENTS, ALLOWED, now).unwrap();
    let observer = room
        .admit(3, MemberPermissions::default(), ALLOWED, now)
        .unwrap();
    assert_eq!(
        room.submit(ALLOWED, observer, 1, Intent::RequestControl, now),
        Err(RoomError::Permission)
    );
    room.submit(ALLOWED, first, 1, Intent::RequestControl, now)
        .unwrap();
    room.submit(ALLOWED, second, 1, Intent::RequestControl, now)
        .unwrap();
    assert_eq!(room.request_index(1), Some(0));
    assert_eq!(room.request_index(2), Some(1));
    room.move_request(ALLOWED, 1, 0).unwrap();
    assert_eq!(room.request_index(2), Some(0));
    room.submit(ALLOWED, first, 2, Intent::CancelOwnRequest, now)
        .unwrap();
    assert_eq!(room.request_index(1), None);
    assert_eq!(room.request_index(2), Some(0));
    assert_eq!(
        room.submit(ALLOWED, first, 3, Intent::CancelOwnRequest, now),
        Err(RoomError::Invalid)
    );
}

#[test]
fn generation_replacement_rejects_stale_ingress_and_preserves_rate_window() {
    let now = Instant::now();
    let mut room = Room::new([1; 16], ALLOWED).unwrap();
    let first = room.admit(1, ALL_INTENTS, ALLOWED, now).unwrap();
    let second = room.admit(2, ALL_INTENTS, ALLOWED, now).unwrap();
    for sequence in 1..=u64::from(BURST) {
        room.submit(ALLOWED, first, sequence, Intent::SetReady(true), now)
            .unwrap();
    }
    room.disconnect(first).unwrap();
    let next = room.admit(1, ALL_INTENTS, ALLOWED, now).unwrap();
    assert_eq!(
        room.submit(ALLOWED, first, 9, Intent::SetReady(false), now),
        Err(RoomError::Membership)
    );
    assert_eq!(
        room.submit(ALLOWED, next, 1, Intent::SetReady(false), now),
        Err(RoomError::RateLimited)
    );
    room.submit(ALLOWED, second, 1, Intent::SetReady(true), now)
        .unwrap();
    let later = now + WINDOW;
    room.submit(ALLOWED, next, 1, Intent::SetReady(false), later)
        .unwrap();
    assert_eq!(
        room.submit(ALLOWED, next, 1, Intent::SetReady(true), later),
        Err(RoomError::Replay)
    );
    let mut other = Room::new([2; 16], ALLOWED).unwrap();
    other.admit(1, ALL_INTENTS, ALLOWED, now).unwrap();
    assert_eq!(
        other.submit(ALLOWED, first, 1, Intent::SetReady(true), now),
        Err(RoomError::WrongRoom)
    );
}

#[test]
fn invalid_payloads_do_not_write_or_advance_sequence() {
    let now = Instant::now();
    let mut room = Room::new([1; 16], ALLOWED).unwrap();
    let member = room.admit(1, ALL_INTENTS, ALLOWED, now).unwrap();
    for intent in [
        Intent::Chat("x".repeat(257)),
        Intent::Propose(" ".into()),
        Intent::Annotate {
            x: 10_001,
            y: 0,
            text: "note".into(),
        },
    ] {
        assert_eq!(
            room.submit(ALLOWED, member, 1, intent, now),
            Err(RoomError::Invalid)
        );
    }
    assert_eq!(room.writes, 0);
    room.submit(ALLOWED, member, 1, Intent::Chat("valid".into()), now)
        .unwrap();
}

pub(super) fn full_room(now: Instant) -> (Room, Membership, Membership) {
    let mut host = Room::new([8; 16], ALLOWED).unwrap();
    let first = host.admit(1, ALL_INTENTS, ALLOWED, now).unwrap();
    let other = host.admit(11, ALL_INTENTS, ALLOWED, now).unwrap();
    for actor in [first, other] {
        for (seq, intent) in [
            (1, Intent::SetReady(true)),
            (2, Intent::RequestControl),
            (3, Intent::Propose("one".into())),
            (4, Intent::Propose("two".into())),
        ] {
            host.submit(ALLOWED, actor, seq, intent, now).unwrap();
        }
    }
    for n in 1..=MAX_WRITES - 8 {
        host.submit(
            ALLOWED,
            other,
            u64::from(n) + 4,
            Intent::Chat("fill".into()),
            now + WINDOW * n,
        )
        .unwrap();
    }
    assert_eq!(host.writes, 512);
    (host, first, other)
}
