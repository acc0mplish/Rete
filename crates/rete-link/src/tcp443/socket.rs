//! Bounded in-process datagram socket bridging a Quinn endpoint to relay TCP streams.

use std::collections::HashMap;
use std::fmt;
use std::io::{self, IoSliceMut};
use std::net::SocketAddr;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll, Waker};

use quinn::udp::{RecvMeta, Transmit};
use quinn::{AsyncUdpSocket, UdpPoller};
use tokio::sync::{Notify, mpsc, watch};

/// One relay frame carries at most one datagram of at most 1500 bytes.
const MAX_PACKET: usize = 1500;
/// Low bounded queues: outbound packets wait per TCP peer, inbound packets share one queue.
const PEER_QUEUE: usize = 64;
const INCOMING_QUEUE: usize = 64;

struct Shared {
    local: SocketAddr,
    peers: Mutex<HashMap<SocketAddr, mpsc::Sender<Vec<u8>>>>,
    incoming_tx: mpsc::Sender<(SocketAddr, Vec<u8>)>,
    incoming: Mutex<mpsc::Receiver<(SocketAddr, Vec<u8>)>>,
    waker: Mutex<Option<Waker>>,
    failed: AtomicBool,
    failed_notify: Notify,
    closed: AtomicBool,
    closed_tx: watch::Sender<bool>,
}

impl Shared {
    fn is_failed(&self) -> bool {
        self.failed.load(Ordering::Acquire)
    }

    fn is_closed(&self) -> bool {
        self.closed.load(Ordering::Acquire)
    }

    fn unavailable(&self) -> bool {
        self.is_failed() || self.is_closed()
    }
}

/// Quinn socket whose datagrams travel over registered relay TCP peers instead of UDP.
pub struct RelaySocket {
    shared: Arc<Shared>,
}

impl fmt::Debug for RelaySocket {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("RelaySocket")
            .field("local", &self.shared.local)
            .field("peers", &self.shared.peers.lock().unwrap().len())
            .field("failed", &self.shared.is_failed())
            .finish()
    }
}

impl Drop for RelaySocket {
    fn drop(&mut self) {
        self.shared.closed.store(true, Ordering::Release);
        self.shared.closed_tx.send_replace(true);
    }
}

/// Lightweight handle shared with TCP readers/writers. It never keeps [`RelaySocket`] alive.
#[derive(Clone)]
pub(super) struct Hub {
    shared: Arc<Shared>,
    closed_rx: watch::Receiver<bool>,
}

impl Hub {
    /// Claim `peer` for one TCP carrier; duplicate registrations are rejected.
    pub(super) fn register(&self, peer: SocketAddr) -> Option<mpsc::Receiver<Vec<u8>>> {
        if self.shared.unavailable() {
            return None;
        }
        let mut peers = self.shared.peers.lock().unwrap();
        if peers.contains_key(&peer) {
            return None;
        }
        let (tx, rx) = mpsc::channel(PEER_QUEUE);
        peers.insert(peer, tx);
        Some(rx)
    }

    pub(super) fn remove(&self, peer: SocketAddr) {
        self.shared.peers.lock().unwrap().remove(&peer);
    }

    /// Deliver one datagram received from a registered TCP peer into Quinn's receive queue.
    pub(super) async fn receive(&self, peer: SocketAddr, data: Vec<u8>) -> bool {
        if !(1..=MAX_PACKET).contains(&data.len()) || self.shared.unavailable() {
            return false;
        }
        if !self.shared.peers.lock().unwrap().contains_key(&peer) {
            return false;
        }
        loop {
            let notified = self.shared.failed_notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if self.shared.unavailable() {
                return false;
            }
            let permit = tokio::select! {
                permit = self.shared.incoming_tx.reserve() => match permit {
                    Ok(permit) => permit,
                    Err(_) => return false,
                },
                _ = &mut notified => continue,
            };
            if self.shared.unavailable() {
                return false;
            }
            permit.send((peer, data));
            return true;
        }
    }

    /// Resolves once the associated [`RelaySocket`] has been dropped.
    pub(super) async fn closed(&self) {
        let mut rx = self.closed_rx.clone();
        if *rx.borrow_and_update() {
            return;
        }
        let _ = rx.wait_for(|closed| *closed).await;
    }

    /// Wake Quinn and make its endpoint fail because the carrier disconnected.
    pub(super) fn fail(&self) {
        self.shared.failed.store(true, Ordering::Release);
        self.shared.failed_notify.notify_waiters();
        if let Some(waker) = self.shared.waker.lock().unwrap().take() {
            waker.wake();
        }
    }
}

