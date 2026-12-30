use std::net::{Ipv4Addr, SocketAddr};
use std::sync::Arc;

use rete_link::net::{LinkConfig, Trust};
use rete_link::wire::{read_msg, write_msg};
use rete_proto::signal::{ClientHello, ServerHello};
use rete_proto::{ALPN, MAX_SIGNAL_MSG, Role, SIGNAL_VERSION};
use sha2::{Digest, Sha256};

use super::sample::requests;

pub(super) struct Fixture {
    endpoint: quinn::Endpoint,
    address: SocketAddr,
    fingerprint: [u8; 32],
}

impl Fixture {
    pub(super) fn new() -> Self {
        let certificate = rcgen::generate_simple_self_signed(vec!["rete".into()])
            .expect("generate fixture certificate");
        let fingerprint = Sha256::digest(certificate.cert.der()).into();
        let key =
            rustls::pki_types::PrivatePkcs8KeyDer::from(certificate.signing_key.serialize_der());
        let mut tls = rustls::ServerConfig::builder_with_provider(Arc::new(
            rustls::crypto::ring::default_provider(),
        ))
        .with_protocol_versions(&[&rustls::version::TLS13])
        .expect("configure TLS 1.3")
        .with_no_client_auth()
        .with_single_cert(vec![certificate.cert.der().clone()], key.into())
        .expect("configure fixture certificate");
        tls.alpn_protocols = vec![ALPN.to_vec()];
        let crypto = quinn::crypto::rustls::QuicServerConfig::try_from(tls)
            .expect("configure fixture QUIC");
        let mut server = quinn::ServerConfig::with_crypto(Arc::new(crypto));
        server.migration(false);
        let endpoint = quinn::Endpoint::server(server, (Ipv4Addr::LOCALHOST, 0).into())
            .expect("bind fixture to ephemeral IPv4 loopback");
        let address = endpoint.local_addr().expect("read fixture address");
        Self { endpoint, address, fingerprint }
    }

    pub(super) fn config(&self) -> LinkConfig {
        LinkConfig {
            server: self.address.to_string(),
            trust: Trust::Pinned(self.fingerprint),
            name: "carrier-baseline".into(),
            os: "fixture".into(),
        }
    }

    pub(super) async fn serve(&self, version: u16, generation: u8) {
        let incoming = self.endpoint.accept().await.expect("fixture endpoint open");
        assert_eq!(incoming.remote_address().ip(), Ipv4Addr::LOCALHOST);
        let connection = incoming.await.expect("accept fixture QUIC connection");
        let (mut send, mut recv) = connection.accept_bi().await.expect("accept signal stream");
        let hello: ClientHello = read_msg(&mut recv, MAX_SIGNAL_MSG, &mut Vec::new())
            .await
            .expect("read fixture ClientHello")
            .expect("fixture ClientHello present");
        assert_eq!(hello, ClientHello::new(Role::Controller, "carrier-baseline".into(), "fixture".into()));
        let mut reply = ServerHello::new(None);
        reply.version = version;
        write_msg(&mut send, &reply).await.expect("write fixture ServerHello");

        if version == SIGNAL_VERSION {
            for request in requests(generation) {
                request.serve(&mut recv, &mut send).await;
            }
            assert_eq!(recv.read(&mut [0]).await.expect("read sample EOF"), None);
        }
        send.finish().expect("finish fixture signal stream");
        // Hold the connection until the peer acknowledges FIN or closes it.
        let _ = send.stopped().await;
    }
}
