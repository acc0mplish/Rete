use super::*;
use rete_link::collab::{
    Intent, MemberPermissions, Replica, ReplicaCursor, Room, RoomError, RoomGates, SyncError,
};
use rete_proto::envelope::EnvelopeHeader;

#[path = "room_replication_peer.rs"]
mod peer;

const ALLOWED: RoomGates = RoomGates {
    enabled: true,
    organization_allows: true,
    entitled: true,
    peer_supported: true,
};
const DENIED: RoomGates = RoomGates {
    entitled: false,
    ..ALLOWED
};
const ROOM: [u8; 16] = [1; 16];
const OTHER_ROOM: [u8; 16] = [2; 16];

#[derive(Debug)]
enum ReceiveError {
    Scope,
    Replay,
    Sync(SyncError),
}

struct RoomReceiver {
    scope: EnvelopeHeader,
    applied: bool,
}

impl RoomReceiver {
    fn new(scope: EnvelopeHeader) -> Self {
        Self {
            scope,
            applied: false,
        }
    }

    async fn receive(
        &mut self,
        mut data: EnvelopeHeader,
        replica: &mut Replica,
        gates: RoomGates,
    ) -> Result<(), ReceiveError> {
        let payload = data.payload.take().ok_or(ReceiveError::Scope)?;
        if data != self.scope {
            return Err(ReceiveError::Scope);
        }
        if self.applied {
            return Err(ReceiveError::Replay);
        }
        let mut reader = payload.as_slice();
        let applied = replica
            .receive_updates(gates, &mut reader)
            .await
            .map_err(ReceiveError::Sync)?;
        assert!(applied && reader.is_empty(), "expected one complete room frame");
        self.applied = true;
        Ok(())
    }
}

async fn framed(room: &Room, cursor: Option<&ReplicaCursor>) -> Vec<u8> {
    let mut bytes = Vec::new();
    room.send_updates(ALLOWED, cursor, &mut bytes).await.unwrap();
    bytes
}

#[tokio::test]
async fn room_replication_reconnect_with_authenticated_relay() {
    timeout(Duration::from_secs(20), async {
        let (broker, cfg) = start().await;
        let (mut host, id) = register(&cfg, None).await;
        let (router, _routing) = Router::start(&host.conn);
        let trusted = peer::TrustedPeer::new();
        let mut first = peer::Connection::open(&cfg, &mut host, &router, id.code, &trusted, None)
            .await;
        let mut first_receiver = RoomReceiver::new(first.negotiate_room(1).await);

        let now = Instant::now();
        let scope = MemberPermissions {
            presence: true,
            ..MemberPermissions::default()
        };
        let mut room = Room::new(ROOM, ALLOWED).unwrap();
        let mut replica = Replica::new(ROOM, ALLOWED).unwrap();
        let member = room.admit(1, scope, ALLOWED, now).unwrap();
        room.submit(ALLOWED, member, 1, Intent::SetReady(true), now).unwrap();
        let mut initial = first_receiver.scope.clone();
        initial.payload = Some(framed(&room, None).await);
        let received = first.relay_room(initial.clone()).await;
        assert_eq!(received, initial);
        first_receiver.receive(received, &mut replica, ALLOWED).await.unwrap();
        let before = replica.trusted_view(ALLOWED).unwrap();
        let checkpoint = replica.checkpoint();

        let old_id = first.session_id();
        let resume = first.resume;
        let stale = first.close();
        room.disconnect(member).unwrap();
        wait_until("old room fixture session is removed", || {
            !broker.sessions.lock().contains_key(&old_id)
        })
        .await;
        let mut second =
            peer::Connection::open(&cfg, &mut host, &router, id.code, &trusted, Some(resume)).await;
        assert_ne!(second.session_id(), old_id);
        second.reject_old_session(old_id, &stale).await;
        let mut receiver = RoomReceiver::new(second.negotiate_room(2).await);

        let current_member = room.admit(1, scope, ALLOWED, now).unwrap();
        assert_eq!(
            room.submit(ALLOWED, member, 2, Intent::SetReady(true), now),
            Err(RoomError::Membership)
        );
        assert_eq!(
            room.submit(ALLOWED, current_member, 1, Intent::RequestControl, now),
            Err(RoomError::Permission)
        );
        room.submit(ALLOWED, current_member, 2, Intent::SetReady(false), now).unwrap();
        assert_eq!(
            room.submit(ALLOWED, current_member, 2, Intent::SetReady(true), now),
            Err(RoomError::Replay)
        );

        let mut current = receiver.scope.clone();
        current.payload = Some(framed(&room, Some(&checkpoint)).await);
        assert!(matches!(
            receiver.receive(second.relay_room(initial).await, &mut replica, ALLOWED).await,
            Err(ReceiveError::Scope)
        ));
        let mut wrong_scope = current.clone();
        wrong_scope.subsession_id += 2;
        assert!(matches!(
            receiver.receive(second.relay_room(wrong_scope).await, &mut replica, ALLOWED).await,
            Err(ReceiveError::Scope)
        ));
        let mut wrong_room = receiver.scope.clone();
        let mut foreign = Room::new(OTHER_ROOM, ALLOWED).unwrap();
        foreign.admit(1, scope, ALLOWED, now).unwrap();
        wrong_room.payload = Some(framed(&foreign, None).await);
        assert!(matches!(
            receiver.receive(second.relay_room(wrong_room).await, &mut replica, ALLOWED).await,
            Err(ReceiveError::Sync(SyncError::Room(RoomError::WrongRoom)))
        ));
        assert!(matches!(
            receiver.receive(second.relay_room(current.clone()).await, &mut replica, DENIED).await,
            Err(ReceiveError::Sync(SyncError::Room(RoomError::GateDenied)))
        ));
        assert_eq!(replica.trusted_view(ALLOWED).unwrap(), before);

        let received = second.relay_room(current.clone()).await;
        assert_eq!(received, current);
        receiver.receive(received, &mut replica, ALLOWED).await.unwrap();
        let after = replica.trusted_view(ALLOWED).unwrap();
        assert_ne!(after, before);
        let mut fresh = Replica::new(ROOM, ALLOWED).unwrap();
        let full = framed(&room, None).await;
        assert!(fresh.receive_updates(ALLOWED, &mut full.as_slice()).await.unwrap());
        assert_eq!(fresh.trusted_view(ALLOWED).unwrap(), after);

        assert!(matches!(
            receiver.receive(second.relay_room(current).await, &mut replica, ALLOWED).await,
            Err(ReceiveError::Replay)
        ));
        assert_eq!(replica.trusted_view(ALLOWED).unwrap(), after);
    })
    .await
    .expect("room replication and relay reconnect timed out");
}
