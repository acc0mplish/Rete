//! M0-18 real Desktop session-start latency harness (macOS).
//!
//! Frozen scenario (same as the synthetic harness):
//! * fresh delayed QUIC connection per sample (connection/TLS before timing);
//! * one-way UDP relay delay 10 ms (Ping/Pong RTT measured per sample);
//! * latency = controller `establish` start -> first `HostMsg::Hello`;
//! * criterion: after_latency_median - baseline_latency_median <= after_rtt_median.
//!
//! Unlike the synthetic `Platform` harness in airhand-link, this drives the real
//! `Desktop` platform implementation through `serve`. It uses `SessionMode::ViewOnly`
//! so the desktop display enumeration, codec probe, pipeline start, ScreenCaptureKit
//! capture and VideoToolbox encoder path run for real while input injection, privacy
//! curtain and other control-mode side effects stay out of the benchmark. The
//! pre-Hello Desktop code path is identical to a normal Desktop session.
//!
//! Run explicitly:
//! `AIRHAND_BENCH_SAMPLES=100 AIRHAND_BENCH_WARMUP=10 cargo test -p airhand --lib \
//!  host::session::latency_bench::desktop_session_start_latency_bench -- --ignored --nocapture`
//!
//! Environment: `AIRHAND_BENCH_SAMPLES=100`, `AIRHAND_BENCH_WARMUP=10`,
//! `AIRHAND_BENCH_DELAY_MS=10`, `AIRHAND_BENCH_VIDEO_TIMEOUT_MS=5000`,
//! `AIRHAND_BENCH_LABEL=run`, `AIRHAND_BENCH_RAW=<csv path>`. Setting
//! `AIRHAND_BENCH_VIDEO_TIMEOUT_MS=0` skips waiting for a first video frame; the
//! measurement script keeps the default so real capture/encode is verified per sample.

use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::Arc;
use std::time::{Duration, Instant};

use airhand_link::controller::{FromHost, establish};
use airhand_link::host::{Admitted, Gate, Incoming, Senders, serve};
use airhand_link::lanes::Router;
use airhand_link::secure::{Identity, InitiatorParams, controller_intro, initiate};
use airhand_link::tasks::OwnedTask;
use airhand_proto::DIRECT_ALPN;
use airhand_proto::handshake::{PublicKey, SessionMode};
use airhand_proto::session::{
    ByeReason, ControllerDatagram, DeviceActionStatus, HostMsg, Notice, QualitySettings,
};
use airhand_proto::signal::Peer;
use anyhow::{Context, Result, anyhow, bail};
use quinn::crypto::rustls::{QuicClientConfig, QuicServerConfig};
use quinn::{ClientConfig, Endpoint, ServerConfig};
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::crypto::CryptoProvider;
use rustls::pki_types::{CertificateDer, PrivatePkcs8KeyDer, ServerName, UnixTime};
use rustls::server::danger::{ClientCertVerified, ClientCertVerifier};
use rustls::{DigitallySignedStruct, DistinguishedName, SignatureScheme};
use sha2::{Digest, Sha256};
use tokio::sync::watch;
use tokio::time::timeout;

use super::{Desktop, ending};

const SERVER_NAME: &str = "airhand";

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

fn env_usize(name: &str, default: usize) -> usize {
    std::env::var(name)
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(default)
}

