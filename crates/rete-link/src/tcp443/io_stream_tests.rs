use std::future::poll_fn;
use std::io::IoSliceMut;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use quinn::AsyncUdpSocket;
use quinn::udp::{RecvMeta, Transmit};
use tokio::net::TcpListener;

use super::super::pair;
use super::*;

const TEST_TIMEOUT: Duration = Duration::from_secs(5);

fn transmit(contents: &[u8], to: SocketAddr) -> Transmit<'_> {
    Transmit {
        destination: to,
        ecn: None,
        contents,
        segment_size: None,
        src_ip: None,
    }
}

async fn recv_one<A: AsyncUdpSocket + ?Sized>(sock: &Arc<A>) -> io::Result<(Vec<u8>, SocketAddr)> {
    let mut buf = [0u8; 2048];
    let mut meta = [RecvMeta::default()];
    let n = {
        let mut bufs = [IoSliceMut::new(&mut buf)];
        poll_fn(|cx| sock.poll_recv(cx, &mut bufs, &mut meta)).await?
    };
    assert_eq!(n, 1);
    Ok((buf[..meta[0].len].to_vec(), meta[0].addr))
}

#[tokio::test]
async fn read_frame_rejects_invalid_lengths_and_truncation() {
    for bytes in [&[0u8, 0][..], &[0x05u8, 0xDD][..]] {
        let mut input = bytes;
        let err = read_frame(&mut input).await.unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::InvalidData);
    }

    let mut input = &[0u8][..];
    assert_eq!(
        read_frame(&mut input).await.unwrap_err().kind(),
        io::ErrorKind::UnexpectedEof
    );

    let mut input = &[0u8, 5, 1, 2, 3][..];
    assert_eq!(
        read_frame(&mut input).await.unwrap_err().kind(),
        io::ErrorKind::UnexpectedEof
    );
}

#[tokio::test]
async fn write_frame_validates_length_and_round_trips() {
    let mut empty = Vec::new();
    assert_eq!(
        write_frame(&mut empty, &[]).await.unwrap_err().kind(),
        io::ErrorKind::InvalidData
    );
    let oversized = vec![7u8; MAX_PACKET + 1];
    assert_eq!(
        write_frame(&mut empty, &oversized)
            .await
            .unwrap_err()
            .kind(),
        io::ErrorKind::InvalidData
    );

    let mut out = Vec::new();
    write_frame(&mut out, b"abc").await.unwrap();
    assert_eq!(out, [0, 3, b'a', b'b', b'c']);
    let mut input = out.as_slice();
    assert_eq!(read_frame(&mut input).await.unwrap(), b"abc");

    let max = vec![9u8; MAX_PACKET];
    let mut wire = Vec::new();
    write_frame(&mut wire, &max).await.unwrap();
    assert_eq!(wire.len(), 2 + MAX_PACKET);
    let mut input = wire.as_slice();
    assert_eq!(read_frame(&mut input).await.unwrap(), max);
}

#[tokio::test]
async fn connect_rejects_wrong_preface_echo() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        let (mut stream, _) = listener.accept().await.unwrap();
        let mut preface = [0u8; 8];
        stream.read_exact(&mut preface).await.unwrap();
        assert_eq!(&preface, PREFACE);
        stream.write_all(b"RETE444\x01").await.unwrap();
    });

    let err = match connect(addr).await {
        Ok(_) => panic!("wrong preface echo was accepted"),
        Err(err) => err,
    };
    assert_eq!(err.kind(), io::ErrorKind::InvalidData);
    server.await.unwrap();
}

#[tokio::test]
async fn serve_rejects_wrong_preface() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let (_socket, hub) = pair(addr);
    let server = tokio::spawn(async move {
        let (stream, peer) = listener.accept().await.unwrap();
        serve(stream, peer, hub).await
    });

    let mut client = TcpStream::connect(addr).await.unwrap();
    client.write_all(b"BADPREF!").await.unwrap();
    let err = tokio::time::timeout(TEST_TIMEOUT, server)
        .await
        .unwrap()
        .unwrap()
        .unwrap_err();
    assert_eq!(err.kind(), io::ErrorKind::InvalidData);
}

#[tokio::test]
async fn second_client_works_after_first_drops() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let (server_socket, hub) = pair(addr);
    let (peer_tx, mut peer_rx) = tokio::sync::mpsc::unbounded_channel();
    let accepted = Arc::new(AtomicUsize::new(0));
    let accept_task = {
        let hub = hub.clone();
        let accepted = accepted.clone();
        tokio::spawn(async move {
            while let Ok((stream, peer)) = listener.accept().await {
                accepted.fetch_add(1, Ordering::SeqCst);
                let _ = peer_tx.send(peer);
                let hub = hub.clone();
                tokio::spawn(async move {
                    let _ = serve(stream, peer, hub).await;
                });
            }
        })
    };

    let first = connect(addr).await.unwrap();
    let first_local = first.local_addr().unwrap();
    let accepted_first = tokio::time::timeout(TEST_TIMEOUT, peer_rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(accepted_first, first_local);
    first.try_send(&transmit(b"first", addr)).unwrap();
    let (data, from) = tokio::time::timeout(TEST_TIMEOUT, recv_one(&server_socket))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(data, b"first");
    assert_eq!(from, first_local);

    drop(first);
    let mut released = false;
    for _ in 0..200 {
        if let Some(rx) = hub.register(first_local) {
            drop(rx);
            hub.remove(first_local);
            released = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    assert!(
        released,
        "shared hub was not reusable after first client dropped"
    );

    let second = connect(addr).await.unwrap();
    let second_local = second.local_addr().unwrap();
    let _ = tokio::time::timeout(TEST_TIMEOUT, peer_rx.recv())
        .await
        .unwrap()
        .unwrap();
    second.try_send(&transmit(b"second", addr)).unwrap();
    let (data, from) = tokio::time::timeout(TEST_TIMEOUT, recv_one(&server_socket))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(data, b"second");
    assert_eq!(from, second_local);
    assert!(accepted.load(Ordering::SeqCst) >= 2);

    drop(second);
    accept_task.abort();
    drop(server_socket);
}
