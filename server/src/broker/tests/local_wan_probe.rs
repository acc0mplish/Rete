//! Dedicated-process loopback WAN transport probe (synthetic QA, no real devices).
//!
//! One ignored test drives 120 synthetic H.264 Annex-B frames supplied on stdin
//! through the real in-process broker, `ControllerService` and `HostStreams`
//! after a 16-frame path pre-roll on a dedicated 127.0.0.1 loopback endpoint.
//! The test-only `local_trial` guard confines endpoints to loopback and the
//! test-only `local_delay` shaper applies the requested WAN profile once the
//! authenticated session is warm. Every delivered frame is verified byte for
//! byte against the submitted payload before it is acknowledged and reported.

use super::*;
use quinn::Runtime as _;
use rete_link::Problem;
use rete_link::controller::{
    ConnectOptions, ControllerService, Frontend, SessionEvent, SessionUi, UiClosed,
};
use rete_link::direct::{local_delay, local_trial};
use rete_link::host::{DirectHub, Gate, HostLink, HostStreams, Router};
use rete_link::secure::{Admission, Identity};
use rete_proto::handshake::{PublicKey, RoutePolicy};
use rete_proto::media::{self, VideoHeader};
use rete_proto::session::Codec;
use rete_proto::signal::ServerMsg;
use std::collections::VecDeque;
use std::io::{Read, Write};
use std::net::Ipv4Addr;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::{mpsc, watch};
use tokio::task::JoinSet;
use tokio::time::timeout;

/// Consecutive frames on the requested path required before measurement.
const PRE_ROLL_FRAMES: usize = 16;
/// Synthetic pre-roll cadence (20 ms); no capture or encoder is involved.
const PRE_ROLL_INTERVAL: Duration = Duration::from_millis(20);
/// Synthetic H.264 data cadence (50 ms = 20 fps).
const DATA_FRAME_INTERVAL: Duration = Duration::from_millis(50);
/// Frames supplied on stdin: 20 WAN warmup frames plus 100 measured frames.
const TOTAL_FRAMES: u32 = 120;
/// Leading frames under WAN conditions excluded from the measured window.
const WARMUP_FRAMES: u32 = 20;
/// Timed frames counted in the final window.
const MEASURED_FRAMES: usize = 100;
/// Hard bound on pre-roll frames before the path is considered unstable.
const MAX_PRE_ROLL_FRAMES: u32 = 200;
/// Maximum accepted raw frame payload length.
const MAX_FRAME_BYTES: u32 = 1_048_576;
/// At most this many sent-but-not-yet-delivered records are retained.
const PENDING_SENT_CAP: usize = 320;
/// Bounded stdin record channel (at most this many frames buffered).
const STDIN_CHANNEL_CAP: usize = 4;
/// Bounded queue between probe code and the dedicated stdout writer thread.
const OUTPUT_CHANNEL_CAP: usize = 256;
/// Bound on flushing queued output lines before exit.
const OUTPUT_DEADLINE: Duration = Duration::from_secs(2);
/// Bound on broker setup and authenticated session establishment.
const SETUP_DEADLINE: Duration = Duration::from_secs(20);
/// Bound on pre-roll path stabilization and flushing before shaping begins.
const PRE_ROLL_DEADLINE: Duration = Duration::from_secs(20);
/// Progress deadline for reading and delivering the 120 stdin frames.
const DATA_DEADLINE: Duration = Duration::from_secs(60);
/// Bound on closing the session and joining spawned tasks.
const CLEANUP_DEADLINE: Duration = Duration::from_secs(8);
/// Bound on draining broker connection tasks after the orderly stop signal.
const BROKER_DRAIN_DEADLINE: Duration = Duration::from_millis(700);
/// Bound on joining broker connection tasks after aborting them.
const BROKER_ABORT_DEADLINE: Duration = Duration::from_millis(150);
/// Bound on waiting for the controller to report the session closed.
const CLOSE_NOTICE_DEADLINE: Duration = Duration::from_secs(3);
/// Fixed deterministic pre-roll payload bytes (never produced from a device).
const PRE_ROLL_PAYLOAD: [u8; 192] = [0x5a; 192];

#[derive(Clone, Copy)]
enum ProbeMode {
    Direct,
    Relay,
}

impl ProbeMode {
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

/// Test-only gate that admits exactly the run's generated synthetic controller.
struct LocalGate {
    host: Identity,
    controller: PublicKey,
}

impl Gate for LocalGate {
    fn identity(&self) -> Identity {
        self.host.clone()
    }

