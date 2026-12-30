//! End-to-end TCP 443 relay check: a real broker behind the abstract TCP
//! transport, real pinned QUIC/secure sessions in both roles, screen and input
//! delivery, two consecutive runs (reconnect), certificate pin rejection, and a
//! product smoke with the real controller service and host direct hub on the
//! relay-only socket with the Auto route policy.
//!
//! Synthetic application data only: the "screen" is encoded video frames and
//! the "input" is an encrypted controller input message. Nothing drives a
//! display or injects OS input.

use std::net::SocketAddr;

use rete_link::controller::{Established, FromHost};
use rete_proto::session::{Codec, ControllerMsg, HostMsg, InputEvent};
use rete_proto::{
    Role, framing,
    media::{self, VideoHeader},
};

use super::*;

const IO_TIMEOUT: Duration = Duration::from_secs(5);
const SAMPLES: usize = 8;
const SIZES: [usize; 2] = [16 * 1024, 64 * 1024];
const TCP_ADDR: &str = "127.0.0.1:443";
const TCP_URL: &str = "tcp443://127.0.0.1:443";

struct RunStats {
    video_times: Vec<Duration>,
    video_payload_bytes: usize,
    video_frame_bytes: usize,
    input_times: Vec<Duration>,
    input_text_bytes: usize,
    input_sealed_bytes: usize,
}

fn percentile(times: &[Duration], p: usize) -> Duration {
    let mut sorted = times.to_vec();
    sorted.sort_unstable();
    sorted[(sorted.len() * p).div_ceil(100) - 1]
}

impl RunStats {
    fn summary(&self, label: &str) -> (u128, u128) {
        let count = SAMPLES * SIZES.len();
        assert_eq!(self.video_times.len(), count);
        assert_eq!(self.input_times.len(), count);
        let video_p50 = percentile(&self.video_times, 50);
        let video_p95 = percentile(&self.video_times, 95);
        let input_p50 = percentile(&self.input_times, 50);
        let input_p95 = percentile(&self.input_times, 95);
        let video_sum_us: u128 = self.video_times.iter().map(|d| d.as_micros()).sum();
        let video_secs: f64 = self.video_times.iter().map(|d| d.as_secs_f64()).sum();
        let video_mbps = if video_secs > 0.0 {
            self.video_payload_bytes as f64 * 8.0 / video_secs / 1_000_000.0
        } else {
            0.0
        };
        println!(
            "RETE_TCP443 {label} video_samples={} video_payload_bytes={} video_frame_bytes={} video_p50_us={} video_p95_us={} video_sum_us={} video_mbps={:.3} input_samples={} input_text_bytes={} input_sealed_bytes={} input_p50_us={} input_p95_us={}",
            self.video_times.len(),
            self.video_payload_bytes,
            self.video_frame_bytes,
            video_p50.as_micros(),
            video_p95.as_micros(),
            video_sum_us,
            video_mbps,
            self.input_times.len(),
            self.input_text_bytes,
            self.input_sealed_bytes,
            input_p50.as_micros(),
            input_p95.as_micros(),
        );
        (video_p50.as_micros(), input_p50.as_micros())
    }
}

async fn receive_video(link: &mut Established, relay_seen: &mut bool) -> FromHost {
    loop {
        let message = timeout(IO_TIMEOUT, link.receiver.recv())
            .await
            .expect("video delivery timed out")
            .expect("host receiver failed");
        match message {
            FromHost::Control(HostMsg::MediaPath { direct: false }) if !*relay_seen => {
                *relay_seen = true;
            }
            other => return other,
        }
    }
}

