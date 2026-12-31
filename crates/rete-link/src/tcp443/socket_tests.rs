use super::*;
use std::time::Duration;

struct Flag(AtomicBool);
impl std::task::Wake for Flag {
    fn wake(self: Arc<Self>) {
        self.0.store(true, Ordering::Release);
    }
    fn wake_by_ref(self: &Arc<Self>) {
        self.0.store(true, Ordering::Release);
    }
}

fn addr(port: u16) -> SocketAddr {
    SocketAddr::from(([192, 0, 2, 1], port))
}

fn transmit(dest: SocketAddr, bytes: &[u8]) -> Transmit<'_> {
    Transmit {
        destination: dest,
        ecn: None,
        contents: bytes,
        segment_size: None,
        src_ip: None,
    }
}

#[tokio::test]
async fn registers_unique_peers_and_reports_local_addr() {
    let local: SocketAddr = "127.0.0.1:3443".parse().unwrap();
    let (socket, hub) = pair(local);
    assert_eq!(socket.local_addr().unwrap(), local);
    assert!(hub.register(addr(5000)).is_some());
    assert!(hub.register(addr(5000)).is_none());
    hub.remove(addr(5000));
    assert!(hub.register(addr(5000)).is_some());
}

#[tokio::test]
async fn try_send_targets_only_a_registered_peer_and_drops_when_full() {
    let (socket, hub) = pair(addr(443));
    let peer = addr(5000);
    let mut rx = hub.register(peer).unwrap();
    assert_eq!(socket.max_transmit_segments(), 1);
    assert_eq!(socket.max_receive_segments(), 1);
    assert!(!socket.may_fragment());

    // Unregistered destinations are ignored, not sent over UDP.
    assert!(socket.try_send(&transmit(addr(5001), b"xyz")).is_ok());
    assert!(rx.try_recv().is_err());

    assert!(socket.try_send(&transmit(peer, b"abc")).is_ok());
    assert_eq!(rx.try_recv().unwrap(), b"abc");

    assert!(socket.try_send(&transmit(peer, b"")).is_err());
    assert!(socket.try_send(&transmit(peer, &[0u8; 1501])).is_err());
    let bytes = [0u8; 100];
    let mut fragmented = transmit(peer, &bytes);
    fragmented.segment_size = Some(50);
    assert!(socket.try_send(&fragmented).is_err());

    for i in 0..PEER_QUEUE + 10 {
        let packet = [i as u8; 8];
        assert!(socket.try_send(&transmit(peer, &packet)).is_ok());
    }
    for i in 0..PEER_QUEUE {
        assert_eq!(rx.try_recv().unwrap(), vec![i as u8; 8]);
    }
    assert!(rx.try_recv().is_err());
}

#[tokio::test]
async fn receive_delivers_registered_peers_to_poll_recv() {
    let (socket, hub) = pair(addr(443));
    let peer = addr(6000);
    let _rx = hub.register(peer).unwrap();
    let flag = Arc::new(Flag(AtomicBool::new(false)));
    let waker = Waker::from(flag.clone());
    let mut cx = Context::from_waker(&waker);
    let mut storage = [0u8; 16];
    let mut bufs = [IoSliceMut::new(&mut storage)];
    let mut meta = [RecvMeta::default()];

    assert!(matches!(
        socket.poll_recv(&mut cx, &mut bufs, &mut meta),
        Poll::Pending
    ));
    assert!(!flag.0.load(Ordering::Acquire));

    assert!(!hub.receive(addr(6001), vec![1, 2]).await);
    assert!(!hub.receive(peer, vec![]).await);
    assert!(!hub.receive(peer, vec![0; 1501]).await);
    assert!(hub.receive(peer, b"hello".to_vec()).await);
    assert!(flag.0.load(Ordering::Acquire));

    let Poll::Ready(Ok(1)) = socket.poll_recv(&mut cx, &mut bufs, &mut meta) else {
        panic!("expected one datagram");
    };
    assert_eq!(&storage[..5], b"hello");
    assert_eq!(meta[0].addr, peer);
    assert_eq!((meta[0].len, meta[0].stride), (5, 5));

    hub.remove(peer);
    assert!(!hub.receive(peer, b"late".to_vec()).await);
}

#[tokio::test]
async fn fail_wakes_poll_recv_and_fails_the_endpoint() {
    let (socket, hub) = pair(addr(443));
    let peer = addr(7000);
    let _rx = hub.register(peer).unwrap();
    let flag = Arc::new(Flag(AtomicBool::new(false)));
    let waker = Waker::from(flag.clone());
    let mut cx = Context::from_waker(&waker);
    let mut storage = [0u8; 16];
    let mut bufs = [IoSliceMut::new(&mut storage)];
    let mut meta = [RecvMeta::default()];

    assert!(matches!(
        socket.poll_recv(&mut cx, &mut bufs, &mut meta),
        Poll::Pending
    ));
    hub.fail();
    assert!(flag.0.load(Ordering::Acquire));
    let Poll::Ready(Err(error)) = socket.poll_recv(&mut cx, &mut bufs, &mut meta) else {
        panic!("expected endpoint failure");
    };
    assert_eq!(error.kind(), io::ErrorKind::ConnectionAborted);
    assert!(!hub.receive(peer, b"after".to_vec()).await);
    assert!(hub.register(addr(7001)).is_none());
}

#[tokio::test]
async fn fail_unblocks_a_receive_waiting_on_the_bounded_queue() {
    let (socket, hub) = pair(addr(443));
    let peer = addr(8000);
    let _rx = hub.register(peer).unwrap();
    for _ in 0..INCOMING_QUEUE {
        assert!(hub.receive(peer, vec![1]).await);
    }
    let waiting = tokio::spawn({
        let hub = hub.clone();
        async move { hub.receive(peer, vec![2]).await }
    });
    tokio::task::yield_now().await;
    tokio::task::yield_now().await;
    assert!(!waiting.is_finished());
    hub.fail();
    assert!(!waiting.await.unwrap());
    drop(socket);
}

#[tokio::test]
async fn closed_resolves_only_after_the_socket_is_dropped() {
    let (socket, hub) = pair(addr(443));
    let before = tokio::time::timeout(Duration::from_millis(10), hub.closed()).await;
    assert!(before.is_err());
    let waiting = tokio::spawn({
        let hub = hub.clone();
        async move { hub.closed().await }
    });
    drop(socket);
    tokio::time::timeout(Duration::from_secs(1), waiting)
        .await
        .unwrap()
        .unwrap();
    assert!(hub.register(addr(9000)).is_none());
    let peer = addr(9001);
    assert!(!hub.receive(peer, vec![1]).await);
}
