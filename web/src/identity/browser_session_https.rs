use std::sync::Arc;

use axum::Router;
use base64::{Engine as _, engine::general_purpose::STANDARD};
use hyper::server::conn::http1;
use hyper_util::{rt::TokioIo, service::TowerToHyperService};
use rcgen::PublicKeyData;
use rustls::pki_types::PrivatePkcs8KeyDer;
use sha2::{Digest, Sha256};
use tokio::{net::TcpListener, task::JoinSet};
use tokio_rustls::TlsAcceptor;

fn fixture_tls() -> (TlsAcceptor, String) {
    let rcgen::CertifiedKey { cert, signing_key } =
        rcgen::generate_simple_self_signed(vec!["127.0.0.1".into()])
            .expect("fixture certificate");
    let pin = STANDARD.encode(Sha256::digest(signing_key.subject_public_key_info()));
    let key = PrivatePkcs8KeyDer::from(signing_key.serialize_der());
    let mut config = rustls::ServerConfig::builder_with_provider(Arc::new(
        rustls::crypto::ring::default_provider(),
    ))
    .with_protocol_versions(&[&rustls::version::TLS13])
    .expect("fixture TLS version")
    .with_no_client_auth()
    .with_single_cert(vec![cert.der().clone()], key.into())
    .expect("fixture certificate and key match");
    config.alpn_protocols = vec![b"http/1.1".to_vec()];
    (TlsAcceptor::from(Arc::new(config)), pin)
}

pub(super) async fn listen(routes: Router) -> (String, String, JoinSet<()>) {
    let listener = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))
        .await
        .expect("bind fixture loopback HTTPS");
    let origin = format!("https://{}", listener.local_addr().unwrap());
    let (acceptor, pin) = fixture_tls();
    let mut server = JoinSet::new();
    server.spawn(async move {
        let mut connections = JoinSet::new();
        loop {
            tokio::select! {
                accepted = listener.accept() => {
                    let (socket, _) = accepted.expect("accept fixture socket");
                    let acceptor = acceptor.clone();
                    let routes = routes.clone();
                    connections.spawn(async move {
                        if let Ok(stream) = acceptor.accept(socket).await {
                            let _ = http1::Builder::new()
                                .serve_connection(TokioIo::new(stream), TowerToHyperService::new(routes))
                                .await;
                        }
                    });
                }
                Some(result) = connections.join_next() => result.expect("fixture HTTPS task"),
            }
        }
    });
    (origin, pin, server)
}
