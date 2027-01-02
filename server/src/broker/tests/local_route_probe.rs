//! Dedicated-process loopback transport probe (synthetic QA, no real devices).
//!
//! Each test drives small deterministic synthetic video frames through the real
//! in-process server, `ControllerService` and `HostStreams` using the same
//! authenticated handshake as production. Everything stays on 127.0.0.1 via the
//! test-only `rete_link::direct::local_trial` guard installed right after the
//! server starts and before the host registers.
//!
//! Every delivered frame is tied by `(stream, seq)` to the true per-frame path
//! flag emitted by the validated video receive branch (`SessionUi::probe_video`).
//! The probe requires the requested route (PreferDirect or RelayOnly) to be
//! stable for at least 16 contiguous warmup frames and then measures exactly
//! 100 timed frames. Artifact rows are transport timing only: synthetic frames,
//! no capture, rendering, user input, real devices or WAN.

use super::*;
use rete_link::Problem;
use rete_link::controller::{ConnectOptions, ControllerService, Frontend, SessionEvent, SessionUi};
use rete_link::direct::local_trial;
use rete_link::host::{DirectHub, HostLink, HostStreams, Router};
use rete_link::secure::Identity;
use rete_proto::handshake::RoutePolicy;
use rete_proto::media::{self, VideoHeader};
use rete_proto::session::Codec;
use rete_proto::signal::ServerMsg;
use std::collections::VecDeque;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::watch;
use tokio::time::timeout;

/// Consecutive frames on the requested path required before measurement begins.
const WARMUP_FRAMES: usize = 16;
/// Timed frames emitted as artifact rows.
const MEASURED_FRAMES: usize = 100;
/// Synthetic frame cadence (20 ms). No capture or encoder is involved.
const FRAME_INTERVAL: Duration = Duration::from_millis(20);
/// Hard bound on synthetic frames emitted by one probe.
const MAX_FRAMES: u32 = 320;
/// Bound on session establishment.
const SETUP_DEADLINE: Duration = Duration::from_secs(20);
/// Bound on warmup plus timed measurement.
const RUN_DEADLINE: Duration = Duration::from_secs(20);
/// Bound on closing the session and joining spawned tasks.
const CLEANUP_DEADLINE: Duration = Duration::from_secs(8);
/// Bound on waiting for the controller to report the session closed.
const CLOSE_NOTICE_DEADLINE: Duration = Duration::from_secs(3);
/// At most this many sent-but-not-yet-delivered frame records are retained.
const PENDING_SENT_CAP: usize = 64;
/// Fixed deterministic synthetic payload bytes (never produced from a device).
const SYNTHETIC_PAYLOAD: [u8; 192] = [0x5a; 192];

#[derive(Clone, Copy)]
enum ProbeMode {
    Direct,
    Relay,
}

impl ProbeMode {
    fn label(self) -> &'static str {
        match self {
            ProbeMode::Direct => "direct",
            ProbeMode::Relay => "relay",
        }
    }

    fn policy(self) -> RoutePolicy {
        match self {
            ProbeMode::Direct => RoutePolicy::PreferDirect,
            ProbeMode::Relay => RoutePolicy::RelayOnly,
        }
    }

    fn expected_direct(self) -> bool {
        matches!(self, ProbeMode::Direct)
    }
}