fn ms(d: Duration) -> f64 {
    d.as_secs_f64() * 1000.0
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

fn provider() -> Arc<CryptoProvider> {
    Arc::new(rustls::crypto::ring::default_provider())
}

fn fingerprint(der: &[u8]) -> [u8; 32] {
    Sha256::digest(der).into()
}

struct Cert {
    der: CertificateDer<'static>,
    key: PrivatePkcs8KeyDer<'static>,
    fingerprint: [u8; 32],
}

impl Cert {
    fn generate() -> Result<Self> {
        let ck = rcgen::generate_simple_self_signed(vec![SERVER_NAME.to_string()])
            .map_err(|e| anyhow!("cannot generate loopback certificate: {e}"))?;
        let der = ck.cert.der().clone();
        Ok(Self {
            fingerprint: fingerprint(&der),
            der,
            key: PrivatePkcs8KeyDer::from(ck.signing_key.serialize_der()),
        })
    }
}

fn tls13_signature(
    provider: &CryptoProvider,
    message: &[u8],
    cert: &CertificateDer<'_>,
    dss: &DigitallySignedStruct,
) -> Result<HandshakeSignatureValid, rustls::Error> {
    rustls::crypto::verify_tls13_signature(
        message,
        cert,
        dss,
        &provider.signature_verification_algorithms,
    )
}

#[derive(Debug)]
struct Pinned {
    provider: Arc<CryptoProvider>,
    fingerprint: [u8; 32],
}

impl ServerCertVerifier for Pinned {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp_response: &[u8],
        _now: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        if fingerprint(end_entity) == self.fingerprint {
            Ok(ServerCertVerified::assertion())
        } else {
            Err(rustls::Error::General(
                "loopback peer certificate does not match pin".into(),
            ))
        }
    }

    fn verify_tls12_signature(
        &self,
        _: &[u8],
        _: &CertificateDer<'_>,
        _: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        Err(rustls::Error::General("TLS 1.2 is not used".into()))
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        tls13_signature(&self.provider, message, cert, dss)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.provider
            .signature_verification_algorithms
            .supported_schemes()
    }
}

#[derive(Debug)]
struct AnyClient(Arc<CryptoProvider>);

impl ClientCertVerifier for AnyClient {
    fn root_hint_subjects(&self) -> &[DistinguishedName] {
        &[]
    }

