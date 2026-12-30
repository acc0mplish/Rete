#![cfg(all(target_os = "linux", feature = "client"))]

#[path = "tls/admission.rs"]
mod admission;
#[path = "tls/deadline.rs"]
mod deadline;
#[path = "tls/fixture.rs"]
mod fixture;
#[path = "tls/negotiation.rs"]
mod negotiation;
#[path = "tls/records.rs"]
mod records;

#[cfg(test)]
#[path = "tls/admission_tests.rs"]
mod admission_tests;
#[cfg(test)]
#[path = "tls/negotiation_tests.rs"]
mod negotiation_tests;
#[cfg(test)]
#[path = "tls/records_tests.rs"]
mod records_tests;

use std::io::{Read, Write};
use std::net::{Ipv4Addr, SocketAddr, TcpListener};
use std::sync::mpsc::{self, SyncSender};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use socket2::{Domain, Protocol, Socket, Type};

use crate::{PartialFrame, partial_prefix};
use self::fixture::{Client, Fixture, accept};

const ADDRESS: SocketAddr = SocketAddr::new(std::net::IpAddr::V4(Ipv4Addr::LOCALHOST), 443);
const DEADLINE: Duration = Duration::from_secs(15);
const MAX_PACKET: usize = 32 * 1024;
const HOST: u8 = 1;
const CONTROLLER: u8 = 2;

pub(crate) struct Tls {
    host: Client,
    controller: Client,
    generation: u8,
    step: u8,
    relay: Option<JoinHandle<()>>,
    handshake_start: SyncSender<Instant>,
    lossy: bool,
    cut: Option<SyncSender<()>>,
}

impl Tls {
    pub(crate) async fn connect(generation: u8) -> Self {
        Self::connect_with(generation, false).await
    }

    pub(crate) async fn connect_lossy(generation: u8) -> Self {
        Self::connect_with(generation, true).await
    }

    async fn connect_with(generation: u8, lossy: bool) -> Self {
        assert!(matches!(std::env::var("RETE_SESSION_LAB").as_deref(), Ok("tls443")));
        assert!((1..=4).contains(&generation));
        // The restricted test entry point owns the namespace and UDP isolation checks.
        let fixture = Fixture::new();
        let listener = listen();
        let deadline = Instant::now() + DEADLINE;
        let relay_config = fixture.clone();
        let (handshake_start, start) = mpsc::sync_channel(1);
        let (cut, cut_signal) = mpsc::sync_channel(1);
        let relay = thread::spawn(move || {
            let mut host = relay_config.admit(accept(&listener, deadline), HOST);
            let mut controller =
                relay_config.admit(accept(&listener, deadline), CONTROLLER);
            drop(listener);
            negotiation::admit(&mut host, &mut controller, generation)
                .expect("admit fixture TLS pair");
            let limit = start.recv_timeout(deadline::remaining(deadline).expect("relay deadline"))
                .expect("missing Known handshake start");
            host.sock.begin_handshake(limit);
            controller.sock.begin_handshake(limit);

            // Only the outer test envelope is interpreted. Rete ciphertext is opaque.
            forward(&mut controller, &mut host, generation, 0);
            forward(&mut host, &mut controller, generation, 1);
            forward(&mut controller, &mut host, generation, 2);
            host.sock.end_handshake();
            controller.sock.end_handshake();
            if lossy {
                let partial = records::read_partial(&mut host, generation, 3)
                    .expect("read partial relay TLS record");
                records::write_partial_raw(
                    &mut controller,
                    generation,
                    3,
                    partial.declared,
                    &partial.bytes,
                )
                .expect("forward partial relay TLS record");
                cut_signal
                    .recv_timeout(deadline::remaining(deadline).expect("relay deadline"))
                    .expect("missing TLS loss signal");
                host.sock.abort();
                controller.sock.abort();
                return;
            }
            forward(&mut host, &mut controller, generation, 3);
            forward(&mut controller, &mut host, generation, 4);
            forward(&mut host, &mut controller, generation, 5);
            forward(&mut controller, &mut host, generation, 6);

            expect_end(&mut host);
            expect_end(&mut controller);
            host.conn.send_close_notify();
            controller.conn.send_close_notify();
            host.flush().expect("close relay host TLS");
            controller.flush().expect("close relay controller TLS");
        });

        let mut host = fixture.connect(HOST, deadline);
        negotiation::offer(&mut host, generation, HOST).expect("offer fixture host TLS");
        let mut controller = fixture.connect(CONTROLLER, deadline);
        negotiation::offer(&mut controller, generation, CONTROLLER)
            .expect("offer fixture controller TLS");
        negotiation::confirm(&mut host, generation, HOST).expect("confirm fixture host TLS");
        negotiation::confirm(&mut controller, generation, CONTROLLER)
            .expect("confirm fixture controller TLS");
        Self {
            host,
            controller,
            generation,
            step: 0,
            relay: Some(relay),
            handshake_start,
            lossy,
            cut: lossy.then_some(cut),
        }
    }

