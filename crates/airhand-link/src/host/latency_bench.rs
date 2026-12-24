//! M0-18 세션 시작 지연 측정 하네스.
//!
//! 시나리오를 동결한다: 표본마다 프로세스 안의 새 QUIC 연결(연결/TLS 핸드셰이크는 측정 전에 끝냄)에 왕복 지연을
//! 넣은 UDP 중계를 두고, 컨트롤러가 `establish`(핸드셰이크 + Confirm 전송)를 시작하기 직전부터 `HostMsg::Hello`를
//! 받은 시각까지를 "세션 시작 지연"으로 잰다. 각 표본에서 시작 시 지연을 `AIRHAND_BENCH_START_MS`만큼 흉내 내고,
//! 같은 세션에서 Ping/Pong 왕복을 재어 그 표본의 RTT로 쓴다. 워밍업 표본은 집계에서 뺀다.
//!
//! 판정: (이동 후 세션 시작 지연 중앙값) - (이동 전 기준선 중앙값) <= (이동 후 실행에서 잰 RTT 중앙값) 1회분.
//! 이 하네스는 합성 [`Platform`]을 쓰므로 실제 캡처 장치·하드웨어 지연은 맡지 않는다(별도 실장비 측정 필요).
//!
//! 실행(기준선·이동 후를 각각 git revision에서 재현하고 JSON 결과를 남김):
//! `python3 crates/airhand-link/scripts/measure_m0_18_latency.py --base 532e38e --post HEAD`
//!
//! 단일 실행: `AIRHAND_BENCH_LABEL=baseline cargo test -p airhand-link --lib session_start_latency_bench --locked -- --ignored --nocapture`
//!
//! 환경 변수(기본값): `AIRHAND_BENCH_SAMPLES=100`, `AIRHAND_BENCH_WARMUP=10`, `AIRHAND_BENCH_DELAY_MS=10`,
//! `AIRHAND_BENCH_START_MS=5`, `AIRHAND_BENCH_PREWARM_MS=4`; `AIRHAND_BENCH_RAW=<csv path>`이면 표본별 CSV를 쓴다.
//! `START_MS` is the total simulated pre-Hello platform work. `PREWARM_MS` is the pure pre-warm-eligible
//! portion: revisions whose host calls `Platform::prewarm` before Confirm overlap it with the Confirm flight
//! and only pay `START_MS - PREWARM_MS` in `start`; older revisions never call `prewarm` and pay `START_MS`.

use std::net::IpAddr;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use airhand_proto::handshake::PublicKey;
use airhand_proto::session::{
    ByeReason, ControllerDatagram, DeviceActionStatus, HostHello, HostMsg,
    Platform as HostPlatform, QualitySettings,
};
use airhand_proto::signal::Peer;
use tokio::sync::watch;

use crate::controller::{FromHost, establish};
use crate::host::{
    Acks, Admitted, Flows, Gate, Incoming, Platform, Request, Senders, Start, serve,
};
use crate::lanes::Router;
use crate::secure::{Identity, InitiatorParams, controller_intro, initiate};

struct KnownGate {
    me: Identity,
    peer: PublicKey,
}

impl Gate for KnownGate {
    fn identity(&self) -> Identity {
        self.me.clone()
    }

    fn is_known(&self, key: &PublicKey) -> bool {
        *key == self.peer
    }
}

struct Fake {
    out: crate::host::Outbox,
    /// Total simulated pre-Hello platform work: pure pre-warm plus post-Confirm start work.
    start: Duration,
    /// Portion of `start` that is pure pre-warm-eligible computation (codec/display/identity lookup).
    prewarm: Duration,
    /// Set when the host calls `Platform::prewarm` before Confirm (old revisions never call it).
    prewarmed: Arc<AtomicBool>,
}

impl Platform for Fake {
    type Event = ();

    fn acks(&self) -> Arc<dyn Acks> {
        Arc::new(Flows::default())
    }

    async fn prewarm(&mut self, _admitted: &Admitted) {
        if !self.prewarm.is_zero() {
            tokio::time::sleep(self.prewarm).await;
        }
        self.prewarmed.store(true, Ordering::SeqCst);
    }

    async fn start(&mut self, _start: Start) -> anyhow::Result<()> {
        let wait = if self.prewarmed.load(Ordering::SeqCst) {
            self.start.saturating_sub(self.prewarm)
        } else {
            self.start
        };
        if !wait.is_zero() {
            tokio::time::sleep(wait).await;
        }
        self.out.send(&HostMsg::Hello(HostHello {
            hostname: "bench".into(),
            os: "test".into(),
            version: env!("CARGO_PKG_VERSION").into(),
            displays: Vec::new(),
            current_display: 0,
            codecs: Vec::new(),
            platform: HostPlatform::Linux,
            touch: false,
            actions: Vec::new(),
            shown: Vec::new(),
            streams: 1,
        }))?;
        Ok(())
    }

    async fn request(&mut self, _req: Request) -> anyhow::Result<()> {
        Ok(())
    }

    async fn next_event(&mut self) {
        std::future::pending::<()>().await
    }

    async fn event(&mut self, _event: ()) -> anyhow::Result<Option<ByeReason>> {
        Ok(None)
    }

    async fn stop(self) {}
}

fn env_usize(name: &str, default: usize) -> usize {
    std::env::var(name)
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(default)
}

fn median(mut v: Vec<f64>) -> f64 {
    v.sort_by(|a, b| a.partial_cmp(b).unwrap());
    let n = v.len();
    if n % 2 == 1 {
        v[n / 2]
    } else {
        (v[n / 2 - 1] + v[n / 2]) / 2.0
    }
}