async fn run_scenario(cfg: &LinkConfig, marker: u8) -> RunStats {
    let (mut host, id) = register(cfg, None).await;
    let (host_router, _host_routing) = Router::start(&host.conn);
    let mut ctrl = timeout(IO_TIMEOUT, connect_signal(cfg, Role::Controller, None))
        .await
        .expect("controller signal connection timed out")
        .expect("controller signal connection failed");
    let (ctrl_router, _ctrl_routing) = Router::start(&ctrl.conn);
    let (initiator, init) = initiate(id.code);
    let grant = timeout(IO_TIMEOUT, ask_with(&mut ctrl, 1, id.code, None, init))
        .await
        .expect("session request timed out")
        .expect("broker refused the session");
    let msg = next(&mut host).await;
    let (inc, _kick) = incoming(&host, &host_router, id.code, msg);
    let session_id = inc.session_id;
    let gate = KnownGate(Identity::generate());
    let (mut host_io, mut link) = timeout(IO_TIMEOUT, async {
        let (host_io, link) = tokio::join!(
            HostStreams::open(&inc, 2, 16, &gate),
            establish(&ctrl_router, &ctrl.conn, grant.session_id, initiator)
        );
        (
            host_io.expect("host handshake failed").0,
            link.unwrap_or_else(|_| panic!("controller handshake failed")),
        )
    })
    .await
    .expect("session setup timed out");
    timeout(IO_TIMEOUT, host_io.incoming.confirmation())
        .await
        .expect("confirmation timed out")
        .expect("confirmation failed");
    host_io.incoming.confirmed();

    let epoch = Instant::now();
    let mut stats = RunStats {
        video_times: Vec::with_capacity(SAMPLES * SIZES.len()),
        video_payload_bytes: 0,
        video_frame_bytes: 0,
        input_times: Vec::with_capacity(SAMPLES * SIZES.len()),
        input_text_bytes: 0,
        input_sealed_bytes: 0,
    };
    let mut relay_seen = false;
    let mut seq = 0u32;
    for size in SIZES {
        let payload = vec![marker; size];
        for sample in 0..SAMPLES {
            seq += 1;
            let header = VideoHeader {
                seq,
                stream: 0,
                key: true,
                codec: Codec::H264,
                width: 8,
                height: 8,
                capture_us: 0,
                reference: None,
            }
            .encode();
            let packet = media::frame(&header, &[&payload]);
            // The wire reader consumes the four-byte framing prefix.
            let expected = packet[4..].to_vec();
            let frame_bytes = packet.len();
            let start = Instant::now();
            let received = timeout(IO_TIMEOUT, async {
                host_io.video[0]
                    .send(packet.into())
                    .await
                    .expect("host video sender closed");
                receive_video(&mut link, &mut relay_seen).await
            })
            .await
            .expect("video delivery timed out");
            let elapsed = start.elapsed();
            match received {
                FromHost::Video {
                    stream: 0,
                    direct: false,
                    packet,
                    ..
                } if packet == expected => {}
                _ => panic!("wrong video frame or route"),
            }
            stats.video_times.push(elapsed);
            stats.video_payload_bytes += payload.len();
            stats.video_frame_bytes += frame_bytes;

            // Synthetic controller input; the host decodes the request in memory
            // and never dispatches it to a platform.
            let text = format!("{}{sample:04}{seq:08}", char::from(marker));
            let mut frame = framing::encode(&ControllerMsg::Input {
                t: epoch.elapsed().as_micros() as u64,
                events: vec![InputEvent::Text { text: text.clone() }],
            });
            link.control.1.seal_frame(&mut frame).expect("seal input");
            let sealed_bytes = frame.len();
            let start = Instant::now();
            let request = timeout(IO_TIMEOUT, async {
                link.control.0.write_all(&frame).await.expect("write input");
                host_io.incoming.recv().await
            })
            .await
            .expect("input delivery timed out");
            let elapsed = start.elapsed();
            match request {
                Some(Request::Input(events)) => assert!(
                    matches!(
                        events.as_slice(),
                        [InputEvent::Text { text: got }] if got == &text
                    ),
                    "wrong input event"
                ),
                _ => panic!("wrong host request"),
            }
            stats.input_times.push(elapsed);
            stats.input_text_bytes += text.len();
            stats.input_sealed_bytes += sealed_bytes;
        }
    }
    timeout(IO_TIMEOUT, host_io.close(session_id, Ok(())))
        .await
        .expect("host session close timed out")
        .expect("host session close failed");
    drop((link, ctrl, host));
    stats
}

fn assert_same_bytes(label: &str, tcp: &RunStats, baseline: &RunStats) {
    let checks = [
        (
            "video payload bytes",
            tcp.video_payload_bytes,
            baseline.video_payload_bytes,
        ),
        (
            "video frame bytes",
            tcp.video_frame_bytes,
            baseline.video_frame_bytes,
        ),
        (
            "input text bytes",
            tcp.input_text_bytes,
            baseline.input_text_bytes,
        ),
        (
            "sealed input bytes",
            tcp.input_sealed_bytes,
            baseline.input_sealed_bytes,
        ),
        (
            "video sample count",
            tcp.video_times.len(),
            baseline.video_times.len(),
        ),
        (
            "input sample count",
            tcp.input_times.len(),
            baseline.input_times.len(),
        ),
    ];
    for (what, got, want) in checks {
        assert_eq!(got, want, "{label}: {what} differ from the UDP baseline");
    }
}