    pub(crate) fn break_during_video(&mut self, packet: &[u8]) -> PartialFrame {
        assert!(self.lossy, "TLS connection is not lossy");
        assert!(self.step == 3, "unexpected TLS video sequence");
        assert!((1..=MAX_PACKET).contains(&packet.len()), "invalid TLS video packet size");
        let partial = partial_prefix(packet.len());
        records::write_partial(&mut self.host, self.generation, 3, packet, partial)
            .expect("write partial TLS packet");
        let received = records::read_partial(&mut self.controller, self.generation, 3)
            .expect("read partial TLS packet");
        assert!(received.declared == packet.len(), "partial TLS record length mismatch");
        assert!(received.bytes.as_slice() == &packet[..partial], "partial TLS bytes mismatch");
        self.cut
            .take()
            .expect("missing TLS loss signal")
            .send(())
            .expect("signal TLS loss");
        let mut remainder = vec![0u8; packet.len() - partial];
        assert!(
            self.controller.read_exact(&mut remainder).is_err(),
            "partial TLS frame completed after loss"
        );
        self.step = 4;
        PartialFrame {
            declared_bytes: received.declared,
            partial_bytes: received.bytes.len(),
        }
    }

    pub(crate) fn abort(mut self) {
        assert!(self.lossy, "abort requires a lossy TLS connection");
        let relay = self.relay.take().expect("missing TLS relay");
        self.host.sock.abort();
        self.controller.sock.abort();
        drop(self.host);
        drop(self.controller);
        assert!(relay.join().is_ok(), "TLS lossy relay failed");
    }

    pub(crate) fn begin_handshake(&mut self, deadline: Instant) {
        assert_eq!(self.step, 0);
        self.host.sock.begin_handshake(deadline);
        self.controller.sock.begin_handshake(deadline);
        self.handshake_start.try_send(deadline).expect("start relay handshake");
    }

    pub(crate) async fn handshake(&mut self, index: u8, packet: &[u8]) -> Vec<u8> {
        assert!(index == self.step, "unexpected TLS handshake sequence");
        self.host.sock.check_handshake();
        let delivered = match index {
            0 | 2 => exchange(&mut self.controller, &mut self.host, self.generation, index, packet),
            1 => exchange(&mut self.host, &mut self.controller, self.generation, index, packet),
            _ => panic!("unexpected TLS handshake sequence"),
        };
        self.host.sock.check_handshake();
        if index == 2 {
            self.host.sock.end_handshake();
            self.controller.sock.end_handshake();
        }
        self.step += 1;
        delivered
    }

    pub(crate) async fn video(&mut self, packet: &[u8]) -> Vec<u8> {
        assert!(matches!(self.step, 3 | 5), "unexpected TLS video sequence");
        let delivered = exchange(&mut self.host, &mut self.controller, self.generation, self.step, packet);
        self.step += 1;
        delivered
    }

    pub(crate) async fn input(&mut self, packet: &[u8]) -> Vec<u8> {
        assert!(matches!(self.step, 4 | 6), "unexpected TLS input sequence");
        let delivered = exchange(&mut self.controller, &mut self.host, self.generation, self.step, packet);
        self.step += 1;
        delivered
    }

    pub(crate) async fn close(mut self) {
        assert!(!self.lossy, "lossy TLS connection cannot close cleanly");
        assert!(self.step == 7, "incomplete TLS sequence");
        self.host.conn.send_close_notify();
        self.controller.conn.send_close_notify();
        self.host.flush().expect("close fixture host TLS");
        self.controller.flush().expect("close fixture controller TLS");
        expect_end(&mut self.host);
        expect_end(&mut self.controller);
        let relay = self.relay.take().expect("missing TLS relay");
        assert!(relay.join().is_ok(), "TLS fixture relay failed");
    }
}

fn listen() -> TcpListener {
    let socket = Socket::new(Domain::IPV4, Type::STREAM, Some(Protocol::TCP))
        .expect("create TLS fixture listener");
    // A previous generation may leave TCP connections in TIME_WAIT.
    socket.set_reuse_address(true).expect("allow TLS fixture port reuse");
    socket.bind(&ADDRESS.into()).expect("bind TLS fixture port 443");
    socket.listen(2).expect("listen on TLS fixture port 443");
    socket.set_nonblocking(true).expect("bound TLS fixture accept");
    socket.into()
}

fn exchange(
    source: &mut Client,
    destination: &mut Client,
    generation: u8,
    step: u8,
    packet: &[u8],
) -> Vec<u8> {
    records::write_packet(source, generation, step, packet).expect("write TLS packet");
    let delivered = records::read_packet(destination, generation, step).expect("read TLS packet");
    assert!(delivered == packet, "TLS fixture packet mismatch");
    delivered
}

fn forward(source: &mut impl Read, destination: &mut impl Write, generation: u8, step: u8) {
    let packet = records::read_packet(source, generation, step).expect("read relay TLS packet");
    records::write_packet(destination, generation, step, &packet).expect("write relay TLS packet");
}

fn expect_end(stream: &mut impl Read) {
    let mut byte = [0];
    assert!(stream.read(&mut byte).expect("read TLS close notification") == 0, "extra TLS data");
}
