#![cfg(feature = "client")]

use std::sync::Arc;
use std::time::Duration;

use rete_link::Problem;
use rete_link::net::{LinkConfig, MemoryTrust, Trust, TrustStore, connect_signal, parse_fingerprint};
use rete_proto::{ALPN, Role};
use sha2::{Digest, Sha256};

const RELAY: &str = "127.0.0.1:7383";

#[test]
fn separator_only_pins_are_rejected() {
    for input in ["::", ":", ": \t:"] {
        assert!(parse_fingerprint(input).is_err(), "accepted {input:?}");
        assert!(LinkConfig::new(RELAY, input, "", "").is_err(), "accepted {input:?}");
    }
}

#[test]
fn blank_pins_select_first_use() {
    for input in ["", " \t\r\n"] {
        assert_eq!(parse_fingerprint(input).unwrap(), None);
        let config = LinkConfig::new(RELAY, input, "", "").unwrap();
        assert!(matches!(config.trust, Trust::FirstUse(_)));
    }
}

#[test]
fn colon_grouped_pin_survives_with_store() {
    let input = ["AB"; 32].join(":");
    assert_eq!(parse_fingerprint(&input).unwrap(), Some([0xab; 32]));

    let config = LinkConfig::new(RELAY, &input, "", "").unwrap();
    assert!(matches!(config.trust, Trust::Pinned(pin) if pin == [0xab; 32]));

    let store = Arc::new(MemoryTrust::with(RELAY, Some([0xcd; 32])));
    let config = config.with_store(store.clone());
    assert!(matches!(config.trust, Trust::Pinned(pin) if pin == [0xab; 32]));
    assert_eq!(store.load(RELAY), Some([0xcd; 32]));
}

#[tokio::test]
async fn remembered_pin_is_preserved_when_loopback_relay_certificate_differs() {
    let (relay, mut remembered) = loopback_relay();
    remembered[0] ^= 1;
    let address = relay.local_addr().unwrap().to_string();
    let store = Arc::new(MemoryTrust::with(&address, Some(remembered)));
    let config = LinkConfig::new(&address, "", "", "")
        .unwrap()
        .with_store(store.clone());

    let reject = async {
        assert!(relay.accept().await.unwrap().await.is_err());
    };
    let (result, ()) = tokio::time::timeout(Duration::from_secs(5), async {
        tokio::join!(connect_signal(&config, Role::Controller, None), reject)
    })
    .await
    .expect("loopback pin rejection exceeded the deadline");

    assert_eq!(result.err(), Some(Problem::CertMismatch));
    assert_eq!(store.load(&address), Some(remembered));
}

// Adapted from the private loopback fixture in net.rs.
fn loopback_relay() -> (quinn::Endpoint, [u8; 32]) {
    let cert = rcgen::generate_simple_self_signed(vec!["localhost".into()]).unwrap();
    let fingerprint = Sha256::digest(cert.cert.der()).into();
    let key = rustls::pki_types::PrivatePkcs8KeyDer::from(cert.signing_key.serialize_der());
    let mut tls = rustls::ServerConfig::builder_with_provider(Arc::new(
        rustls::crypto::ring::default_provider(),
    ))
    .with_protocol_versions(&[&rustls::version::TLS13])
    .unwrap()
    .with_no_client_auth()
    .with_single_cert(vec![cert.cert.der().clone()], key.into())
    .unwrap();
    tls.alpn_protocols = vec![ALPN.to_vec()];
    let crypto = quinn::crypto::rustls::QuicServerConfig::try_from(tls).unwrap();
    let endpoint = quinn::Endpoint::server(
        quinn::ServerConfig::with_crypto(Arc::new(crypto)),
        "127.0.0.1:0".parse().unwrap(),
    )
    .unwrap();
    (endpoint, fingerprint)
}
