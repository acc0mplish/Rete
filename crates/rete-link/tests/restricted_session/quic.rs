use std::net::Ipv4Addr;
use std::time::Duration;

use quinn::{Connection, Endpoint, RecvStream, SendStream};
use rete_link::net::{LinkConfig, Signal, Trust, connect_signal};
use rete_link::wire::{read_frame, write_frame, write_msg};
use rete_proto::framing;
use rete_proto::signal::{ClientHello, ServerHello};
use rete_proto::Role;
use tokio::time::timeout;

#[path = "quic/fixture.rs"]
mod fixture;

const DEADLINE: Duration = Duration::from_secs(10);
const MAX_PACKET: usize = 32 * 1024;

struct RelaySide {
    conn: Connection,
    send: SendStream,
    recv: RecvStream,
}

pub(crate) struct Quic {
    endpoint: Endpoint,
    host: Signal,
    controller: Signal,
    relay_host: RelaySide,
    relay_controller: RelaySide,
    step: u8,
}

impl Quic {
    pub(crate) async fn connect(generation: u8) -> Self {
        assert!((1..=4).contains(&generation), "unexpected QUIC generation");
        timeout(DEADLINE, async {
            let (endpoint, fingerprint) = fixture::endpoint();
            let mut config = LinkConfig {
                server: endpoint.local_addr().expect("read fixture address").to_string(),
                trust: Trust::Pinned(fingerprint),
                name: format!("restricted-session-g{generation}-host"),
                os: "fixture".into(),
            };
            let (host, relay_host) = admit(&endpoint, &config, Role::Host).await;
            config.name = format!("restricted-session-g{generation}-controller");
            let (controller, relay_controller) = admit(&endpoint, &config, Role::Controller).await;
            Self {
                endpoint,
                host,
                controller,
                relay_host,
                relay_controller,
                step: 0,
            }
        })
        .await
        .expect("QUIC admission exceeded deadline")
    }

    pub(crate) async fn handshake(&mut self, index: u8, packet: &[u8]) -> Vec<u8> {
        assert!(index <= 2 && index == self.step, "unexpected QUIC handshake step");
        let received = if index == 1 {
            self.host_to_controller(packet).await
        } else {
            self.controller_to_host(packet).await
        };
        self.step += 1;
        received
    }

    pub(crate) async fn video(&mut self, packet: &[u8]) -> Vec<u8> {
        assert!(matches!(self.step, 3 | 5), "unexpected QUIC video step");
        let received = self.host_to_controller(packet).await;
        self.step += 1;
        received
    }

    pub(crate) async fn input(&mut self, packet: &[u8]) -> Vec<u8> {
        assert!(matches!(self.step, 4 | 6), "unexpected QUIC input step");
        let received = self.controller_to_host(packet).await;
        self.step += 1;
        received
    }

    async fn host_to_controller(&mut self, packet: &[u8]) -> Vec<u8> {
        transfer(
            &mut self.host.send,
            &mut self.relay_host.recv,
            &mut self.relay_controller.send,
            &mut self.controller.recv,
            packet,
        )
        .await
    }

    async fn controller_to_host(&mut self, packet: &[u8]) -> Vec<u8> {
        transfer(
            &mut self.controller.send,
            &mut self.relay_controller.recv,
            &mut self.relay_host.send,
            &mut self.host.recv,
            packet,
        )
        .await
    }

    pub(crate) async fn close(mut self) {
        assert_eq!(self.step, 7, "incomplete QUIC generation");
        timeout(DEADLINE, async {
            for send in [
                &mut self.host.send,
                &mut self.controller.send,
                &mut self.relay_host.send,
                &mut self.relay_controller.send,
            ] {
                send.finish().expect("finish fixture stream");
            }
            for recv in [
                &mut self.host.recv,
                &mut self.controller.recv,
                &mut self.relay_host.recv,
                &mut self.relay_controller.recv,
            ] {
                assert!(matches!(recv.read(&mut [0]).await, Ok(None)), "expected fixture EOF");
            }
            for send in [
                &self.host.send,
                &self.controller.send,
                &self.relay_host.send,
                &self.relay_controller.send,
            ] {
                assert!(matches!(send.stopped().await, Ok(None)), "expected acknowledged FIN");
            }
            for connection in [&self.relay_host.conn, &self.relay_controller.conn] {
                connection.close(0u32.into(), b"");
            }
            self.endpoint.wait_idle().await;
        })
        .await
        .expect("QUIC shutdown exceeded deadline");
    }
}

async fn admit(endpoint: &Endpoint, config: &LinkConfig, role: Role) -> (Signal, RelaySide) {
    let expected = framing::encode(&ClientHello::new(role, config.name.clone(), config.os.clone()));
    let (client, relay) = tokio::join!(connect_signal(config, role, None), async {
        let incoming = endpoint.accept().await.expect("accept fixture peer");
        assert_eq!(incoming.remote_address().ip(), Ipv4Addr::LOCALHOST);
        let conn = incoming.await.expect("establish fixture QUIC");
        let (mut send, mut recv) = conn.accept_bi().await.expect("accept fixture signal stream");
        let expected_payload = &expected[framing::PREFIX..];
        let hello = read_payload(&mut recv, expected_payload.len()).await;
        assert!(hello.as_slice() == expected_payload, "unexpected fixture ClientHello");
        assert!(
            write_msg(&mut send, &ServerHello::new(None)).await.is_ok(),
            "write fixture ServerHello"
        );
        RelaySide { conn, send, recv }
    });
    (client.unwrap_or_else(|_| panic!("connect pinned fixture signal")), relay)
}

async fn transfer(
    source: &mut SendStream,
    ingress: &mut RecvStream,
    egress: &mut SendStream,
    destination: &mut RecvStream,
    packet: &[u8],
) -> Vec<u8> {
    assert!((1..=MAX_PACKET).contains(&packet.len()), "invalid QUIC packet size");
    timeout(DEADLINE, async {
        // The carrier length bounds the opaque session packet, including its own prefix.
        assert!(write_frame(source, packet).await.is_ok(), "write fixture packet");
        let forwarded = read_payload(ingress, MAX_PACKET).await;
        assert!(forwarded.as_slice() == packet, "QUIC ingress bytes changed");
        assert!(write_frame(egress, &forwarded).await.is_ok(), "forward fixture packet");
        let delivered = read_payload(destination, MAX_PACKET).await;
        assert!(delivered.as_slice() == packet, "QUIC destination bytes changed");
        delivered
    })
    .await
    .expect("QUIC packet exceeded deadline")
}

async fn read_payload(recv: &mut RecvStream, max: usize) -> Vec<u8> {
    let mut payload = Vec::new();
    assert!(matches!(read_frame(recv, max, &mut payload).await, Ok(true)), "read fixture frame");
    assert!(!payload.is_empty(), "empty fixture frame");
    payload
}
