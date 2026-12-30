use std::net::Ipv4Addr;
use std::sync::Arc;

use quinn::Endpoint;
use rete_proto::ALPN;
use sha2::{Digest, Sha256};

pub(super) fn endpoint() -> (Endpoint, [u8; 32]) {
    let certificate = rcgen::generate_simple_self_signed(vec!["rete".into()])
        .unwrap_or_else(|_| panic!("generate fixture certificate"));
    let fingerprint = Sha256::digest(certificate.cert.der()).into();
    let key = rustls::pki_types::PrivatePkcs8KeyDer::from(certificate.signing_key.serialize_der());
    let mut tls = rustls::ServerConfig::builder_with_provider(Arc::new(
        rustls::crypto::ring::default_provider(),
    ))
    .with_protocol_versions(&[&rustls::version::TLS13])
    .expect("configure TLS 1.3")
    .with_no_client_auth()
    .with_single_cert(vec![certificate.cert.der().clone()], key.into())
    .unwrap_or_else(|_| panic!("configure fixture certificate"));
    tls.alpn_protocols = vec![ALPN.to_vec()];
    let crypto = quinn::crypto::rustls::QuicServerConfig::try_from(tls)
        .expect("configure fixture QUIC");
    let mut server = quinn::ServerConfig::with_crypto(Arc::new(crypto));
    let mut transport = quinn::TransportConfig::default();
    transport.max_concurrent_bidi_streams(1u32.into());
    transport.max_concurrent_uni_streams(0u32.into());
    transport.datagram_receive_buffer_size(None);
    server.transport_config(Arc::new(transport));
    server.migration(false);
    let endpoint = Endpoint::server(server, (Ipv4Addr::LOCALHOST, 0).into())
        .expect("bind ephemeral IPv4 loopback fixture");
    (endpoint, fingerprint)
}
