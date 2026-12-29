use std::sync::Arc;

use base64::{Engine, engine::general_purpose::STANDARD};
use rcgen::PublicKeyData;
use rustls::pki_types::PrivatePkcs8KeyDer;
use sha2::{Digest, Sha256};
use tokio_rustls::TlsAcceptor;

pub(super) struct TlsFixture {
    pub(super) acceptor: TlsAcceptor,
    pub(super) cert: String,
    pub(super) spki: String,
    pub(super) credential: String,
}

pub(super) fn generate() -> anyhow::Result<TlsFixture> {
    let keypair = rcgen::generate_simple_self_signed(vec!["127.0.0.1".into()])?;
    let spki = STANDARD.encode(Sha256::digest(
        keypair.signing_key.subject_public_key_info(),
    ));
    let key = PrivatePkcs8KeyDer::from(keypair.signing_key.serialize_der());
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let mut config = rustls::ServerConfig::builder_with_provider(provider)
        .with_protocol_versions(&[&rustls::version::TLS13])?
        .with_no_client_auth()
        .with_single_cert(vec![keypair.cert.der().clone()], key.into())?;
    config.alpn_protocols = vec![b"http/1.1".to_vec()];
    let token = rcgen::KeyPair::generate()?;
    let credential = format!(
        "fixture_auth={}",
        STANDARD.encode(Sha256::digest(token.serialize_der()))
    );
    Ok(TlsFixture {
        acceptor: TlsAcceptor::from(Arc::new(config)),
        cert: keypair.cert.pem(),
        spki,
        credential,
    })
}