fn p95(mut v: Vec<f64>) -> f64 {
    v.sort_by(|a, b| a.partial_cmp(b).unwrap());
    v[(v.len() * 95 / 100).min(v.len() - 1)]
}

fn ms(d: Duration) -> f64 {
    d.as_secs_f64() * 1000.0
}

#[tokio::test]
#[ignore = "measuring harness; run explicitly with --ignored --nocapture"]
async fn session_start_latency_bench() {
    let label = std::env::var("AIRHAND_BENCH_LABEL").unwrap_or_else(|_| "run".into());
    let samples = env_usize("AIRHAND_BENCH_SAMPLES", 100);
    let warmup = env_usize("AIRHAND_BENCH_WARMUP", 10);
    let delay = Duration::from_millis(env_usize("AIRHAND_BENCH_DELAY_MS", 10) as u64);
    let start_delay = Duration::from_millis(env_usize("AIRHAND_BENCH_START_MS", 5) as u64);
    let prewarm_delay = Duration::from_millis(env_usize("AIRHAND_BENCH_PREWARM_MS", 4) as u64);

    let host_id = Identity::generate();
    let ctl_id = Identity::generate();
    let gate = Arc::new(KnownGate {
        me: host_id.clone(),
        peer: *ctl_id.public(),
    });

    let mut latencies = Vec::with_capacity(samples);
    let mut rtts = Vec::with_capacity(samples);
    for i in 0..warmup + samples {
        // Each sample uses a fresh QUIC connection; connection/TLS handshake finishes before measuring the sample.
        let (client_conn, host_conn, _relay) = crate::tests::lossy_quic_pair(0.0, delay).await;
        let (client_router, _client_router_task) = Router::start(&client_conn);
        let (host_router, _host_router_task) = Router::start(&host_conn);
        let (kick_tx, _) = watch::channel(ByeReason::Kicked);
        let session_id = (i + 1) as u64;
        let intro = controller_intro(
            "bench",
            "test",
            QualitySettings::default(),
            false,
            Vec::new(),
            false,
        );
        let (initiator, init) = initiate(InitiatorParams {
            code: 123456,
            me: &ctl_id,
            host_key: Some(*host_id.public()),
            pairing: None,
            intro: &intro,
        })
        .unwrap();
        let gate_task = gate.clone();
        let conn = host_conn.clone();
        let router = host_router.clone();
        let kick = kick_tx.subscribe();
        let sid = session_id;
        let prewarmed = Arc::new(AtomicBool::new(false));
        // Timing starts before the controller initiates the session: the host must not run handshake/platform start before timing begins.
        let t0 = Instant::now();
        let host_task = tokio::spawn(async move {
            serve(
                Incoming {
                    conn,
                    router,
                    session_id: sid,
                    init,
                    code: 123456,
                    peer: Peer {
                        name: "ctl".into(),
                        ip: "127.0.0.1".parse::<IpAddr>().unwrap(),
                    },
                    kick,
                    direct: None,
                    file_limit: None,
                },
                &*gate_task,
                1,
                1,
                |_, _| std::future::ready(DeviceActionStatus::Accepted),
                move |_, senders: Senders| Fake {
                    out: senders.out,
                    start: start_delay,
                    prewarm: prewarm_delay,
                    prewarmed: prewarmed.clone(),
                },
            )
            .await
        });
        let mut link = establish(&client_router, &client_conn, session_id, initiator)
            .await
            .unwrap();
        loop {
            match link.receiver.recv().await.unwrap() {
                FromHost::Control(HostMsg::Hello(_)) => break,
                _ => {}
            }
        }
        let latency = t0.elapsed();

        let ping_at = Instant::now();
        link.datagrams.send(&ControllerDatagram::Ping { t: 7 });
        loop {
            match link.receiver.recv().await.unwrap() {
                FromHost::Pong(_) => break,
                _ => {}
            }
        }
        let rtt = ping_at.elapsed();

        drop(link);
        host_task.abort();
        let _ = host_task.await;

        if i >= warmup {
            latencies.push(ms(latency));
            rtts.push(ms(rtt));
        }
    }

    let l_med = median(latencies.clone());
    let l_p95 = p95(latencies.clone());
    let l_min = latencies.clone().into_iter().fold(f64::INFINITY, f64::min);
    let l_max = latencies
        .clone()
        .into_iter()
        .fold(f64::NEG_INFINITY, f64::max);
    let r_med = median(rtts.clone());
    let r_p95 = p95(rtts.clone());
    println!(
        "session_start_latency label={label} samples={samples} warmup={warmup} delay_ms={} start_ms={} prewarm_ms={}",
        delay.as_millis(),
        start_delay.as_millis(),
        prewarm_delay.as_millis()
    );
    println!("latency_ms median={l_med:.3} p95={l_p95:.3} min={l_min:.3} max={l_max:.3}");
    println!("rtt_ms median={r_med:.3} p95={r_p95:.3}");
    if let Ok(path) = std::env::var("AIRHAND_BENCH_RAW") {
        use std::fmt::Write as _;
        let mut out = String::from("sample,latency_ms,rtt_ms\n");
        for (i, (latency, rtt)) in latencies.iter().zip(&rtts).enumerate() {
            writeln!(out, "{},{latency:.6},{rtt:.6}", i + 1).unwrap();
        }
        std::fs::write(&path, out).expect("write raw latency samples");
        println!("raw={path}");
    }
}
