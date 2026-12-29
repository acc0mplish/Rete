use std::time::{Duration, Instant};

use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::UnixStream,
    time::timeout,
};

use super::{
    organization::{OrganizationAuthority, Tab},
    session_grants::Grant,
};

pub(super) const DEADLINE: Duration = Duration::from_secs(3);
pub(super) const TARGET: &str = "synthetic-view";

pub(super) struct View {
    pub(super) tab: Tab,
    pub(super) pending: Grant,
    pub(super) live: Grant,
    pub(super) peer: UnixStream,
}

impl View {
    pub(super) fn open(authority: &mut OrganizationAuthority, tab: Tab, now: Instant) -> Self {
        let pending = authority.issue(&tab, TARGET, now).unwrap();
        let live = authority.issue(&tab, TARGET, now).unwrap();
        let (stream, peer) = UnixStream::pair().unwrap();
        authority
            .redeem_socket(&live, &tab, TARGET, now, stream)
            .unwrap();
        Self {
            tab,
            pending,
            live,
            peer,
        }
    }

    pub(super) async fn assert_open(&mut self, authority: &OrganizationAuthority) {
        authority.queue_socket_data(&self.live, b"view").unwrap();
        assert_frame(&mut self.peer, b"view").await;
    }

    pub(super) fn queue_pending(&self, authority: &OrganizationAuthority) {
        authority.queue_socket_data(&self.live, b"discard").unwrap();
        assert!(authority.queue_socket_data(&self.live, b"full").is_none());
    }

    pub(super) async fn assert_revoked(
        &mut self,
        authority: &mut OrganizationAuthority,
        now: Instant,
    ) {
        assert_eof(&mut self.peer).await;
        assert!(
            timeout(DEADLINE, self.peer.write_all(b"closed"))
                .await
                .expect("write to closed connection stalled")
                .is_err()
        );
        assert!(authority.queue_socket_data(&self.live, b"stale").is_none());
        for grant in [&self.pending, &self.live] {
            assert_rejected(authority, grant, &self.tab, TARGET, now).await;
        }
    }
}

pub(crate) async fn assert_frame<const N: usize>(peer: &mut UnixStream, expected: &[u8; N]) {
    let mut frame = [0; N];
    timeout(DEADLINE, peer.read_exact(&mut frame))
        .await
        .expect("live view stalled")
        .expect("live view closed");
    assert_eq!(&frame, expected);
}

pub(crate) async fn assert_eof(peer: &mut UnixStream) {
    let mut byte = [0];
    assert_eq!(
        timeout(DEADLINE, peer.read(&mut byte))
            .await
            .expect("connection stayed open")
            .expect("connection read failed"),
        0,
        "unexpected bytes before EOF: {byte:?}"
    );
}

pub(super) async fn assert_rejected(
    authority: &mut OrganizationAuthority,
    grant: &Grant,
    tab: &Tab,
    target: &str,
    now: Instant,
) {
    let (stream, mut peer) = UnixStream::pair().unwrap();
    assert!(
        authority
            .redeem_socket(grant, tab, target, now, stream)
            .is_none()
    );
    assert_eof(&mut peer).await;
}