/// Create the Quinn socket and its handle; no OS socket is bound.
pub(super) fn pair(local: SocketAddr) -> (Arc<RelaySocket>, Hub) {
    let (incoming_tx, incoming) = mpsc::channel(INCOMING_QUEUE);
    let (closed_tx, closed_rx) = watch::channel(false);
    let shared = Arc::new(Shared {
        local,
        peers: Mutex::new(HashMap::new()),
        incoming_tx,
        incoming: Mutex::new(incoming),
        waker: Mutex::new(None),
        failed: AtomicBool::new(false),
        failed_notify: Notify::new(),
        closed: AtomicBool::new(false),
        closed_tx,
    });
    (
        Arc::new(RelaySocket {
            shared: shared.clone(),
        }),
        Hub { shared, closed_rx },
    )
}

fn failed_error() -> io::Error {
    io::Error::new(
        io::ErrorKind::ConnectionAborted,
        "relay TCP carrier disconnected",
    )
}

fn deliver(buf: &mut IoSliceMut<'_>, meta: &mut RecvMeta, addr: SocketAddr, data: &[u8]) {
    let len = data.len().min(buf.len());
    buf[..len].copy_from_slice(&data[..len]);
    *meta = RecvMeta {
        addr,
        len,
        stride: len,
        ..Default::default()
    };
}

#[derive(Debug)]
struct AlwaysWritable;

impl UdpPoller for AlwaysWritable {
    fn poll_writable(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Poll::Ready(Ok(()))
    }
}

impl AsyncUdpSocket for RelaySocket {
    fn create_io_poller(self: Arc<Self>) -> Pin<Box<dyn UdpPoller>> {
        Box::pin(AlwaysWritable)
    }

    fn try_send(&self, transmit: &Transmit) -> io::Result<()> {
        let len = transmit.contents.len();
        if !(1..=MAX_PACKET).contains(&len) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "relay datagram must be 1..=1500 bytes",
            ));
        }
        if transmit.segment_size.is_some_and(|size| size != len) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "relay socket carries one unfragmented segment",
            ));
        }
        let sender = self
            .shared
            .peers
            .lock()
            .unwrap()
            .get(&transmit.destination)
            .cloned();
        if let Some(sender) = sender {
            // A full peer queue drops like UDP; a slow peer never stalls the endpoint or other peers.
            let _ = sender.try_send(transmit.contents.to_vec());
        }
        Ok(())
    }

    fn poll_recv(
        &self,
        cx: &mut Context<'_>,
        bufs: &mut [IoSliceMut<'_>],
        meta: &mut [RecvMeta],
    ) -> Poll<io::Result<usize>> {
        if self.shared.is_failed() {
            return Poll::Ready(Err(failed_error()));
        }
        let limit = bufs.len().min(meta.len());
        let mut n = 0;
        {
            let mut incoming = self.shared.incoming.lock().unwrap();
            while n < limit {
                match incoming.poll_recv(cx) {
                    Poll::Ready(Some((addr, data))) => {
                        deliver(&mut bufs[n], &mut meta[n], addr, &data);
                        n += 1;
                    }
                    _ => break,
                }
            }
        }
        if n > 0 {
            return Poll::Ready(Ok(n));
        }
        *self.shared.waker.lock().unwrap() = Some(cx.waker().clone());
        if self.shared.is_failed() {
            return Poll::Ready(Err(failed_error()));
        }
        // Re-check after registering the failure waker so a concurrent enqueue cannot be lost.
        if limit > 0 {
            let mut incoming = self.shared.incoming.lock().unwrap();
            if let Poll::Ready(Some((addr, data))) = incoming.poll_recv(cx) {
                drop(incoming);
                deliver(&mut bufs[0], &mut meta[0], addr, &data);
                return Poll::Ready(Ok(1));
            }
        }
        if self.shared.is_failed() {
            return Poll::Ready(Err(failed_error()));
        }
        Poll::Pending
    }

    fn local_addr(&self) -> io::Result<SocketAddr> {
        Ok(self.shared.local)
    }

    fn max_transmit_segments(&self) -> usize {
        1
    }

    fn max_receive_segments(&self) -> usize {
        1
    }

    fn may_fragment(&self) -> bool {
        false
    }
}

#[cfg(test)]
#[path = "socket_tests.rs"]
mod tests;