    fn verify_client_cert(
        &self,
        _end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _now: UnixTime,
    ) -> Result<ClientCertVerified, rustls::Error> {
        Ok(ClientCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        _: &[u8],
        _: &CertificateDer<'_>,
        _: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        Err(rustls::Error::General("TLS 1.2 is not used".into()))
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        tls13_signature(&self.0, message, cert, dss)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.0.signature_verification_algorithms.supported_schemes()
    }
}

fn server_config(cert: &Cert) -> Result<ServerConfig> {
    let provider = provider();
    let mut tls = rustls::ServerConfig::builder_with_provider(provider.clone())
        .with_protocol_versions(&[&rustls::version::TLS13])?
        .with_client_cert_verifier(Arc::new(AnyClient(provider)))
        .with_single_cert(vec![cert.der.clone()], cert.key.clone_key().into())
        .context("invalid loopback certificate")?;
    tls.alpn_protocols = vec![DIRECT_ALPN.to_vec()];
    tls.max_early_data_size = 0;
    let mut cfg = ServerConfig::with_crypto(Arc::new(QuicServerConfig::try_from(tls)?));
    cfg.transport_config(Arc::new(airhand_link::net::transport_config()));
    Ok(cfg)
}

fn client_config(cert: &Cert, host: [u8; 32]) -> Result<ClientConfig> {
    let provider = provider();
    let mut tls = rustls::ClientConfig::builder_with_provider(provider.clone())
        .with_protocol_versions(&[&rustls::version::TLS13])?
        .dangerous()
        .with_custom_certificate_verifier(Arc::new(Pinned {
            provider,
            fingerprint: host,
        }))
        .with_client_auth_cert(vec![cert.der.clone()], cert.key.clone_key().into())
        .context("invalid loopback client certificate")?;
    tls.alpn_protocols = vec![DIRECT_ALPN.to_vec()];
    let mut cfg = ClientConfig::new(Arc::new(QuicClientConfig::try_from(tls)?));
    cfg.transport_config(Arc::new(airhand_link::net::transport_config()));
    Ok(cfg)
}

/// One loopback QUIC connection pair over a UDP relay that delays each packet by `delay`.
/// No packet loss. Connection/TLS completes before the relay is returned to the caller.
async fn delayed_quic_pair(
    delay: Duration,
) -> Result<(quinn::Connection, quinn::Connection, OwnedTask<()>)> {
    use tokio::net::UdpSocket;
    use tokio::sync::mpsc;

    let (server_cert, client_cert) = (Cert::generate()?, Cert::generate()?);
    let localhost = SocketAddr::from((Ipv4Addr::LOCALHOST, 0));
    let endpoint = |server: Option<ServerConfig>| -> Result<Endpoint> {
        let socket = airhand_link::udp::bind(localhost, false)?;
        Ok(Endpoint::new(
            quinn::EndpointConfig::default(),
            server,
            socket,
            Arc::new(quinn::TokioRuntime),
        )?)
    };
    let server = endpoint(Some(server_config(&server_cert)?))?;
    let server_addr = server.local_addr()?;
    let proxy = Arc::new(UdpSocket::from_std({
        let s = airhand_link::udp::bind(localhost, false)?;
        s.set_nonblocking(true)?;
        s
    })?);
    let proxy_addr = proxy.local_addr()?;

    let queue = move |proxy: Arc<UdpSocket>| {
        let (tx, mut rx) = mpsc::unbounded_channel::<(tokio::time::Instant, Vec<u8>, SocketAddr)>();
        let task = tokio::spawn(async move {
            while let Some((at, packet, to)) = rx.recv().await {
                tokio::time::sleep_until(at + delay).await;
                let _ = proxy.send_to(&packet, to).await;
            }
        });
        (tx, task)
    };
    let relay = {
        let proxy = proxy.clone();
        tokio::spawn(async move {
            let (to_server, up) = queue(proxy.clone());
            let (to_client, down) = queue(proxy.clone());
            let _tasks = (OwnedTask(up), OwnedTask(down));
            let mut client_addr = None;
            let mut buf = vec![0u8; 65536];
            while let Ok((n, from)) = proxy.recv_from(&mut buf).await {
                let now = tokio::time::Instant::now();
                if from == server_addr {
                    if let Some(to) = client_addr {
                        let _ = to_client.send((now, buf[..n].to_vec(), to));
                    }
                    continue;
                }
                client_addr = Some(from);
                let _ = to_server.send((now, buf[..n].to_vec(), server_addr));
            }
        })
    };

    let client = endpoint(None)?;
    let config = client_config(&client_cert, server_cert.fingerprint)?;
    let connecting = client.connect_with(config, proxy_addr, SERVER_NAME)?;
    let (c, s) = tokio::join!(connecting, async {
        server
            .accept()
            .await
            .context("loopback server did not accept")?
            .await
            .context("loopback server handshake failed")
    });
    Ok((c?, s?, OwnedTask(relay)))
}

fn notice_label(n: &Notice) -> String {
    match n {
        Notice::NoDisplays => "NoDisplays".into(),
        Notice::CaptureFailed { detail } => format!("CaptureFailed({detail})"),
        Notice::CaptureRecovered => "CaptureRecovered".into(),
        Notice::AudioFailed { detail } => format!("AudioFailed({detail})"),
        Notice::AudioRecovered => "AudioRecovered".into(),
        Notice::MissingPermissions { screen, input } => {
            format!("MissingPermissions(screen={screen},input={input})")
        }
        Notice::Awdl { active } => format!("Awdl(active={active})"),
        Notice::WindowsToGo => "WindowsToGo".into(),
        other => format!("{other:?}"),
    }
}

struct Sample {
    latency_ms: f64,
    rtt_ms: f64,
    first_video_ms: Option<f64>,
    displays: usize,
    codecs: usize,
    notices: Vec<String>,
}

async fn measure_sample(
    sample_index: usize,
    gate: Arc<KnownGate>,
    host_id: &Identity,
    ctl_id: &Identity,
    delay: Duration,
    video_timeout: Duration,
) -> Result<Sample> {
    let session_id = (sample_index + 1) as u64;
    let (client_conn, host_conn, _relay) = delayed_quic_pair(delay).await?;
    let (client_router, _client_router_task) = Router::start(&client_conn);
    let (host_router, _host_router_task) = Router::start(&host_conn);
    let (kick_tx, _) = watch::channel(ByeReason::Kicked);

    let mut intro = controller_intro(
        "m0-18-desktop-bench",
        "macos",
        QualitySettings::default(),
        false,
        Vec::new(),
        false,
    );
    intro.mode = SessionMode::ViewOnly;
    let (initiator, init) = initiate(InitiatorParams {
        code: 123456,
        me: ctl_id,
        host_key: Some(*host_id.public()),
        pairing: None,
        intro: &intro,
    })?;

    let presence = ending::Slot::default();
    let host_presence = presence.clone();
    let host_gate = gate.clone();
    let host_conn_for_task = host_conn.clone();
    let host_router_for_task = host_router.clone();
    let kick_rx = kick_tx.subscribe();
    let sid = session_id;

    let t0 = Instant::now();
    let mut host_task = tokio::spawn(async move {
        serve(
            Incoming {
                conn: host_conn_for_task,
                router: host_router_for_task,
                session_id: sid,
                init,
                code: 123456,
                peer: Peer {
                    name: "m0-18-controller".into(),
                    ip: IpAddr::V4(Ipv4Addr::LOCALHOST),
                },
                kick: kick_rx,
                direct: None,
                file_limit: None,
            },
            &*host_gate,
            1,
            1,
            |_, _| std::future::ready(DeviceActionStatus::Accepted),
            move |admitted: &Admitted, senders: Senders| {
                Desktop::new(sid, senders, host_presence, admitted.key, admitted.mode)
            },
        )
        .await
    });

    let measured = async {
        let mut link = establish(&client_router, &client_conn, session_id, initiator)
            .await
            .context("controller establish failed")?;
        let mut notices = Vec::new();
        let (latency, displays, codecs) = loop {
            let msg = timeout(Duration::from_secs(10), link.receiver.recv())
                .await
                .context("timed out waiting for HostMsg::Hello")??;
            match msg {
                FromHost::Control(HostMsg::Hello(hello)) => {
                    break (t0.elapsed(), hello.displays.len(), hello.codecs.len());
                }
                FromHost::Control(HostMsg::Notice(Some(n))) => notices.push(notice_label(&n)),
                FromHost::Control(HostMsg::Bye(reason)) => {
                    bail!("host sent Bye before Hello: {reason:?}; notices={notices:?}")
                }
                _ => {}
            }
        };

        let ping_at = Instant::now();
        link.datagrams.send(&ControllerDatagram::Ping { t: 7 });
        let mut pong = None;
        let mut first_video = None;
        let wait_video = !video_timeout.is_zero();
        let deadline = if wait_video {
            ping_at + video_timeout
        } else {
            ping_at + Duration::from_secs(5)
        };
        while pong.is_none() || (wait_video && first_video.is_none()) {
            let now = Instant::now();
            if now >= deadline {
                break;
            }
            let msg = match timeout(deadline - now, link.receiver.recv()).await {
                Ok(r) => r.context("controller receiver failed while waiting for Pong/video")?,
                Err(_) => break,
            };
            match msg {
                FromHost::Pong(_) if pong.is_none() => pong = Some(ping_at.elapsed()),
                FromHost::Video { stream: 0, .. } if first_video.is_none() => {
                    first_video = Some(t0.elapsed())
                }
                FromHost::Control(HostMsg::Notice(Some(n))) => notices.push(notice_label(&n)),
                FromHost::Control(HostMsg::Bye(reason)) => {
                    bail!("host sent Bye before first frame: {reason:?}; notices={notices:?}")
                }
                _ => {}
            }
        }
        let rtt = pong.context("timed out waiting for Pong")?;
        if wait_video && first_video.is_none() {
            bail!(
                "no real Desktop video frame within {video_timeout:?}; displays={displays} codecs={codecs} notices={notices:?}"
            );
        }
        let _ = kick_tx.send(ByeReason::Kicked);
        Ok(Sample {
            latency_ms: ms(latency),
            rtt_ms: ms(rtt),
            first_video_ms: first_video.map(ms),
            displays,
            codecs,
            notices,
        })
    }
    .await;

    // Always tear the host session down, including when measurement failed.
    let _ = kick_tx.send(ByeReason::Kicked);
    let host_result = match timeout(Duration::from_secs(10), &mut host_task).await {
        Ok(joined) => joined.context("host task join failed")?,
        Err(_) => {
            host_task.abort();
            let _ = host_task.await;
            Err(anyhow!("host session did not stop within 10s after kick"))
        }
    };
    presence.end(host_result.is_ok());
    measured
}

#[tokio::test]
#[ignore = "measuring harness; run explicitly with --ignored --nocapture"]
async fn desktop_session_start_latency_bench() -> Result<()> {
    let label = std::env::var("AIRHAND_BENCH_LABEL").unwrap_or_else(|_| "run".into());
    let samples = env_usize("AIRHAND_BENCH_SAMPLES", 100);
    let warmup = env_usize("AIRHAND_BENCH_WARMUP", 10);
    let delay = Duration::from_millis(env_usize("AIRHAND_BENCH_DELAY_MS", 10) as u64);
    let video_timeout =
        Duration::from_millis(env_usize("AIRHAND_BENCH_VIDEO_TIMEOUT_MS", 5000) as u64);

    let host_id = Identity::generate();
    let ctl_id = Identity::generate();
    let gate = Arc::new(KnownGate {
        me: host_id.clone(),
        peer: *ctl_id.public(),
    });

    let permissions = crate::host::macos::permissions();
    let mut latencies = Vec::with_capacity(samples);
    let mut rtts = Vec::with_capacity(samples);
    let mut video_times = Vec::with_capacity(samples);
    let mut sample_meta: Vec<(Option<f64>, usize, usize)> = Vec::with_capacity(samples);
    let mut missing_video = 0usize;
    let mut displays_seen = 0usize;
    let mut codecs_seen = 0usize;
    let mut all_notices = Vec::new();

    for i in 0..warmup + samples {
        let sample = measure_sample(i, gate.clone(), &host_id, &ctl_id, delay, video_timeout)
            .await
            .with_context(|| format!("sample {} of {label} failed", i + 1))?;
        if i >= warmup {
            latencies.push(sample.latency_ms);
            rtts.push(sample.rtt_ms);
            if let Some(v) = sample.first_video_ms {
                video_times.push(v);
            } else {
                missing_video += 1;
            }
            displays_seen = displays_seen.max(sample.displays);
            codecs_seen = codecs_seen.max(sample.codecs);
            sample_meta.push((sample.first_video_ms, sample.displays, sample.codecs));
            all_notices.extend(sample.notices.iter().cloned());
        }
        if let Some(v) = sample.first_video_ms {
            println!(
                "sample={} latency_ms={:.3} rtt_ms={:.3} first_video_ms={:.3} displays={} codecs={}",
                i + 1,
                sample.latency_ms,
                sample.rtt_ms,
                v,
                sample.displays,
                sample.codecs
            );
        } else {
            println!(
                "sample={} latency_ms={:.3} rtt_ms={:.3} first_video_ms=none displays={} codecs={}",
                i + 1,
                sample.latency_ms,
                sample.rtt_ms,
                sample.displays,
                sample.codecs
            );
        }
        for n in &sample.notices {
            println!("notice sample={} {n}", i + 1);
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
        "desktop_session_start_latency label={label} samples={samples} warmup={warmup} delay_ms={} mode=view_only screen_permission={} input_permission={} displays={} codecs={}",
        delay.as_millis(),
        permissions.screen,
        permissions.input,
        displays_seen,
        codecs_seen
    );
    println!("latency_ms median={l_med:.3} p95={l_p95:.3} min={l_min:.3} max={l_max:.3}");
    println!("rtt_ms median={r_med:.3} p95={r_p95:.3}");
    if video_timeout.is_zero() {
        println!("desktop_capture_video skipped=true");
    } else {
        let v_med = if video_times.is_empty() {
            f64::NAN
        } else {
            median(video_times.clone())
        };
        let v_p95 = if video_times.is_empty() {
            f64::NAN
        } else {
            p95(video_times.clone())
        };
        println!(
            "desktop_capture_video samples={} missing={missing_video} median_ms={v_med:.3} p95_ms={v_p95:.3}",
            video_times.len()
        );
    }
    println!("notices_total={}", all_notices.len());

    if let Ok(path) = std::env::var("AIRHAND_BENCH_RAW") {
        use std::fmt::Write as _;
        let mut out = String::from("sample,latency_ms,rtt_ms,first_video_ms,displays,codecs\n");
        for (i, (latency, rtt)) in latencies.iter().zip(&rtts).enumerate() {
            let (video, displays, codecs) = sample_meta[i];
            let video = video
                .map(|v| format!("{v:.6}"))
                .unwrap_or_else(|| "nan".into());
            writeln!(
                out,
                "{},{latency:.6},{rtt:.6},{video},{displays},{codecs}",
                i + 1
            )
            .unwrap();
        }
        std::fs::write(&path, out).expect("write raw desktop latency samples");
        println!("raw={path}");
    }
    Ok(())
}