struct ProbeRow {
    seq: u32,
    stream: u8,
    direct: bool,
    sent_us: u64,
    arrival_us: u64,
    payload_bytes: usize,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Phase {
    Warmup,
    Measuring,
    Complete,
}

/// Bounded probe state shared by the synthetic host pump and the fixture UI.
struct ProbeState {
    expected_direct: bool,
    policy: RoutePolicy,
    phase: Phase,
    /// The requested path has been observed at least once (direct warmup).
    seen_expected: bool,
    warmup_streak: usize,
    measured: usize,
    last_seq: u32,
    last_sent_us: u64,
    last_arrival_us: u64,
    /// Marker for the single frame currently in flight in the receive branch.
    pending_marker: Option<(u8, u32, bool)>,
    /// Sent timestamps for frames not yet delivered to `packet`.
    sent: VecDeque<(u32, u64)>,
    rows: Vec<ProbeRow>,
    failure: Option<String>,
    closed: bool,
}

impl ProbeState {
    fn new(expected_direct: bool, policy: RoutePolicy) -> Self {
        Self {
            expected_direct,
            policy,
            phase: Phase::Warmup,
            seen_expected: false,
            warmup_streak: 0,
            measured: 0,
            last_seq: 0,
            last_sent_us: 0,
            last_arrival_us: 0,
            pending_marker: None,
            sent: VecDeque::with_capacity(PENDING_SENT_CAP),
            rows: Vec::with_capacity(MEASURED_FRAMES),
            failure: None,
            closed: false,
        }
    }

    fn fail(&mut self, msg: impl Into<String>) {
        if self.failure.is_none() {
            self.failure = Some(msg.into());
        }
    }

    /// Validate a delivered frame against its marker and the bounded sent
    /// record, update the probe phase, and return `(stream, seq)` for ACK.
    fn on_packet(&mut self, packet: &[u8], arrival_us: u64) -> Result<(u8, u32), String> {
        let header = VideoHeader::decode(packet)
            .ok_or_else(|| "malformed video packet header".to_string())?;
        if header.stream != 0 || header.seq == 0 {
            return Err(format!(
                "malformed video header: stream {}, seq {}",
                header.stream, header.seq
            ));
        }
        let Some(payload) = media::payload(packet) else {
            return Err(format!(
                "missing video payload for stream {} seq {}",
                header.stream, header.seq
            ));
        };
        if payload != &SYNTHETIC_PAYLOAD[..] {
            return Err(format!(
                "synthetic payload mismatch for stream {} seq {}: {} bytes",
                header.stream,
                header.seq,
                payload.len()
            ));
        }
        let Some((marker_stream, marker_seq, direct)) = self.pending_marker.take() else {
            return Err(format!(
                "missing marker for stream {} seq {}",
                header.stream, header.seq
            ));
        };
        if marker_stream != header.stream || marker_seq != header.seq {
            return Err(format!(
                "marker mismatch: ({marker_stream},{marker_seq}) for packet ({},{})",
                header.stream, header.seq
            ));
        }
        let Some((sent_seq, sent_us)) = self.sent.pop_front() else {
            return Err(format!("missing sent record for seq {}", header.seq));
        };
        if sent_seq != header.seq {
            return Err(format!(
                "sent record mismatch: record seq {sent_seq} for packet seq {}",
                header.seq
            ));
        }
        if header.seq <= self.last_seq {
            return Err(format!(
                "duplicate or nonmonotone seq {} after {}",
                header.seq, self.last_seq
            ));
        }
        if header.seq != self.last_seq + 1 {
            return Err(format!(
                "non-contiguous seq {} after {}",
                header.seq, self.last_seq
            ));
        }
        if sent_us <= self.last_sent_us {
            return Err("sent timestamps are not increasing".to_string());
        }
        if arrival_us <= self.last_arrival_us {
            return Err("arrival timestamps are not increasing".to_string());
        }
        if arrival_us < sent_us {
            return Err(format!(
                "arrival before send for seq {}: {arrival_us} < {sent_us}",
                header.seq
            ));
        }
        self.last_seq = header.seq;
        self.last_sent_us = sent_us;
        self.last_arrival_us = arrival_us;
        match self.phase {
            Phase::Warmup => {
                if direct == self.expected_direct {
                    self.seen_expected = true;
                    self.warmup_streak += 1;
                    if self.warmup_streak >= WARMUP_FRAMES {
                        self.phase = Phase::Measuring;
                    }
                } else if self.expected_direct && !self.seen_expected {
                    // Direct hasn't taken over yet: frames before warmup may be on relay.
                } else {
                    return Err(format!(
                        "path mismatch during warmup at seq {}: direct={direct}, expected={}",
                        header.seq, self.expected_direct
                    ));
                }
            }
            Phase::Measuring => {
                if direct != self.expected_direct {
                    return Err(format!(
                        "path mismatch on measured frame {}: direct={direct}, expected={}",
                        header.seq, self.expected_direct
                    ));
                }
                if self.measured >= MEASURED_FRAMES {
                    return Err("measured frame overflow".to_string());
                }
                self.rows.push(ProbeRow {
                    seq: header.seq,
                    stream: header.stream,
                    direct,
                    sent_us,
                    arrival_us,
                    payload_bytes: payload.len(),
                });
                self.measured += 1;
                if self.measured == MEASURED_FRAMES {
                    self.phase = Phase::Complete;
                }
            }
            Phase::Complete => {
                // Trailing frames are still validated but are not measured.
            }
        }
        Ok((header.stream, header.seq))
    }
}

struct ProbeUi {
    svc: Mutex<Option<Arc<ControllerService>>>,
    sid: AtomicU32,
    origin: Instant,
    state: Mutex<ProbeState>,
    tick: watch::Sender<u64>,
}

impl ProbeUi {
    fn wake(&self) {
        self.tick.send_modify(|n| *n = n.wrapping_add(1));
    }

