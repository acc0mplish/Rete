use std::io;
use std::net::{SocketAddr, TcpListener, UdpSocket};
use std::os::fd::AsRawFd;
use std::sync::Arc;

use rete_link::wire::{read_msg, write_msg};
use rete_proto::signal::{ClientHello, ServerHello};
use rete_proto::{ALPN, MAX_SIGNAL_MSG, SIGNAL_VERSION};
use sha2::{Digest, Sha256};

pub(super) struct Fixture {
    pub endpoint: quinn::Endpoint,
    pub address: SocketAddr,
    pub fingerprint: [u8; 32],
    pub tcp: tokio::net::TcpListener,
    filter_socket: UdpSocket,
}

impl Fixture {
    pub(super) fn new() -> Self {
        let (udp, tcp, address) = bind_loopback_pair();
        let filter_socket = udp.try_clone().expect("duplicate fixture UDP descriptor");
        tcp.set_nonblocking(true)
            .expect("set fixture TCP listener nonblocking");
        let tcp = tokio::net::TcpListener::from_std(tcp).expect("register fixture TCP listener");

        let certificate = rcgen::generate_simple_self_signed(vec!["localhost".into()])
            .expect("generate fixture certificate");
        let fingerprint = Sha256::digest(certificate.cert.der()).into();
        let key =
            rustls::pki_types::PrivatePkcs8KeyDer::from(certificate.signing_key.serialize_der());
        let mut tls = rustls::ServerConfig::builder_with_provider(Arc::new(
            rustls::crypto::ring::default_provider(),
        ))
        .with_protocol_versions(&[&rustls::version::TLS13])
        .expect("configure fixture TLS 1.3")
        .with_no_client_auth()
        .with_single_cert(vec![certificate.cert.der().clone()], key.into())
        .expect("configure fixture certificate");
        tls.alpn_protocols = vec![ALPN.to_vec()];
        let crypto =
            quinn::crypto::rustls::QuicServerConfig::try_from(tls).expect("configure fixture QUIC");
        let endpoint = quinn::Endpoint::new(
            quinn::EndpointConfig::default(),
            Some(quinn::ServerConfig::with_crypto(Arc::new(crypto))),
            udp,
            Arc::new(quinn::TokioRuntime),
        )
        .expect("register fixture UDP socket");
        Self {
            endpoint,
            address,
            fingerprint,
            tcp,
            filter_socket,
        }
    }

    pub(super) fn block_udp(&self) {
        let mut drop_all = libc::sock_filter {
            code: (libc::BPF_RET | libc::BPF_K) as u16,
            jt: 0,
            jf: 0,
            k: 0,
        };
        let program = libc::sock_fprog {
            len: 1,
            filter: &mut drop_all,
        };
        self.set_filter_option(libc::SO_ATTACH_FILTER, &program)
            .expect("attach fixture UDP drop filter");
    }

    pub(super) fn restore_udp(&self) {
        // Linux takes an integer-sized option buffer for detach and ignores its value.
        let unused: libc::c_int = 0;
        self.set_filter_option(libc::SO_DETACH_FILTER, &unused)
            .expect("detach fixture UDP drop filter");
    }

    fn set_filter_option<T>(&self, option: libc::c_int, value: &T) -> io::Result<()> {
        // SAFETY: The fixture owns this UDP descriptor. The option value and the
        // attach instruction it references remain live while the kernel copies them.
        let result = unsafe {
            libc::setsockopt(
                self.filter_socket.as_raw_fd(),
                libc::SOL_SOCKET,
                option,
                std::ptr::from_ref(value).cast(),
                std::mem::size_of_val(value) as libc::socklen_t,
            )
        };
        if result == 0 {
            Ok(())
        } else {
            Err(io::Error::last_os_error())
        }
    }

    pub(super) async fn reply(&self, version: u16) {
        let connection = self
            .endpoint
            .accept()
            .await
            .expect("fixture endpoint open")
            .await
            .expect("accept fixture QUIC connection");
        let (mut send, mut recv) = connection.accept_bi().await.expect("accept signal stream");
        let hello: ClientHello = read_msg(&mut recv, MAX_SIGNAL_MSG, &mut Vec::new())
            .await
            .unwrap_or_else(|_| panic!("read fixture ClientHello"))
            .expect("fixture ClientHello present");
        assert_eq!(hello.version, SIGNAL_VERSION);
        let mut reply = ServerHello::new(None);
        reply.version = version;
        write_msg(&mut send, &reply)
            .await
            .unwrap_or_else(|_| panic!("write fixture ServerHello"));
        send.finish().expect("finish fixture signal stream");
        let _ = send.stopped().await;
    }
}

fn bind_loopback_pair() -> (UdpSocket, TcpListener, SocketAddr) {
    const ATTEMPTS: usize = 16;
    for _ in 0..ATTEMPTS {
        let udp = UdpSocket::bind((std::net::Ipv4Addr::LOCALHOST, 0))
            .expect("bind fixture UDP socket");
        let address = udp.local_addr().expect("read fixture UDP address");
        match TcpListener::bind(address) {
            Ok(tcp) => return (udp, tcp, address),
            Err(error) if error.kind() == io::ErrorKind::AddrInUse => continue,
            Err(error) => panic!("bind fixture TCP listener: {error}"),
        }
    }
    panic!("could not bind fixture UDP and TCP to the same loopback port");
}
