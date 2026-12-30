use std::io::{self, Read, Write};
use std::net::{Ipv4Addr, TcpListener, TcpStream};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

use rcgen::CertifiedKey;
use rustls::crypto::CryptoProvider;
use rustls::pki_types::{CertificateDer, PrivatePkcs8KeyDer};
use rustls::server::WebPkiClientVerifier;
use rustls::{ClientConfig, ClientConnection, RootCertStore, ServerConfig, ServerConnection, StreamOwned};

use super::{ADDRESS, CONTROLLER, HOST};

const ALPN: &[u8] = b"rete-restricted-session/1";
const TLS13: &[&rustls::SupportedProtocolVersion] = &[&rustls::version::TLS13];

pub(super) type Client = StreamOwned<ClientConnection, DeadlineStream>;
type Server = StreamOwned<ServerConnection, DeadlineStream>;

#[derive(Clone)]
pub(super) struct Fixture {
    relay: Arc<ServerConfig>,
    clients: [Arc<ClientConfig>; 2],
    relay_pin: CertificateDer<'static>,
    client_pins: [CertificateDer<'static>; 2],
}

impl Fixture {
    pub(super) fn new() -> Self {
        let provider = Arc::new(rustls::crypto::ring::default_provider());
        let (relay_pin, relay_key) = identity();
        let (host_pin, host_key) = identity();
        let (controller_pin, controller_key) = identity();

        let mut client_roots = RootCertStore::empty();
        for pin in [&host_pin, &controller_pin] {
            client_roots.add(pin.clone()).expect("trust fixture endpoint");
        }
        let verifier = WebPkiClientVerifier::builder_with_provider(Arc::new(client_roots), provider.clone())
            .build()
            .expect("require fixture client certificate");
        let mut relay = ServerConfig::builder_with_provider(provider.clone())
            .with_protocol_versions(TLS13)
            .expect("configure relay TLS 1.3")
            .with_client_cert_verifier(verifier)
            .with_single_cert(vec![relay_pin.clone()], relay_key.into())
            .expect("configure fixture relay certificate");
        relay.alpn_protocols = vec![ALPN.to_vec()];
        relay.send_tls13_tickets = 0;

        Self {
            relay: Arc::new(relay),
            clients: [
                client_config(provider.clone(), &relay_pin, &host_pin, host_key),
                client_config(provider, &relay_pin, &controller_pin, controller_key),
            ],
            relay_pin,
            client_pins: [host_pin, controller_pin],
        }
    }

    pub(super) fn connect(&self, generation: u8, role: u8, deadline: Instant) -> Client {
        let socket = TcpStream::connect_timeout(&ADDRESS, remaining(deadline).expect("TLS connect deadline"))
            .expect("connect to fixture relay");
        assert!(socket.peer_addr().expect("fixture relay address") == ADDRESS);
        let mut socket = DeadlineStream::new(socket, deadline);
        let name = "localhost".try_into().expect("fixture TLS server name");
        let mut connection = ClientConnection::new(self.clients[role_index(role)].clone(), name)
            .expect("create fixture client TLS");
        connection.complete_io(&mut socket).expect("fixture client TLS handshake");
        verify_peer(connection.alpn_protocol(), connection.peer_certificates(), &self.relay_pin);

        let mut stream = StreamOwned::new(connection, socket);
        let preface = [generation, role];
        stream.write_all(&preface).expect("write fixture endpoint preface");
        stream.flush().expect("flush fixture endpoint preface");
        check_preface(&mut stream, preface);
        stream
    }