/// Product smoke on the same TCP 443 transport: the real controller service and
/// the host's `DirectHub` both use the Auto route policy while their socket is
/// relay-only (no UDP carrier is available). The session must connect, report
/// relay-only diagnostics with no direct path, close, and leave no broker
/// session or host registration behind.
async fn relay_only_auto_smoke(cfg: &LinkConfig, broker: &Arc<Broker>) {
    use rete_link::direct::{DirectHub, HostLink, controller::RouteStats};
    use rete_proto::handshake::RoutePolicy;
    use rete_proto::session::PathState;
    use tokio::sync::watch;

    struct Ui(watch::Sender<Option<(bool, RouteStats)>>);
    impl SessionUi for Ui {
        fn packet(&self, _: Vec<u8>) -> Result<(), UiClosed> {
            Ok(())
        }
        fn event(&self, event: SessionEvent) -> Result<(), UiClosed> {
            if let SessionEvent::Stats { direct, route, .. } = event {
                let _ = self.0.send_replace(Some((direct, route)));
            }
            Ok(())
        }
    }

    let gate = KnownGate(Identity::generate());
    let (mut host, id) = register(cfg, None).await;
    assert!(
        host.punch.is_relay_only(),
        "the TCP 443 host role must use the relay-only socket, without UDP access"
    );
    let (hub, hub_task) = DirectHub::start(&host.endpoint, &host.punch, &host.conn)
        .expect("DirectHub must start on the TCP 443 host connection");
    let (router, router_task) = Router::start(&host.conn);
    let svc = ControllerService::start(
        Arc::new(cfg.clone()),
        tokio::runtime::Handle::current(),
        Arc::new(|_| {}),
        Arc::new(|_| {}),
        Identity::generate(),
    );
    let (stats_tx, mut stats) = watch::channel(None::<(bool, RouteStats)>);
    let ui = Arc::new(Ui(stats_tx));
    let code = id.code.to_string();
    let connecting = async {
        loop {
            match svc
                .connect(
                    &code,
                    ConnectOptions {
                        route: RoutePolicy::Auto,
                        ..Default::default()
                    },
                    ui.clone(),
                    Frontend::Browser,
                )
                .await
            {
                Err(Problem::NotConnected) => tokio::time::sleep(Duration::from_millis(20)).await,
                other => break other,
            }
        }
    };
    let accepting = async {
        let msg = next(&mut host).await;
        let ServerMsg::Incoming { observed, .. } = msg else {
            panic!("expected Incoming, got {msg:?}");
        };
        let (mut inc, kick) = incoming(&host, &router, id.code, msg);
        let session_id = inc.session_id;
        inc.direct = Some(HostLink {
            hub: hub.clone(),
            observed,
        });
        let (io, _) = HostStreams::open(&inc, 2, 16, &gate)
            .await
            .expect("host handshake over TCP 443 failed");
        io.started().notify_one();
        (io, session_id, kick)
    };
    let (connected, (io, session_id, _kick)) = timeout(Duration::from_secs(15), async {
        tokio::join!(connecting, accepting)
    })
    .await
    .expect("TCP 443 auto route smoke connect timed out");
    let info = connected.unwrap_or_else(|e| panic!("controller connect with Auto failed: {e:?}"));

    // Auto on both roles over a relay-only socket: diagnostics must say
    // relay-only and the media path must never claim to be direct.
    let route_state = timeout(
        Duration::from_secs(5),
        stats.wait_for(|s| {
            s.as_ref().is_some_and(|(_, route)| {
                route.policy == RoutePolicy::RelayOnly && route.state == PathState::RelayOnly
            })
        }),
    )
    .await
    .expect("auto route diagnostics timed out")
    .expect("route diagnostics channel closed");
    let (direct, route) =
        (*route_state).expect("missing route diagnostics for the auto smoke session");
    drop(route_state);
    assert!(
        !direct,
        "relay-only transport must not select a direct media path"
    );
    assert_eq!(route.policy, RoutePolicy::RelayOnly);
    assert_eq!(route.state, PathState::RelayOnly);
    assert_eq!(route.round, 0);
    assert_eq!(route.local_observed, None);
    assert_eq!(route.peer_observed, None);
    assert_eq!(route.family, None);
    assert_eq!(route.relay_ms, None);
    assert_eq!(route.direct_ms, None);

    wait_until("auto smoke session established", || {
        let st = broker.stats();
        st.sessions == 1 && st.starting == 0
    })
    .await;

    timeout(IO_TIMEOUT, io.close(session_id, Ok(())))
        .await
        .expect("auto smoke host session close timed out")
        .expect("auto smoke host session close failed");
    svc.disconnect(info.sid);
    drop(svc);
    drop((hub_task, hub, router_task, router, host));
    wait_until("auto smoke session removed from the broker", || {
        let st = broker.stats();
        st.sessions == 0 && st.starting == 0
    })
    .await;
    wait_until("auto smoke host closed", || broker.stats().hosts == 0).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires exclusive TCP port 443 on 127.0.0.1"]
async fn tcp443_carries_screen_and_input_with_reconnect_and_pin_check() {
    timeout(Duration::from_secs(90), async {
        let addr: SocketAddr = TCP_ADDR.parse().unwrap();
        let socket = rete_link::tcp443::listen(addr, 16)
            .await
            .expect("binding loopback TCP 443 failed; check for another listener on 127.0.0.1:443");
        let ck = rcgen::generate_simple_self_signed(vec!["localhost".into()]).unwrap();
        let cert = ck.cert.der().clone();
        let key = PrivatePkcs8KeyDer::from(ck.signing_key.serialize_der()).into();
        let pin = crate::tls::fingerprint(&cert);
        let tls = crate::server_config(vec![cert], key).unwrap();
        let runtime: Arc<dyn quinn::Runtime> = Arc::new(quinn::TokioRuntime);
        let endpoint = quinn::Endpoint::new_with_abstract_socket(
            quinn::EndpointConfig::default(),
            Some(tls),
            socket,
            runtime,
        )
        .expect("creating the QUIC endpoint on the TCP 443 socket failed");
        let broker = Broker::new(test_config(None)).unwrap();
        let accept_broker = broker.clone();
        let accept_task = tokio::spawn(async move {
            while let Some(incoming) = endpoint.accept().await {
                tokio::spawn(accept_broker.clone().handle_incoming(incoming));
            }
        });

        // A wrong pinned fingerprint must be rejected by the client TLS check.
        let other = rcgen::generate_simple_self_signed(vec!["other".into()]).unwrap();
        let wrong_pin = crate::tls::fingerprint(other.cert.der());
        assert_ne!(pin, wrong_pin);
        let wrong_cfg = LinkConfig::new(TCP_URL, &wrong_pin, "test", "test").unwrap();
        let refused = timeout(
            Duration::from_secs(10),
            connect_signal(&wrong_cfg, Role::Controller, None),
        )
        .await
        .expect("pinned rejection timed out");
        let refused_detail = refused
            .as_ref()
            .err()
            .map(|e| format!("{e:?}"))
            .unwrap_or_else(|| "connected".to_string());
        assert!(
            matches!(refused, Err(Problem::CertMismatch)),
            "wrong pin was not rejected: {refused_detail}"
        );

        let cfg = LinkConfig::new(TCP_URL, &pin, "test", "test").unwrap();

        // Product smoke: real ControllerService + DirectHub with Auto on both
        // roles over the TCP 443 transport (relay-only socket, no UDP access).
        // Runs before the timing rounds and before the TCP-only return so it
        // also covers guests without a UDP relay.
        relay_only_auto_smoke(&cfg, &broker).await;

        // Two consecutive runs: reconnect means a fresh host registration and a
        // full screen + input delivery pass over TCP 443 each time.
        let first = run_scenario(&cfg, b'1').await;
        let (video_p50, input_p50) = first.summary("tcp-run-1");
        wait_until("first TCP host closed", || broker.stats().hosts == 0).await;
        let second = run_scenario(&cfg, b'2').await;
        let (video_p50_2, input_p50_2) = second.summary("tcp-run-2");
        wait_until("second TCP host closed", || broker.stats().hosts == 0).await;

        // On guests where the UDP relay is unavailable, opt into checking the
        // TCP rounds against each other and stop before the UDP baseline.
        let tcp_only = std::env::var_os("RETE_TEST_TCP443_ONLY").as_deref()
            == Some(std::ffi::OsStr::new("1"));
        if tcp_only {
            assert_same_bytes("TCP run 2 vs TCP run 1", &second, &first);
            println!(
                "RETE_TCP443 tcp-only tcp1_video_p50_us={video_p50} tcp2_video_p50_us={video_p50_2} tcp1_input_p50_us={input_p50} tcp2_input_p50_us={input_p50_2}"
            );
            accept_task.abort();
            return;
        }

        // The same scenario over the ordinary UDP relay is the baseline.
        let (udp_broker, udp_cfg) = start().await;
        let baseline = run_scenario(&udp_cfg, b'0').await;
        wait_until("UDP host closed", || udp_broker.stats().hosts == 0).await;
        let (base_video_p50, base_input_p50) = baseline.summary("udp-baseline");

        assert_same_bytes("TCP run 1", &first, &baseline);
        assert_same_bytes("TCP run 2", &second, &baseline);

        // Timings are reported above (no hard ratio assertion: loopback
        // scheduling noise makes sub-millisecond comparisons flaky).
        println!(
            "RETE_TCP443 comparison tcp1_video_p50_us={video_p50} tcp2_video_p50_us={video_p50_2} baseline_video_p50_us={base_video_p50} tcp1_input_p50_us={input_p50} tcp2_input_p50_us={input_p50_2} baseline_input_p50_us={base_input_p50}"
        );

        accept_task.abort();
    })
    .await
    .expect("TCP 443 end-to-end test timed out");
}