    fn record_sent(&self, seq: u32, sent_us: u64) -> bool {
        let mut s = self.state.lock().unwrap();
        if s.failure.is_some() {
            return false;
        }
        if s.sent.len() >= PENDING_SENT_CAP {
            s.fail("bounded sent-frame queue overflow");
            drop(s);
            self.wake();
            return false;
        }
        s.sent.push_back((seq, sent_us));
        true
    }

    fn fail_pump(&self, msg: &'static str) {
        let mut s = self.state.lock().unwrap();
        if s.phase != Phase::Complete {
            s.fail(msg);
        }
        drop(s);
        self.wake();
    }

    /// Drop this UI's service reference so `ControllerService` can be torn down.
    fn release_service(&self) {
        *self.svc.lock().unwrap() = None;
    }
}

impl SessionUi for ProbeUi {
    fn probe_video(&self, stream: u8, seq: u32, direct: bool) {
        {
            let mut s = self.state.lock().unwrap();
            if s.failure.is_none() {
                if let Some(prev) = s.pending_marker {
                    s.fail(format!(
                        "marker for ({},{}) was not delivered before marker ({stream},{seq})",
                        prev.0, prev.1
                    ));
                } else if stream != 0 {
                    s.fail(format!("unexpected video stream {stream}"));
                } else {
                    s.pending_marker = Some((stream, seq, direct));
                }
            }
        }
        self.wake();
    }

    fn packet(&self, packet: Vec<u8>) -> Result<(), UiClosed> {
        let arrival_us = u64::try_from(self.origin.elapsed().as_micros()).unwrap_or(u64::MAX);
        let mut ack = None;
        {
            let mut s = self.state.lock().unwrap();
            if s.failure.is_none() {
                match s.on_packet(&packet, arrival_us) {
                    Ok(pair) => ack = Some(pair),
                    Err(msg) => s.fail(msg),
                }
            }
        }
        if let Some((stream, seq)) = ack {
            let svc = self.svc.lock().unwrap().clone();
            match svc {
                Some(svc) => {
                    let sid = self.sid.load(Ordering::SeqCst);
                    if sid == 0 || svc.ack(sid, stream, seq).is_err() {
                        let mut s = self.state.lock().unwrap();
                        if s.phase != Phase::Complete {
                            s.fail("video acknowledgement failed");
                        }
                    }
                }
                None => {
                    let mut s = self.state.lock().unwrap();
                    if s.phase != Phase::Complete {
                        s.fail("acknowledgement attempted without a service");
                    }
                }
            }
        }
        self.wake();
        Ok(())
    }