    pub(super) fn admit(&self, mut socket: DeadlineStream, generation: u8, role: u8) -> Server {
        let mut connection = ServerConnection::new(self.relay.clone()).expect("create fixture relay TLS");
        connection.complete_io(&mut socket).expect("fixture relay TLS handshake");
        verify_peer(connection.alpn_protocol(), connection.peer_certificates(), &self.client_pins[role_index(role)]);

        let mut stream = StreamOwned::new(connection, socket);
        let preface = [generation, role];
        check_preface(&mut stream, preface);
        stream.write_all(&preface).expect("acknowledge fixture endpoint preface");
        stream.flush().expect("flush fixture relay preface");
        stream
    }
}

fn identity() -> (CertificateDer<'static>, PrivatePkcs8KeyDer<'static>) {
    let CertifiedKey { cert, signing_key } =
        rcgen::generate_simple_self_signed(vec!["localhost".into()]).expect("create fixture identity");
    (cert.der().clone(), signing_key.serialize_der().into())
}

fn client_config(
    provider: Arc<CryptoProvider>,
    relay_pin: &CertificateDer<'static>,
    pin: &CertificateDer<'static>,
    key: PrivatePkcs8KeyDer<'static>,
) -> Arc<ClientConfig> {
    let mut roots = RootCertStore::empty();
    roots.add(relay_pin.clone()).expect("trust fixture relay");
    let mut config = ClientConfig::builder_with_provider(provider)
        .with_protocol_versions(TLS13)
        .expect("configure client TLS 1.3")
        .with_root_certificates(roots)
        .with_client_auth_cert(vec![pin.clone()], key.into())
        .expect("configure fixture endpoint certificate");
    config.alpn_protocols = vec![ALPN.to_vec()];
    Arc::new(config)
}

fn verify_peer(alpn: Option<&[u8]>, certificates: Option<&[CertificateDer<'_>]>, pin: &CertificateDer<'_>) {
    assert!(alpn == Some(ALPN), "wrong fixture TLS ALPN");
    assert!(
        matches!(certificates, Some([leaf]) if leaf.as_ref() == pin.as_ref()),
        "wrong fixture TLS peer certificate"
    );
}

fn role_index(role: u8) -> usize {
    match role {
        HOST => 0,
        CONTROLLER => 1,
        _ => panic!("invalid fixture endpoint role"),
    }
}

fn check_preface(stream: &mut impl Read, expected: [u8; 2]) {
    let mut preface = [0; 2];
    stream.read_exact(&mut preface).expect("read fixture TLS preface");
    assert!(preface == expected, "wrong fixture TLS generation or role");
}

pub(super) fn accept(listener: &TcpListener, deadline: Instant) -> DeadlineStream {
    loop {
        let time_left = remaining(deadline).expect("TLS accept deadline");
        match listener.accept() {
            Ok((socket, peer)) => {
                assert!(peer.ip() == Ipv4Addr::LOCALHOST && peer.port() != 443);
                assert!(socket.local_addr().expect("fixture listener address") == ADDRESS);
                socket.set_nonblocking(false).expect("configure fixture socket mode");
                return DeadlineStream::new(socket, deadline);
            }
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                thread::sleep(time_left.min(Duration::from_millis(1)));
            }
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(_) => panic!("accept fixture TLS connection"),
        }
    }
}

pub(super) struct DeadlineStream {
    socket: TcpStream,
    deadline: Instant,
}

impl DeadlineStream {
    fn new(socket: TcpStream, deadline: Instant) -> Self {
        socket.set_nodelay(true).expect("configure fixture TCP latency");
        Self { socket, deadline }
    }
}

fn remaining(deadline: Instant) -> io::Result<Duration> {
    deadline.checked_duration_since(Instant::now())
        .filter(|duration| !duration.is_zero())
        .ok_or_else(|| io::ErrorKind::TimedOut.into())
}

impl Read for DeadlineStream {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        self.socket.set_read_timeout(Some(remaining(self.deadline)?))?;
        self.socket.read(buffer)
    }
}

impl Write for DeadlineStream {
    fn write(&mut self, buffer: &[u8]) -> io::Result<usize> {
        self.socket.set_write_timeout(Some(remaining(self.deadline)?))?;
        self.socket.write(buffer)
    }

    fn flush(&mut self) -> io::Result<()> {
        self.socket.flush()
    }
}
