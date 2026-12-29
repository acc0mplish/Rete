#![cfg(all(target_os = "linux", feature = "client"))]

#[path = "restricted_relay/endpoint.rs"]
mod endpoint;

use std::net::{Ipv4Addr, SocketAddr, SocketAddrV4};
use std::path::Path;
use std::time::Duration;

use endpoint::Fixture;
use rete_link::Problem;
use rete_link::net::{LinkConfig, Signal, Trust, connect_signal};
use rete_proto::{Role, SIGNAL_VERSION};
use tokio::net::{TcpStream, lookup_host};
use tokio::time::timeout;

const DNS_TARGET: &str = "relay.rete-fixture.invalid:7383";
const DNS_PREFLIGHT: Duration = Duration::from_secs(5);
const CONNECT_DEADLINE: Duration = Duration::from_secs(12);
const TCP_DEADLINE: Duration = Duration::from_secs(2);
const TCP_QUIET: Duration = Duration::from_millis(100);

fn require_isolation() {
    assert_eq!(std::env::var("RETE_ISOLATED_RELAY_TEST").as_deref(), Ok("351"));
    assert!(Path::new("/.dockerenv").is_file(), "requires a Docker container");
    // SAFETY: These calls only read the process user IDs.
    let (uid, effective_uid) = unsafe { (libc::getuid(), libc::geteuid()) };
    assert_eq!((uid, effective_uid), (1000, 1000));

    let interfaces = std::fs::read_to_string("/proc/net/dev").expect("read network interfaces");
    let mut names = interfaces.lines().skip(2).map(|line| {
        let (name, _) = line.split_once(':').expect("invalid network interface row");
        name.trim()
    });
    assert_eq!(names.next(), Some("lo"), "requires loopback-only networking");
    assert!(names.next().is_none(), "requires loopback-only networking");
}

async fn connect(cfg: &LinkConfig) -> Result<Signal, Problem> {
    timeout(CONNECT_DEADLINE, connect_signal(cfg, Role::Controller, None))
        .await
        .expect("connect_signal exceeded the fixture deadline")
}

async fn exchange(fixture: &Fixture, cfg: &LinkConfig, version: u16) -> Result<Signal, Problem> {
    let (result, ()) = timeout(CONNECT_DEADLINE, async {
        tokio::join!(connect_signal(cfg, Role::Controller, None), fixture.reply(version))
    })
    .await
    .expect("signal exchange exceeded the fixture deadline");
    result
}

async fn dns_problem(cfg: &LinkConfig) -> Problem {
    // Check the real resolver before letting connect_signal use this fixed name.
    if let Ok(mut resolved) = timeout(DNS_PREFLIGHT, lookup_host(DNS_TARGET))
        .await
        .expect("system DNS preflight exceeded its deadline")
    {
        assert!(resolved.next().is_none(), "fixture DNS name unexpectedly resolved");
    }
    let problem = connect(cfg).await.err().expect("expected relay DNS failure");
    assert!(matches!(
        &problem,
        Problem::ServerUnreachable { detail }
            if detail.starts_with("중계 DNS 조회 실패 (relay.rete-fixture.invalid:7383)")
    ));
    problem
}

async fn prove_tcp_control(fixture: &Fixture) {
    let (sent, (received, peer)) = timeout(TCP_DEADLINE, async {
        tokio::try_join!(TcpStream::connect(fixture.address), fixture.tcp.accept())
    })
    .await
    .expect("TCP control exceeded its deadline")
    .expect("TCP control failed");
    assert_eq!(peer, sent.local_addr().expect("read TCP control source"));
    assert_eq!(received.peer_addr().expect("read accepted TCP peer"), peer);
}

async fn blocked_connection(fixture: &Fixture, cfg: &LinkConfig) -> Result<Signal, Problem> {
    tokio::select! {
        biased;
        _ = fixture.endpoint.accept() => panic!("QUIC accept completed during UDP block"),
        result = async {
            prove_tcp_control(fixture).await;
            let result = tokio::select! {
                biased;
                _ = fixture.tcp.accept() => panic!("unexpected TCP accept during relay attempt"),
                result = connect(cfg) => result,
            };
            assert!(
                timeout(TCP_QUIET, fixture.tcp.accept()).await.is_err(),
                "unexpected TCP accept after relay attempt"
            );
            result
        } => result,
    }
}

async fn run_diagnostics() {
    let fixture = Fixture::new();
    assert_eq!(
        fixture.address,
        SocketAddr::V4(SocketAddrV4::new(Ipv4Addr::LOCALHOST, fixture.address.port()))
    );
    assert_ne!(fixture.address.port(), 0);
    assert_eq!(fixture.endpoint.local_addr().expect("read UDP address"), fixture.address);
    assert_eq!(fixture.tcp.local_addr().expect("read TCP address"), fixture.address);

    let cfg = LinkConfig {
        server: fixture.address.to_string(),
        trust: Trust::Pinned(fixture.fingerprint),
        name: String::new(),
        os: String::new(),
    };
    let dns = dns_problem(&LinkConfig {
        server: DNS_TARGET.into(),
        ..cfg.clone()
    })
    .await;

    assert!(exchange(&fixture, &cfg, SIGNAL_VERSION).await.is_ok(), "baseline signal failed");
    fixture.block_udp();
    let blocked = blocked_connection(&fixture, &cfg).await;
    fixture.restore_udp();
    let udp = blocked.err().expect("expected blocked QUIC connection to fail");
    let udp_prefix = format!("중계 UDP/QUIC 연결 시간 초과 ({})", fixture.address);
    assert!(matches!(
        &udp,
        Problem::ServerUnreachable { detail }
            if detail.starts_with(&udp_prefix)
                && detail.contains("UDP 차단 여부는 확인되지 않았습니다")
    ));
    assert!(exchange(&fixture, &cfg, SIGNAL_VERSION).await.is_ok(), "recovery signal failed");

    let version = exchange(&fixture, &cfg, 11)
        .await
        .err()
        .expect("expected relay version rejection");
    assert_eq!(SIGNAL_VERSION, 10);
    assert_eq!(version, Problem::Incompatible { client: SIGNAL_VERSION, server: 11 });

    let mut wrong_pin = fixture.fingerprint;
    wrong_pin[0] ^= 1;
    let wrong_trust = LinkConfig { trust: Trust::Pinned(wrong_pin), ..cfg };
    let reject = async {
        let incoming = fixture.endpoint.accept().await.expect("relay endpoint closed");
        assert!(incoming.await.is_err(), "relay accepted the wrong-pin handshake");
    };
    let (trust_result, ()) = timeout(CONNECT_DEADLINE, async {
        tokio::join!(connect_signal(&wrong_trust, Role::Controller, None), reject)
    })
    .await
    .expect("pin rejection exceeded the fixture deadline");
    let trust = trust_result
        .err()
        .expect("expected relay pin rejection");
    assert!(matches!(trust, Problem::CertMismatch), "wrong relay pin failure kind");

    for (label, problem) in [("dns", dns), ("udp", udp), ("trust", trust), ("version", version)] {
        println!("RETE_DIAG {label} {}", serde_json::to_string(&problem).unwrap());
    }
}

#[test]
#[ignore = "requires network-isolated Linux diagnostic fixture"]
fn restricted_relay_guidance() {
    require_isolation();
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let outcome = runtime.block_on(async { tokio::spawn(run_diagnostics()).await });
    // A timed-out system resolver may still have a blocking thread to drain.
    runtime.shutdown_timeout(Duration::from_secs(1));
    outcome.expect("restricted relay diagnostic failed");
}