    fn event(&self, event: SessionEvent) -> Result<(), UiClosed> {
        {
            let mut s = self.state.lock().unwrap();
            if s.failure.is_none() {
                match event {
                    SessionEvent::Stats { route, .. } => {
                        let want_round = if s.expected_direct { 1 } else { 0 };
                        if route.round > want_round
                            || (s.phase == Phase::Measuring && route.round != want_round)
                        {
                            s.fail(format!(
                                "new route negotiation observed: round {} (expected {want_round})",
                                route.round
                            ));
                        } else if s.phase == Phase::Measuring && route.policy != s.policy {
                            s.fail("route policy changed midrun");
                        }
                    }
                    SessionEvent::Closed { .. } => {
                        s.closed = true;
                        if s.phase == Phase::Measuring {
                            s.fail("session closed during the measured window");
                        }
                    }
                    _ => {}
                }
            } else if matches!(event, SessionEvent::Closed { .. }) {
                s.closed = true;
            }
        }
        self.wake();
        Ok(())
    }
}

async fn run_local_probe(mode: ProbeMode) {
    let label = mode.label();
    let expected_direct = mode.expected_direct();
    let policy = mode.policy();

    let (broker, cfg) = timeout(SETUP_DEADLINE, start())
        .await
        .expect("local probe: server start timed out");
    let relay: SocketAddr = cfg.server.parse().expect("local probe: relay address");
    assert_eq!(
        relay.ip(),
        IpAddr::V4(Ipv4Addr::LOCALHOST),
        "local probe requires a 127.0.0.1 relay"
    );
    // Install immediately after start() and before register(): every client
    // socket bound afterwards is confined to loopback endpoints.
    let trial = local_trial::install(relay).expect("local probe: install loopback trial");

    let setup = async {
        let (mut host, id) = register(&cfg, None).await;
        let (hub, hub_task) = DirectHub::start(&host.endpoint, &host.punch, &host.conn)
            .expect("local probe: direct hub start");
        let (router, router_task) = Router::start(&host.conn);
        let gate = KnownGate(Identity::generate());
        let svc = Arc::new(ControllerService::start(
            Arc::new(cfg.clone()),
            tokio::runtime::Handle::current(),
            Arc::new(|_| {}),
            Arc::new(|_| {}),
            Identity::generate(),
        ));
        let origin = Instant::now();
        let (tick_tx, tick_rx) = watch::channel(0u64);
        let ui = Arc::new(ProbeUi {
            svc: Mutex::new(Some(svc.clone())),
            sid: AtomicU32::new(0),
            origin,
            state: Mutex::new(ProbeState::new(expected_direct, policy)),
            tick: tick_tx,
        });
        let ui_dyn: Arc<dyn SessionUi> = ui.clone();
        let code = id.code.to_string();
        let connecting = async {
            loop {
                match svc
                    .connect(
                        &code,
                        ConnectOptions {
                            route: policy,
                            ..Default::default()
                        },
                        ui_dyn.clone(),
                        Frontend::Browser,
                    )
                    .await
                {
                    Err(Problem::NotConnected) => {
                        tokio::time::sleep(Duration::from_millis(20)).await;
                    }
                    result => return result.expect("local probe: controller connect failed"),
                }
            }
        };
        let accepting = async {
            let msg = next(&mut host).await;
            let ServerMsg::Incoming { observed, .. } = msg else {
                panic!("local probe: expected Incoming from server");
            };
            let (mut inc, kick) = incoming(&host, &router, id.code, msg);
            inc.direct = Some(HostLink {
                hub: hub.clone(),
                observed,
            });
            let (io, _admitted) = HostStreams::open(&inc, 4, 16, &gate)
                .await
                .expect("local probe: host streams open failed");
            (inc.session_id, io, kick)
        };
        let (info, (session_id, io, kick)) = tokio::join!(connecting, accepting);
        ui.sid.store(info.sid, Ordering::SeqCst);
        let sid = info.sid;
        (
            host, hub, hub_task, router_task, svc, ui, tick_rx, origin, sid, session_id, io, kick,
        )
    };
    let (
        host,
        _hub,
        mut hub_task,
        mut router_task,
        svc,
        ui,
        mut tick_rx,
        origin,
        sid,
        session_id,
        mut io,
        _kick,
    ) = timeout(SETUP_DEADLINE, setup)
        .await
        .expect("local probe: setup timed out");

    // Wait for the controller's real confirmation before starting the session
    // or sending any media, and only after the connect/open join has finished so
    // a controller setup that needs it cannot deadlock the join.
    timeout(SETUP_DEADLINE, io.incoming.confirmation())
        .await
        .expect("local probe: host confirmation timed out")
        .expect("local probe: host confirmation failed");
    io.incoming.confirmed();

    let started = io.started();
    started.notify_one();

    let initial_peers = trial.peer_count();
    let mut errors: Vec<String> = Vec::new();
    if initial_peers < 2 {
        errors.push(format!(
            "loopback trial registered only {initial_peers} endpoints"
        ));
    }

    let stop = Arc::new(AtomicBool::new(false));
    let pump = {
        let stop = stop.clone();
        let ui = ui.clone();
        tokio::spawn(async move {
            let mut seq = 0u32;
            let mut tick = tokio::time::interval(FRAME_INTERVAL);
            tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                if stop.load(Ordering::SeqCst) {
                    break;
                }
                tick.tick().await;
                if stop.load(Ordering::SeqCst) {
                    break;
                }
                seq += 1;
                if seq > MAX_FRAMES {
                    ui.fail_pump("frame budget exhausted before 100 measured frames");
                    break;
                }
                let header = VideoHeader {
                    seq,
                    stream: 0,
                    key: seq == 1 || seq % 30 == 0,
                    codec: Codec::H264,
                    width: 8,
                    height: 8,
                    capture_us: 0,
                    reference: None,
                }
                .encode();
                let packet = media::frame(&header, &[&SYNTHETIC_PAYLOAD]);
                let sent_us = u64::try_from(origin.elapsed().as_micros()).unwrap_or(u64::MAX);
                if !ui.record_sent(seq, sent_us) {
                    break;
                }
                if io.video[0].send(packet.into()).await.is_err() {
                    ui.fail_pump("host video queue closed");
                    break;
                }
            }
            io.close(session_id, Ok(()))
                .await
                .map_err(|_| "host session close failed".to_string())
        })
    };