    fn is_known(&self, key: &PublicKey) -> bool {
        key == &self.controller
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Phase {
    PreRoll,
    Data,
    Complete,
}

struct SentRecord {
    seq: u32,
    sent_us: u64,
    key: bool,
    data_index: Option<u32>,
    payload: Option<Vec<u8>>,
}

struct Validated {
    stream: u8,
    seq: u32,
    line: Option<String>,
}

struct InputFrame {
    index: u32,
    key: bool,
    payload: Vec<u8>,
}

struct StdinHarness {
    handle: Option<std::thread::JoinHandle<()>>,
    done: std::sync::mpsc::Receiver<Result<(), String>>,
}

impl StdinHarness {
    /// Wait a bounded time for the reader thread. Only join once its explicit
    /// completion signal arrived; a stalled stdin pipe is detached instead.
    fn wait(mut self, deadline: Duration, require_completion: bool) -> Result<(), String> {
        match self.done.recv_timeout(deadline) {
            Ok(result) => {
                if let Some(handle) = self.handle.take() {
                    let _ = handle.join();
                }
                result
            }
            Err(_) => {
                // Detach the handle; joining a reader blocked on a stalled pipe
                // could block cleanup indefinitely.
                let _ = self.handle.take();
                if require_completion {
                    Err("stdin reader did not finish".to_string())
                } else {
                    Ok(())
                }
            }
        }
    }
}

struct PumpOutput {
    close: Result<(), String>,
    input: Option<StdinHarness>,
}

/// Non-blocking producer side of the dedicated stdout writer queue.
struct OutputSender {
    tx: Mutex<Option<std::sync::mpsc::SyncSender<String>>>,
}

impl OutputSender {
    fn emit(&self, line: impl Into<String>) -> Result<(), String> {
        let guard = self.tx.lock().unwrap();
        let Some(tx) = guard.as_ref() else {
            return Err("stdout queue is closed".to_string());
        };
        tx.try_send(line.into()).map_err(|e| match e {
            std::sync::mpsc::TrySendError::Full(_) => "stdout queue is full".to_string(),
            std::sync::mpsc::TrySendError::Disconnected(_) => "stdout writer stopped".to_string(),
        })
    }

    fn close(&self) {
        *self.tx.lock().unwrap() = None;
    }
}

/// Owns the stdout writer thread and its completion guard.
struct OutputHarness {
    sender: Arc<OutputSender>,
    handle: Option<std::thread::JoinHandle<()>>,
    done: std::sync::mpsc::Receiver<std::io::Result<()>>,
    closed: bool,
}

impl OutputHarness {
    fn start() -> std::io::Result<(Arc<OutputSender>, Self)> {
        let (tx, rx) = std::sync::mpsc::sync_channel::<String>(OUTPUT_CHANNEL_CAP);
        let (done_tx, done_rx) = std::sync::mpsc::channel::<std::io::Result<()>>();
        let handle = std::thread::Builder::new()
            .name("wan-stdout".into())
            .spawn(move || {
                let result = write_stdout(rx);
                let _ = done_tx.send(result);
            })?;
        let sender = Arc::new(OutputSender {
            tx: Mutex::new(Some(tx)),
        });
        Ok((
            sender.clone(),
            Self {
                sender,
                handle: Some(handle),
                done: done_rx,
                closed: false,
            },
        ))
    }

    fn close_and_wait(&mut self) -> Result<(), String> {
        if self.closed {
            return Ok(());
        }
        self.closed = true;
        self.sender.close();
        match self.done.recv_timeout(OUTPUT_DEADLINE) {
            Ok(Ok(())) => {
                if let Some(handle) = self.handle.take() {
                    let _ = handle.join();
                }
                Ok(())
            }
            Ok(Err(_)) => {
                if let Some(handle) = self.handle.take() {
                    let _ = handle.join();
                }
                Err("stdout writer failed".to_string())
            }
            Err(_) => {
                // A blocked stdout pipe must not make cleanup join forever.
                let _ = self.handle.take();
                Err("stdout writer did not finish within the deadline".to_string())
            }
        }
    }

    fn finish(mut self) -> Result<(), String> {
        self.close_and_wait()
    }
}

impl Drop for OutputHarness {
    fn drop(&mut self) {
        let _ = self.close_and_wait();
    }
}

fn write_stdout(rx: std::sync::mpsc::Receiver<String>) -> std::io::Result<()> {
    let stdout = std::io::stdout();
    let mut out = stdout.lock();
    while let Ok(line) = rx.recv() {
        out.write_all(line.as_bytes())?;
        out.write_all(b"\n")?;
        out.flush()?;
    }
    Ok(())
}

/// Bounded probe state shared by the synthetic host pump and the fixture UI.
struct ProbeState {
    expected_direct: bool,
    policy: RoutePolicy,
    phase: Phase,
    /// The requested path has been observed at least once (direct pre-roll).
    seen_expected: bool,
    warmup_streak: usize,
    last_seq: u32,
    last_sent_us: Option<u64>,
    last_arrival_us: Option<u64>,
    /// Marker for the single frame currently in flight in the receive branch.
    pending_marker: Option<(u8, u32, bool)>,
    /// Sent records for frames not yet delivered to `packet`.
    sent: VecDeque<SentRecord>,
    next_data_index: u32,
    measured: usize,
    printed: u32,
    ready: bool,
    failure: Option<String>,
    closed: bool,
}

impl ProbeState {
    fn new(expected_direct: bool, policy: RoutePolicy) -> Self {
        Self {
            expected_direct,
            policy,
            phase: Phase::PreRoll,
            seen_expected: false,
            warmup_streak: 0,
            last_seq: 0,
            last_sent_us: None,
            last_arrival_us: None,
            pending_marker: None,
            sent: VecDeque::with_capacity(PENDING_SENT_CAP),
            next_data_index: 0,
            measured: 0,
            printed: 0,
            ready: false,
            failure: None,
            closed: false,
        }
    }

    fn fail(&mut self, msg: impl Into<String>) {
        if self.failure.is_none() {
            self.failure = Some(msg.into());
        }
    }

    fn pre_roll_streak_ready(&self) -> bool {
        self.phase == Phase::PreRoll && self.warmup_streak >= PRE_ROLL_FRAMES
    }

    fn pre_roll_flushed(&self) -> bool {
        self.phase == Phase::PreRoll
            && self.warmup_streak >= PRE_ROLL_FRAMES
            && self.sent.is_empty()
            && self.pending_marker.is_none()
    }

    fn mark_ready(&mut self) -> bool {
        if self.failure.is_some() || !self.pre_roll_flushed() {
            return false;
        }
        self.phase = Phase::Data;
        self.ready = true;
        true
    }

    /// Validate a delivered frame against its marker, retained submission and
    /// strict ordering/timestamps. Returns the ACK identity and a report line
    /// for submitted frames.
    fn on_packet(&mut self, packet: &[u8], arrival_us: u64) -> Result<Validated, String> {
        let header = VideoHeader::decode(packet)
            .ok_or_else(|| "malformed video packet header".to_string())?;
        if header.stream != 0 || header.seq == 0 {
            return Err(format!(
                "malformed video header: stream {}, seq {}",
                header.stream, header.seq
            ));
        }
        let payload = media::payload(packet)
            .ok_or_else(|| format!("missing video payload for seq {}", header.seq))?;
        let Some((marker_stream, marker_seq, direct)) = self.pending_marker.take() else {
            return Err(format!("missing path marker for seq {}", header.seq));
        };
        if marker_stream != header.stream || marker_seq != header.seq {
            return Err(format!(
                "marker mismatch: ({marker_stream},{marker_seq}) for packet ({},{})",
                header.stream, header.seq
            ));
        }
        let Some(record) = self.sent.pop_front() else {
            return Err(format!("missing sent record for seq {}", header.seq));
        };
        if record.seq != header.seq {
            return Err(format!(
                "sent record mismatch: record seq {} for packet seq {}",
                record.seq, header.seq
            ));
        }
        if header.seq != self.last_seq + 1 {
            return Err(format!(
                "missing, duplicate or reordered seq {} after {}",
                header.seq, self.last_seq
            ));
        }
        if let Some(prev) = self.last_arrival_us {
            if arrival_us <= prev {
                return Err(format!(
                    "arrival timestamps are not increasing at seq {}",
                    header.seq
                ));
            }
        }
        if arrival_us < record.sent_us {
            return Err(format!(
                "arrival before send at seq {}: {arrival_us} < {}",
                header.seq, record.sent_us
            ));
        }
        if header.key != record.key {
            return Err(format!("key flag mismatch at seq {}", header.seq));
        }
        let line = match record.data_index {
            None => {
                if self.phase != Phase::PreRoll {
                    return Err(format!("unexpected pre-roll frame at seq {}", header.seq));
                }
                if header.width != 8 || header.height != 8 || header.codec != Codec::H264 {
                    return Err(format!("malformed pre-roll header at seq {}", header.seq));
                }
                if payload != &PRE_ROLL_PAYLOAD[..] {
                    return Err(format!(
                        "pre-roll payload mismatch at seq {}: {} bytes",
                        header.seq,
                        payload.len()
                    ));
                }
                if direct == self.expected_direct {
                    self.seen_expected = true;
                    self.warmup_streak += 1;
                } else if !(self.expected_direct && !self.seen_expected) {
                    return Err(format!(
                        "cross-route pre-roll frame at seq {}: direct={direct}",
                        header.seq
                    ));
                }
                None
            }
            Some(index) => {
                if self.phase != Phase::Data {
                    return Err(format!("unexpected data frame at seq {}", header.seq));
                }
                let Some(expected_payload) = record.payload.as_deref() else {
                    return Err(format!("missing retained payload for frame {index}"));
                };
                if index != self.next_data_index || index >= TOTAL_FRAMES {
                    return Err(format!(
                        "frame index {index} out of order (expected {})",
                        self.next_data_index
                    ));
                }
                if header.width != 960 || header.height != 540 || header.codec != Codec::H264 {
                    return Err(format!("malformed video header at frame {index}"));
                }
                if payload != expected_payload {
                    return Err(format!(
                        "payload mismatch at frame {index}: got {} bytes, expected {}",
                        payload.len(),
                        expected_payload.len()
                    ));
                }
                if direct != self.expected_direct {
                    return Err(format!(
                        "cross-route frame {index}: direct={direct}, expected={}",
                        self.expected_direct
                    ));
                }
                let bytes = payload.len();
                self.next_data_index += 1;
                if index >= WARMUP_FRAMES {
                    self.measured += 1;
                }
                // Completion is deferred until `ProbeUi::packet` has emitted the
                // final report line, accounted for it and acknowledged it.
                if self.next_data_index == TOTAL_FRAMES && self.measured != MEASURED_FRAMES {
                    return Err(format!(
                        "measured frame count {} != {MEASURED_FRAMES}",
                        self.measured
                    ));
                }
                Some(format!(
                    "WAN_FRAME,{index},{},{},{},{},{}",
                    header.seq,
                    u8::from(direct),
                    record.sent_us,
                    arrival_us,
                    bytes
                ))
            }
        };
        self.last_seq = header.seq;
        self.last_arrival_us = Some(arrival_us);
        Ok(Validated {
            stream: header.stream,
            seq: header.seq,
            line,
        })
    }
}

/// The probe ends the host explicitly and cleanly via
/// `HostStreams::close(session_id, Ok(()))`. On the controller the control lane
/// then ends cleanly, which `controller::session` maps to
/// `Problem::Failed { detail: "control stream ended" }` with `retry = true`
/// (`Problem::Failed` is not final). A host `Bye` without a more specific
/// reason also maps to `Problem::HostEnded` (unknown reasons do too), so that
/// reason alone is not proof of the orderly close. Only the exact control lane
/// EOF mapping is accepted, and only after the probe itself requested the
/// orderly close.
fn is_expected_host_close(reason: &Problem, retry: bool, host_close_requested: bool) -> bool {
    host_close_requested
        && retry
        && matches!(
            reason,
            Problem::Failed { detail } if detail == "control stream ended"
        )
}

struct ProbeUi {
    svc: Mutex<Option<Arc<ControllerService>>>,
    sid: AtomicU32,
    origin: Instant,
    state: Mutex<ProbeState>,
    tick: watch::Sender<u64>,
    out: Arc<OutputSender>,
    /// Set immediately before the pump invokes the orderly `HostStreams::close`.
    host_close_requested: AtomicBool,
}

impl ProbeUi {
    fn wake(&self) {
        self.tick.send_modify(|n| *n = n.wrapping_add(1));
    }

    fn failed(&self) -> bool {
        self.state.lock().unwrap().failure.is_some()
    }

    fn fail_pump(&self, msg: impl Into<String>) {
        {
            let mut s = self.state.lock().unwrap();
            if s.phase != Phase::Complete {
                s.fail(msg);
            }
        }
        self.wake();
    }

    fn pre_roll_streak_ready(&self) -> bool {
        self.state.lock().unwrap().pre_roll_streak_ready()
    }

    fn pre_roll_flushed(&self) -> bool {
        self.state.lock().unwrap().pre_roll_flushed()
    }

    fn mark_ready(&self) -> bool {
        let mut s = self.state.lock().unwrap();
        if !s.mark_ready() {
            return false;
        }
        drop(s);
        self.wake();
        true
    }

    fn record_sent(
        &self,
        seq: u32,
        sent_us: u64,
        key: bool,
        data: Option<(u32, Vec<u8>)>,
    ) -> bool {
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
        if let Some(prev) = s.last_sent_us {
            if sent_us <= prev {
                s.fail("sent timestamps are not increasing");
                drop(s);
                self.wake();
                return false;
            }
        }
        s.last_sent_us = Some(sent_us);
        let (data_index, payload) = match data {
            Some((index, payload)) => (Some(index), Some(payload)),
            None => (None, None),
        };
        s.sent.push_back(SentRecord {
            seq,
            sent_us,
            key,
            data_index,
            payload,
        });
        true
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
        let mut validated = None;
        {
            let mut s = self.state.lock().unwrap();
            if s.failure.is_none() {
                match s.on_packet(&packet, arrival_us) {
                    Ok(v) => validated = Some(v),
                    Err(msg) => s.fail(msg),
                }
            }
        }
        let Some(validated) = validated else {
            self.wake();
            return Ok(());
        };
        if let Some(line) = validated.line {
            // Emit without holding the state lock; the receipt only counts once
            // the writer accepted the line and accounting increments under lock.
            if self.out.emit(line).is_err() {
                let mut s = self.state.lock().unwrap();
                s.fail("printing WAN_FRAME failed");
                drop(s);
                self.wake();
                return Ok(());
            }
            let mut s = self.state.lock().unwrap();
            s.printed += 1;
        }
        let ack = {
            let s = self.state.lock().unwrap();
            if s.failure.is_none() {
                Some((validated.stream, validated.seq))
            } else {
                None
            }
        };
        let mut ack_error: Option<&'static str> = None;
        if let Some((stream, seq)) = ack {
            let svc = self.svc.lock().unwrap().clone();
            match svc {
                Some(svc) => {
                    let sid = self.sid.load(Ordering::SeqCst);
                    if sid == 0 || svc.ack(sid, stream, seq).is_err() {
                        ack_error = Some("video acknowledgement failed");
                    }
                }
                None => ack_error = Some("acknowledgement attempted without a service"),
            }
        }
        {
            let mut s = self.state.lock().unwrap();
            if let Some(msg) = ack_error {
                s.fail(msg);
            } else if s.failure.is_none()
                && s.printed == TOTAL_FRAMES
                && s.next_data_index == TOTAL_FRAMES
            {
                s.phase = Phase::Complete;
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
                        let data_phase = s.phase == Phase::Data;
                        if route.round > want_round
                            || (data_phase && route.round != want_round)
                        {
                            s.fail(format!(
                                "unexpected route round {} (expected {want_round})",
                                route.round
                            ));
                        } else if data_phase && route.policy != s.policy {
                            s.fail("route policy changed midrun");
                        }
                    }
                    SessionEvent::Closed { reason, retry } => {
                        s.closed = true;
                        let close_requested =
                            self.host_close_requested.load(Ordering::SeqCst);
                        if s.phase != Phase::Complete {
                            s.fail("session closed before all frames were delivered");
                        } else if !is_expected_host_close(&reason, retry, close_requested) {
                            if !close_requested {
                                s.fail("session closed before the orderly host close was requested");
                            } else if retry != !reason.is_final() {
                                s.fail("unexpected retry flag for session close reason");
                            } else {
                                s.fail("unexpected session close reason");
                            }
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

fn required_env(name: &str) -> String {
    std::env::var(name).unwrap_or_else(|_| panic!("local wan probe: missing {name}"))
}

fn parse_profile() -> u8 {
    let raw = required_env("RETE_LOCAL_WAN_PROFILE");
    let profile: u8 = raw
        .parse()
        .unwrap_or_else(|_| panic!("local wan probe: invalid RETE_LOCAL_WAN_PROFILE"));
    if profile > 4 {
        panic!("local wan probe: RETE_LOCAL_WAN_PROFILE must be 0..=4");
    }
    profile
}

fn parse_seed() -> u64 {
    let raw = required_env("RETE_LOCAL_WAN_SEED");
    let seed: u64 = raw
        .parse()
        .unwrap_or_else(|_| panic!("local wan probe: invalid RETE_LOCAL_WAN_SEED"));
    if !(1..=2_147_483_647).contains(&seed) {
        panic!("local wan probe: RETE_LOCAL_WAN_SEED must be 1..=2147483647");
    }
    seed
}

fn parse_mode() -> ProbeMode {
    match required_env("RETE_LOCAL_WAN_ROUTE").as_str() {
        "direct" => ProbeMode::Direct,
        "relay" => ProbeMode::Relay,
        _ => panic!("local wan probe: RETE_LOCAL_WAN_ROUTE must be direct or relay"),
    }
}

fn read_stdin_frames(tx: mpsc::Sender<InputFrame>) -> Result<(), String> {
    let stdin = std::io::stdin();
    let mut input = stdin.lock();
    for expected in 0..TOTAL_FRAMES {
        let mut header = [0u8; 9];
        input
            .read_exact(&mut header)
            .map_err(|_| format!("stdin header read failed for frame {expected}"))?;
        let index = u32::from_be_bytes([header[0], header[1], header[2], header[3]]);
        let key = header[4];
        let len = u32::from_be_bytes([header[5], header[6], header[7], header[8]]);
        if index != expected {
            return Err(format!("frame index {index} != expected {expected}"));
        }
        if key > 1 {
            return Err(format!("frame {index} has invalid key flag {key}"));
        }
        if expected == 0 && key != 1 {
            return Err("frame 0 is not a key frame".to_string());
        }
        if len == 0 || len > MAX_FRAME_BYTES {
            return Err(format!(
                "frame {index} length {len} outside 1..={MAX_FRAME_BYTES}"
            ));
        }
        let mut payload = vec![0u8; len as usize];
        input
            .read_exact(&mut payload)
            .map_err(|_| format!("stdin payload read failed for frame {index}"))?;
        tx.blocking_send(InputFrame {
            index,
            key: key == 1,
            payload,
        })
        .map_err(|_| "frame receiver closed".to_string())?;
    }
    // Exactly 120 frames: the driver must close stdin after the last one.
    let mut trailing = [0u8; 1];
    loop {
        match input.read(&mut trailing) {
            Ok(0) => return Ok(()),
            Ok(_) => {
                return Err(format!(
                    "stdin has trailing data after frame {}",
                    TOTAL_FRAMES - 1
                ));
            }
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
            Err(_) => return Err("stdin EOF read failed".to_string()),
        }
    }
}

async fn wait_until_send(
    target: tokio::time::Instant,
    stop: &AtomicBool,
    ui: &ProbeUi,
) -> bool {
    loop {
        if stop.load(Ordering::SeqCst) || ui.failed() {
            return false;
        }
        let now = tokio::time::Instant::now();
        if now >= target {
            return true;
        }
        tokio::time::sleep((target - now).min(Duration::from_millis(20))).await;
    }
}

fn report_lines(expected_direct: bool) -> Result<Vec<String>, String> {
    let reports = local_delay::report();
    let required = if expected_direct {
        [true, false, false]
    } else {
        [false, true, true]
    };
    let names: [&'static str; 3] = ["direct", "to_relay", "from_relay"];
    let mut by_leg: [Option<local_delay::Report>; 3] = [None; 3];
    for report in &reports {
        let idx = match report.leg {
            "direct" => 0,
            "to_relay" => 1,
            "from_relay" => 2,
            _ => return Err("unexpected shaper leg".to_string()),
        };
        if by_leg[idx].is_some() {
            return Err(format!("duplicate shaper leg {}", report.leg));
        }
        by_leg[idx] = Some(*report);
    }
    let mut lines = Vec::with_capacity(3);
    for (idx, name) in names.iter().enumerate() {
        let report = match by_leg[idx] {
            Some(report) => report,
            None => {
                return Err(format!("shaper report missing leg {name}"));
            }
        };
        let used = report.received != 0
            || report.dropped != 0
            || report.delivered != 0
            || report.bytes != 0
            || report.delayed_us != 0
            || report.target_us != 0
            || report.max_us != 0
            || report.overflow != 0;
        if !expected_direct && idx == 0 && used {
            return Err("shaper direct leg carried traffic in relay-only run".to_string());
        }
        if report.overflow != 0 {
            return Err(format!(
                "shaper leg {}: {} overflowed",
                report.leg, report.overflow
            ));
        }
        if report.dropped > report.received || report.delivered > report.received {
            return Err(format!(
                "shaper leg {}: delivered/dropped exceed received",
                report.leg
            ));
        }
        let accounted = report
            .delivered
            .checked_add(report.dropped)
            .ok_or_else(|| format!("shaper leg {}: counter overflow", report.leg))?;
        if accounted > report.received {
            return Err(format!(
                "shaper leg {}: delivered plus dropped exceed received",
                report.leg
            ));
        }
        if !used {
            if required[idx] {
                return Err(format!(
                    "shaper required leg {} carried no traffic",
                    report.leg
                ));
            }
        } else {
            if report.delivered == 0 {
                return Err(format!("shaper leg {}: zero delivered", report.leg));
            }
            if report.bytes == 0 {
                return Err(format!("shaper leg {}: zero bytes", report.leg));
            }
            if report.target_us == 0 {
                return Err(format!("shaper leg {}: zero target delay", report.leg));
            }
            if report.delayed_us == 0 {
                return Err(format!("shaper leg {}: zero delayed time", report.leg));
            }
            if report.max_us == 0 {
                return Err(format!("shaper leg {}: zero maximum delay", report.leg));
            }
        }
        if report.delivered == 0 {
            if report.delayed_us != 0 || report.target_us != 0 || report.max_us != 0 {
                return Err(format!(
                    "shaper leg {}: delay counters without delivered traffic",
                    report.leg
                ));
            }
        } else {
            if report.delayed_us < report.target_us {
                return Err(format!(
                    "shaper leg {}: delayed time is below target delay",
                    report.leg
                ));
            }
            if report.max_us > report.delayed_us {
                return Err(format!(
                    "shaper leg {}: maximum delay exceeds total delay",
                    report.leg
                ));
            }
            let scaled_max = u128::from(report.max_us) * u128::from(report.delivered);
            if scaled_max < u128::from(report.delayed_us) {
                return Err(format!(
                    "shaper leg {}: maximum delay is below the mean",
                    report.leg
                ));
            }
        }
        lines.push(format!(
            "WAN_LEG,{},{},{},{},{},{},{},{},{}",
            report.leg,
            report.received,
            report.dropped,
            report.delivered,
            report.bytes,
            report.delayed_us,
            report.target_us,
            report.max_us,
            report.overflow
        ));
    }
    Ok(lines)
}

/// Keep every broker connection task outcome observed while joining. `Ok(())`
/// is the clean normal completion (`handle_incoming` returns `()`); panics are
/// always failures, and cancellation is accepted only for our own aborts.
fn record_broker_join(
    joined: Result<(), tokio::task::JoinError>,
    allow_cancelled: bool,
    errors: &mut Vec<String>,
) {
    match joined {
        Ok(()) => {}
        Err(e) if allow_cancelled && e.is_cancelled() => {}
        Err(e) if e.is_panic() => {
            errors.push("broker connection task panicked".to_string());
        }
        Err(_) => errors.push("broker connection task failed".to_string()),
    }
}

async fn run_wan_probe() {
    let profile = parse_profile();
    let seed = parse_seed();
    let mode = parse_mode();
    let expected_direct = mode.expected_direct();
    let policy = mode.policy();

    let (out, output_harness) = OutputHarness::start()
        .unwrap_or_else(|_| panic!("local wan probe: stdout writer start failed"));

    // Explicit orderly broker stop, signalled by cleanup after clients stop.
    let (broker_stop_tx, broker_stop_rx) = tokio::sync::oneshot::channel::<()>();

    let setup = async {
        let udp = std::net::UdpSocket::bind((Ipv4Addr::LOCALHOST, 0))
            .unwrap_or_else(|_| panic!("local wan probe: broker bind failed"));
        let addr = udp
            .local_addr()
            .unwrap_or_else(|_| panic!("local wan probe: broker local address failed"));
        // Install immediately after binding and before creating any endpoint.
        let trial = local_trial::install(addr)
            .unwrap_or_else(|_| panic!("local wan probe: loopback trial install failed"));
        local_delay::configure(profile, seed, addr)
            .unwrap_or_else(|_| panic!("local wan probe: local delay configure failed"));
        udp.set_nonblocking(true)
            .unwrap_or_else(|_| panic!("local wan probe: broker socket setup failed"));
        let tokio_runtime = quinn::TokioRuntime;
        let socket = tokio_runtime
            .wrap_udp_socket(udp)
            .unwrap_or_else(|_| panic!("local wan probe: broker socket wrap failed"));
        let socket = local_delay::wrap_broker(socket)
            .unwrap_or_else(|_| panic!("local wan probe: broker delay wrap failed"));
        let runtime: Arc<dyn quinn::Runtime> = Arc::new(tokio_runtime);
        let ck = loopback_test_identity()
            .unwrap_or_else(|_| panic!("local wan probe: certificate generation failed"));
        let cert = ck.cert.der().clone();
        let key =
            rustls::pki_types::PrivatePkcs8KeyDer::from(ck.signing_key.serialize_der()).into();
        let server_config = crate::server_config(vec![cert], key)
            .unwrap_or_else(|_| panic!("local wan probe: server config failed"));
        let endpoint = quinn::Endpoint::new_with_abstract_socket(
            quinn::EndpointConfig::default(),
            Some(server_config),
            socket,
            runtime,
        )
        .unwrap_or_else(|_| panic!("local wan probe: broker endpoint failed"));
        let broker = Broker::new(test_config(None))
            .unwrap_or_else(|_| panic!("local wan probe: broker start failed"));
        let accept_broker = broker.clone();
        let broker_task = tokio::spawn(async move {
            let mut tasks: JoinSet<()> = JoinSet::new();
            let mut task_errors: Vec<String> = Vec::new();
            let mut stop_rx = broker_stop_rx;
            loop {
                tokio::select! {
                    biased;
                    stop = &mut stop_rx => {
                        if stop.is_err() {
                            task_errors.push(
                                "broker stop signal was dropped before it was sent".to_string(),
                            );
                        }
                        break;
                    }
                    Some(joined) = tasks.join_next() => {
                        record_broker_join(joined, false, &mut task_errors);
                    }
                    accepted = endpoint.accept() => {
                        match accepted {
                            Some(incoming) => {
                                tasks.spawn(accept_broker.clone().handle_incoming(incoming));
                            }
                            None => {
                                task_errors.push(
                                    "broker accept loop ended before the orderly stop signal"
                                        .to_string(),
                                );
                                break;
                            }
                        }
                    }
                }
            }
            // The clients already stopped before the stop signal; stop accepting
            // and drain the connection tasks while keeping the endpoint alive.
            let drain_deadline = tokio::time::Instant::now() + BROKER_DRAIN_DEADLINE;
            let mut drained = true;
            while !tasks.is_empty() {
                match tokio::time::timeout_at(drain_deadline, tasks.join_next()).await {
                    Ok(Some(joined)) => record_broker_join(joined, false, &mut task_errors),
                    Ok(None) => break,
                    Err(_) => {
                        drained = false;
                        break;
                    }
                }
            }
            if !drained {
                tasks.abort_all();
                let abort_deadline = tokio::time::Instant::now() + BROKER_ABORT_DEADLINE;
                while !tasks.is_empty() {
                    match tokio::time::timeout_at(abort_deadline, tasks.join_next()).await {
                        Ok(Some(joined)) => record_broker_join(joined, true, &mut task_errors),
                        Ok(None) => break,
                        Err(_) => {
                            task_errors.push(
                                "broker connection tasks did not stop after abort".to_string(),
                            );
                            break;
                        }
                    }
                }
            }
            drop(endpoint);
            if task_errors.is_empty() {
                Ok(())
            } else {
                Err(task_errors.join("; "))
            }
        });
        let cfg = LinkConfig::new(addr.to_string(), "", "test", "test")
            .unwrap_or_else(|_| panic!("local wan probe: link config failed"));

        let (mut host, id) = register(&cfg, None).await;
        let (hub, hub_task) = DirectHub::start(&host.endpoint, &host.punch, &host.conn)
            .unwrap_or_else(|_| panic!("local wan probe: direct hub start failed"));
        let (router, router_task) = Router::start(&host.conn);
        let controller = Identity::generate();
        let controller_key: PublicKey = *controller.public();
        let gate = LocalGate {
            host: Identity::generate(),
            controller: controller_key,
        };
        let svc = Arc::new(ControllerService::start(
            Arc::new(cfg),
            tokio::runtime::Handle::current(),
            Arc::new(|_| {}),
            Arc::new(|_| {}),
            controller,
        ));
        let origin = Instant::now();
        let (tick_tx, tick_rx) = watch::channel(0u64);
        let ui = Arc::new(ProbeUi {
            svc: Mutex::new(Some(svc.clone())),
            sid: AtomicU32::new(0),
            origin,
            state: Mutex::new(ProbeState::new(expected_direct, policy)),
            tick: tick_tx,
            out: out.clone(),
            host_close_requested: AtomicBool::new(false),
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
                    result => {
                        return result.unwrap_or_else(|_| {
                            panic!("local wan probe: controller connect failed")
                        })
                    }
                }
            }
        };
        let accepting = async {
            let msg = next(&mut host).await;
            let ServerMsg::Incoming { observed, .. } = msg else {
                panic!("local wan probe: expected Incoming from server");
            };
            let (mut inc, kick) = incoming(&host, &router, id.code, msg);
            inc.direct = Some(HostLink {
                hub: hub.clone(),
                observed,
            });
            let (io, admitted) = HostStreams::open(&inc, 4, 16, &gate)
                .await
                .unwrap_or_else(|_| panic!("local wan probe: host streams open failed"));
            assert!(
                admitted.key == controller_key,
                "local wan probe: admitted controller key is not the generated synthetic key"
            );
            assert!(
                admitted.admission == Admission::Known,
                "local wan probe: controller was not admitted as a known key"
            );
            (inc.session_id, io, kick)
        };
        let (info, (session_id, io, kick)) = tokio::join!(connecting, accepting);
        ui.sid.store(info.sid, Ordering::SeqCst);
        let sid = info.sid;
        (
            broker,
            broker_task,
            trial,
            host,
            hub,
            hub_task,
            router_task,
            svc,
            ui,
            tick_rx,
            origin,
            sid,
            session_id,
            io,
            kick,
        )
    };
    let (
        broker,
        mut broker_task,
        trial,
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
        .unwrap_or_else(|_| panic!("local wan probe: setup timed out"));

    // Wait for the controller's real confirmation before starting the session
    // or sending any media.
    timeout(SETUP_DEADLINE, io.incoming.confirmation())
        .await
        .unwrap_or_else(|_| panic!("local wan probe: host confirmation timed out"))
        .unwrap_or_else(|_| panic!("local wan probe: host confirmation failed"));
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
            let mut input_harness: Option<StdinHarness> = None;
            let mut pre_roll_ok = true;

            let mut next_send = tokio::time::Instant::now();
            let mut sent_pre = 0u32;
            while !ui.pre_roll_streak_ready() {
                if ui.failed() || stop.load(Ordering::SeqCst) {
                    pre_roll_ok = false;
                    break;
                }
                if sent_pre >= MAX_PRE_ROLL_FRAMES {
                    ui.fail_pump("pre-roll frame budget exhausted before a stable path");
                    pre_roll_ok = false;
                    break;
                }
                if sent_pre > 0 {
                    if !wait_until_send(next_send, &stop, &ui).await {
                        pre_roll_ok = false;
                        break;
                    }
                    if ui.pre_roll_streak_ready() {
                        break;
                    }
                }
                seq += 1;
                sent_pre += 1;
                let key = seq == 1 || seq % 30 == 0;
                let header = VideoHeader {
                    seq,
                    stream: 0,
                    key,
                    codec: Codec::H264,
                    width: 8,
                    height: 8,
                    capture_us: 0,
                    reference: None,
                }
                .encode();
                let packet = media::frame(&header, &[&PRE_ROLL_PAYLOAD]);
                let sent_us = u64::try_from(origin.elapsed().as_micros()).unwrap_or(u64::MAX);
                if !ui.record_sent(seq, sent_us, key, None) {
                    pre_roll_ok = false;
                    break;
                }
                if io.video[0].send(packet.into()).await.is_err() {
                    ui.fail_pump("host video queue closed during pre-roll");
                    pre_roll_ok = false;
                    break;
                }
                next_send = tokio::time::Instant::now() + PRE_ROLL_INTERVAL;
            }

            if pre_roll_ok {
                let flush_deadline = tokio::time::Instant::now() + PRE_ROLL_DEADLINE;
                while !ui.pre_roll_flushed() {
                    if ui.failed() || stop.load(Ordering::SeqCst) {
                        pre_roll_ok = false;
                        break;
                    }
                    if tokio::time::Instant::now() >= flush_deadline {
                        ui.fail_pump("pre-roll flush deadline exceeded");
                        pre_roll_ok = false;
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(5)).await;
                }
            }

            if pre_roll_ok && !ui.failed() && !stop.load(Ordering::SeqCst) {
                if local_delay::begin().is_err() {
                    ui.fail_pump("local delay begin failed");
                    pre_roll_ok = false;
                } else if !ui.mark_ready() {
                    ui.fail_pump("could not enter the prepared data phase");
                    pre_roll_ok = false;
                } else if ui.out.emit("WAN_READY").is_err() {
                    ui.fail_pump("printing WAN_READY failed");
                    pre_roll_ok = false;
                }
            } else {
                pre_roll_ok = false;
            }

            if pre_roll_ok {
                let (tx, mut rx) = mpsc::channel::<InputFrame>(STDIN_CHANNEL_CAP);
                let (done_tx, done_rx) = std::sync::mpsc::channel::<Result<(), String>>();
                match std::thread::Builder::new()
                    .name("wan-stdin".into())
                    .spawn(move || {
                        let result = read_stdin_frames(tx);
                        let _ = done_tx.send(result);
                    }) {
                    Ok(handle) => {
                        input_harness = Some(StdinHarness {
                            handle: Some(handle),
                            done: done_rx,
                        });
                    }
                    Err(_) => {
                        ui.fail_pump("stdin thread spawn failed");
                        pre_roll_ok = false;
                    }
                }

                let mut sent_data = 0u32;
                let mut next_data_send = tokio::time::Instant::now();
                while pre_roll_ok && sent_data < TOTAL_FRAMES {
                    if stop.load(Ordering::SeqCst) || ui.failed() {
                        break;
                    }
                    let record = loop {
                        if stop.load(Ordering::SeqCst) || ui.failed() {
                            break None;
                        }
                        match timeout(Duration::from_millis(20), rx.recv()).await {
                            Ok(Some(record)) => break Some(record),
                            Ok(None) => {
                                ui.fail_pump("stdin frame stream ended early");
                                break None;
                            }
                            Err(_) => {}
                        }
                    };
                    let Some(record) = record else {
                        break;
                    };
                    if sent_data > 0 && !wait_until_send(next_data_send, &stop, &ui).await {
                        break;
                    }
                    seq += 1;
                    let InputFrame {
                        index,
                        key,
                        payload,
                    } = record;
                    let header = VideoHeader {
                        seq,
                        stream: 0,
                        key,
                        codec: Codec::H264,
                        width: 960,
                        height: 540,
                        capture_us: 0,
                        reference: None,
                    }
                    .encode();
                    let packet = media::frame(&header, &[&payload]);
                    let permit = match io.video[0].reserve().await {
                        Ok(permit) => permit,
                        Err(_) => {
                            ui.fail_pump("host video queue closed during data frames");
                            break;
                        }
                    };
                    let sent_us = u64::try_from(origin.elapsed().as_micros()).unwrap_or(u64::MAX);
                    if !ui.record_sent(seq, sent_us, key, Some((index, payload))) {
                        break;
                    }
                    // The slot is already reserved: timestamp, record and send
                    // happen back to back with no await in between.
                    permit.send(packet.into());
                    sent_data += 1;
                    next_data_send = tokio::time::Instant::now() + DATA_FRAME_INTERVAL;
                }
                if sent_data == TOTAL_FRAMES && !ui.failed() {
                    while !stop.load(Ordering::SeqCst) && !ui.failed() {
                        tokio::time::sleep(Duration::from_millis(5)).await;
                    }
                }
            }

            // The controller may only treat the coming Closed event as the
            // expected orderly close once the probe has requested it here.
            ui.host_close_requested.store(true, Ordering::SeqCst);
            let close = io
                .close(session_id, Ok(()))
                .await
                .map_err(|_| "host session close failed".to_string());
            PumpOutput {
                close,
                input: input_harness,
            }
        })
    };

    let run = async {
        let start = Instant::now();
        let mut data_start: Option<Instant> = None;
        loop {
            let (failure, complete, ready) = {
                let s = ui.state.lock().unwrap();
                (s.failure.clone(), s.phase == Phase::Complete, s.ready)
            };
            if let Some(failure) = failure {
                return Err(failure);
            }
            if complete {
                return Ok(());
            }
            if ready && data_start.is_none() {
                data_start = Some(Instant::now());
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
            let now = Instant::now();
            if let Some(t) = data_start {
                if now.duration_since(t) >= DATA_DEADLINE {
                    return Err("data progress deadline exceeded".to_string());
                }
            } else if now.duration_since(start) >= PRE_ROLL_DEADLINE {
                return Err("pre-roll deadline exceeded".to_string());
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
    let run_deadline = PRE_ROLL_DEADLINE + DATA_DEADLINE + Duration::from_secs(1);
    let outcome = match timeout(run_deadline, run).await {
        Ok(result) => result,
        Err(_) => Err("probe run deadline exceeded".to_string()),
    };
    let final_rejected = trial.rejected();
    let final_peers = trial.peer_count();
    let mut report_error: Option<String> = None;
    if outcome.is_ok() && errors.is_empty() {
        match report_lines(expected_direct) {
            Ok(lines) => {
                for line in &lines {
                    if out.emit(line.clone()).is_err() {
                        report_error = Some("printing WAN_LEG failed".to_string());
                        break;
                    }
                }
            }
            Err(e) => report_error = Some(e),
        }
    }

    // Bounded cleanup: stop the synthetic pump, which explicitly closes the
    // host session, then wait briefly for the controller to see it close.
    stop.store(true, Ordering::SeqCst);
    let mut pump = pump;
    let (pump_result, input_harness) = match timeout(CLEANUP_DEADLINE, &mut pump).await {
        Ok(Ok(output)) => (output.close, output.input),
        Ok(Err(_)) => (Err("host pump task failed".to_string()), None),
        Err(_) => {
            pump.abort();
            let _ = timeout(Duration::from_secs(2), &mut pump).await;
            (Err("host pump cleanup timed out".to_string()), None)
        }
    };
    let mut input_result: Result<(), String> = Ok(());
    if let Some(harness) = input_harness {
        let strict = outcome.is_ok() && pump_result.is_ok();
        let wait = if strict {
            CLEANUP_DEADLINE
        } else {
            Duration::from_millis(100)
        };
        if let Err(e) = harness.wait(wait, strict) {
            input_result = Err(e);
        }
    } else if outcome.is_ok() && pump_result.is_ok() {
        input_result = Err("stdin reader was not started".to_string());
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

    let (
        state_failure,
        complete,
        measured,
        next_data_index,
        pending_sent,
        pending_marker,
        printed,
        closed,
    ) = {
        let s = ui.state.lock().unwrap();
        (
            s.failure.clone(),
            s.phase == Phase::Complete,
            s.measured,
            s.next_data_index,
            s.sent.len(),
            s.pending_marker.is_some(),
            s.printed,
            s.closed,
        )
    };

    // Stop the controller service and our host-side tasks explicitly.
    ui.release_service();
    if !closed {
        svc.disconnect(sid);
        drop(svc);
        tokio::time::sleep(Duration::from_millis(300)).await;
    } else {
        drop(svc);
    }
    hub_task.0.abort();
    match timeout(Duration::from_secs(1), &mut hub_task.0).await {
        // The accept loop only returns on normal endpoint shutdown.
        Ok(Ok(())) => {}
        Ok(Err(e)) if e.is_cancelled() => {}
        Ok(Err(_)) => errors.push("direct hub task failed".to_string()),
        Err(_) => errors.push("direct hub task cleanup timed out".to_string()),
    }
    router_task.0.abort();
    match timeout(Duration::from_secs(1), &mut router_task.0).await {
        // The router loop only returns on normal connection shutdown.
        Ok(Ok(())) => {}
        Ok(Err(e)) if e.is_cancelled() => {}
        Ok(Err(_)) => errors.push("host router task failed".to_string()),
        Err(_) => errors.push("host router task cleanup timed out".to_string()),
    }
    drop(hub_task);
    drop(router_task);
    drop(_hub);
    drop(_kick);
    host.conn.close(quinn::VarInt::from_u32(0), b"");
    drop(host);

    // Keep the broker resident while the clients stop and the trial seals.
    let clients_stopped = timeout(Duration::from_secs(2), async {
        loop {
            let st = broker.stats();
            if st.hosts == 0 && st.sessions == 0 && st.starting == 0 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await;
    if clients_stopped.is_err() {
        errors.push("broker clients did not stop before trial seal".to_string());
    }
    // Seal the trial and read the rejection counter in one critical section
    // after the clients stopped, so no pre-seal rejection can be missed.
    let sealed_rejected = trial.seal_and_report();
    if sealed_rejected != 0 {
        errors.push(format!(
            "loopback trial rejected {sealed_rejected} datagrams before seal"
        ));
    }
    // The clients are stopped: ask the broker accept loop to stop accepting,
    // drain its connection tasks, and return all of their join outcomes.
    let _ = broker_stop_tx.send(());
    match timeout(Duration::from_secs(1), &mut broker_task).await {
        Ok(Ok(Ok(()))) => {}
        Ok(Ok(Err(e))) => errors.push(format!("broker accept task failed: {e}")),
        Ok(Err(e)) if e.is_panic() => {
            errors.push("broker accept task panicked".to_string());
        }
        Ok(Err(_)) => errors.push("broker accept task failed".to_string()),
        Err(_) => {
            // Any outer timeout is a failure recorded before abort/reap; the
            // forced cancellation below is cleanup only and never success.
            errors.push("broker accept task did not stop before the deadline".to_string());
            broker_task.abort();
            match timeout(Duration::from_secs(1), &mut broker_task).await {
                // The task may have finished just as the deadline expired.
                Ok(Ok(Ok(()))) => {}
                Ok(Ok(Err(e))) => errors.push(format!("broker accept task failed: {e}")),
                // Abort was intentional; accept only cancellation, never panic.
                Ok(Err(e)) if e.is_cancelled() => {}
                Ok(Err(_)) => errors.push("broker accept task failed".to_string()),
                Err(_) => errors.push("broker accept task cleanup timed out".to_string()),
            }
        }
    }
    drop(broker);

    // Re-read failures recorded while cleanup was in progress (for example a
    // late SessionEvent::Closed with an unexpected reason) before reporting
    // success.
    let late_state_failure = ui.state.lock().unwrap().failure.clone();

    if let Err(e) = outcome {
        errors.push(e);
    }
    if let Err(e) = pump_result {
        errors.push(e);
    }
    if let Err(e) = input_result {
        errors.push(e);
    }
    if let Some(e) = late_state_failure.or(state_failure) {
        errors.push(e);
    }
    if !complete || measured != MEASURED_FRAMES || next_data_index != TOTAL_FRAMES {
        errors.push(format!(
            "probe incomplete: {measured}/{MEASURED_FRAMES} measured frames, {next_data_index}/{TOTAL_FRAMES} total"
        ));
    }
    if pending_sent != 0 {
        errors.push(format!("{pending_sent} sent frames were never delivered"));
    }
    if pending_marker {
        errors.push("final path marker was never matched to a packet".to_string());
    }
    if printed != TOTAL_FRAMES {
        errors.push(format!(
            "printed {printed} frame lines != {TOTAL_FRAMES}"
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
    if let Some(e) = report_error {
        errors.push(e);
    }

    if errors.is_empty() && out.emit("WAN_COMPLETE").is_err() {
        errors.push("printing WAN_COMPLETE failed".to_string());
    }
    if let Err(e) = output_harness.finish() {
        errors.push(e);
    }
    if !errors.is_empty() {
        panic!("local wan probe failed: {}", errors.join("; "));
    }
}

#[test]
#[ignore = "dedicated-process loopback WAN transport probe; run in its own process"]
fn local_wan_probe() {
    let previous_hook = std::panic::take_hook();
    // Log only this probe's own static messages; raw panic payloads from
    // internal tasks are suppressed for the duration of this dedicated test.
    std::panic::set_hook(Box::new(|info| {
        let payload = info.payload();
        let msg = payload
            .downcast_ref::<&str>()
            .copied()
            .or_else(|| payload.downcast_ref::<String>().map(String::as_str));
        if let Some(msg) = msg {
            if msg.starts_with("local wan probe") {
                eprintln!("{msg}");
            }
        }
    }));
    let outcome = std::panic::catch_unwind(|| {
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(4)
            .enable_all()
            .build()
            .unwrap_or_else(|_| panic!("local wan probe: runtime start failed"));
        runtime.block_on(run_wan_probe())
    });
    // Restore the previous hook only after the unwind has been caught, never
    // from Drop while the panic hook itself is running.
    std::panic::set_hook(previous_hook);
    if let Err(payload) = outcome {
        let raw = payload
            .downcast_ref::<&str>()
            .copied()
            .or_else(|| payload.downcast_ref::<String>().map(String::as_str));
        let message = match raw {
            Some(message) if message.starts_with("local wan probe") => message.to_string(),
            _ => {
                // The sanitized hook suppresses other payloads; report the fixed
                // classification once without exposing arbitrary panic details.
                eprintln!("local wan probe panicked");
                "local wan probe panicked".to_string()
            }
        };
        std::panic::resume_unwind(Box::new(message));
    }
}