    let run = async {
        loop {
            {
                let s = ui.state.lock().unwrap();
                if let Some(failure) = &s.failure {
                    return Err(failure.clone());
                }
                if s.phase == Phase::Complete {
                    return Ok(());
                }
            }
            let peers = trial.peer_count();
            if peers != initial_peers {
                return Err(format!(
                    "loopback endpoint count changed midrun: {peers} != {initial_peers}"
                ));
            }
            let rejected = trial.rejected();
            if rejected != 0 {
                return Err(format!("loopback trial rejected {rejected} datagrams"));
            }
            tokio::select! {
                changed = tick_rx.changed() => {
                    if changed.is_err() {
                        return Err("probe state channel closed".to_string());
                    }
                }
                _ = tokio::time::sleep(Duration::from_millis(20)) => {}
            }
        }
    };
    let outcome = match timeout(RUN_DEADLINE, run).await {
        Ok(result) => result,
        Err(_) => Err("probe run deadline exceeded".to_string()),
    };
    let final_rejected = trial.rejected();
    let final_peers = trial.peer_count();

    // Bounded cleanup: stop the synthetic pump, which explicitly closes the
    // host session, then wait briefly for the controller to see it close.
    stop.store(true, Ordering::SeqCst);
    let mut pump_result: Result<(), String> = Ok(());
    let mut pump = pump;
    match timeout(CLEANUP_DEADLINE, &mut pump).await {
        Ok(Ok(Ok(()))) => {}
        Ok(Ok(Err(msg))) => pump_result = Err(msg),
        Ok(Err(_)) => pump_result = Err("host pump task failed".to_string()),
        Err(_) => {
            pump.abort();
            let _ = timeout(Duration::from_secs(2), &mut pump).await;
            pump_result = Err("host pump cleanup timed out".to_string());
        }
    }
    let _ = timeout(CLOSE_NOTICE_DEADLINE, async {
        loop {
            if ui.state.lock().unwrap().closed {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await;

    let (state_failure, complete, measured, pending_sent, pending_marker, closed, rows) = {
        let mut s = ui.state.lock().unwrap();
        (
            s.failure.clone(),
            s.phase == Phase::Complete,
            s.measured,
            s.sent.len(),
            s.pending_marker.is_some(),
            s.closed,
            std::mem::take(&mut s.rows),
        )
    };

    // Stop the controller service and our host-side tasks explicitly. The host
    // session was already closed above; only force a controller disconnect if
    // the controller has not observed that close.
    ui.release_service();
    if !closed {
        svc.disconnect(sid);
        drop(svc);
        // `disconnect` defers its session abort by 150 ms; let that bounded task finish.
        tokio::time::sleep(Duration::from_millis(300)).await;
    } else {
        drop(svc);
    }
    hub_task.0.abort();
    let _ = timeout(Duration::from_secs(1), &mut hub_task.0).await;
    router_task.0.abort();
    let _ = timeout(Duration::from_secs(1), &mut router_task.0).await;
    drop(hub_task);
    drop(router_task);
    drop(_hub);
    drop(_kick);
    drop(host);

    if let Err(e) = outcome {
        errors.push(e);
    }
    if let Err(e) = pump_result {
        errors.push(e);
    }
    if let Some(e) = state_failure {
        errors.push(e);
    }
    if !complete || measured != MEASURED_FRAMES {
        errors.push(format!(
            "probe incomplete: {measured}/{MEASURED_FRAMES} measured frames"
        ));
    }
    if pending_sent != 0 {
        errors.push(format!("{pending_sent} sent frames were never delivered"));
    }
    if pending_marker {
        errors.push("final video marker was never matched to a packet".to_string());
    }
    if rows.len() != MEASURED_FRAMES {
        errors.push(format!(
            "artifact row count {} != {MEASURED_FRAMES}",
            rows.len()
        ));
    }
    if !closed {
        errors.push("controller session did not report Closed after host close".to_string());
    }
    if final_rejected != 0 {
        errors.push(format!("loopback trial rejected {final_rejected} datagrams"));
    }
    if final_peers != initial_peers {
        errors.push(format!(
            "loopback endpoint count changed: final {final_peers}, initial {initial_peers}"
        ));
    }
    drop(trial);
    drop(broker);

    if errors.is_empty() {
        println!(
            "TRANSPORT_ONLY loopback synthetic video packet timing; no rendering, user input, or WAN"
        );
        for row in &rows {
            println!(
                "PROBE,{},{},{},{},{},{},{}",
                label,
                row.seq,
                row.stream,
                u8::from(row.direct),
                row.sent_us,
                row.arrival_us,
                row.payload_bytes
            );
        }
    } else {
        panic!("local {label} probe failed: {}", errors.join("; "));
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "dedicated-process loopback transport probe; run in its own process"]
async fn local_direct_probe() {
    run_local_probe(ProbeMode::Direct).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "dedicated-process loopback transport probe; run in its own process"]
async fn local_relay_probe() {
    run_local_probe(ProbeMode::Relay).await;
}
