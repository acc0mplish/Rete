//! `test-hooks` only: deterministic receive shaping for isolated local-loopback trials (not a production feature).
//!
//! [`configure`] must be called once after [`super::local_trial::install`] and before any peer registration.
//! Shaping applies only to datagrams received by the registered local QUIC socket: sends are still delegated
//! directly under existing constraints, without changing content.
//! The direct path delays each receive step by RTT/2; the relay path delays RTT/4 at the broker's `to_relay`
//! and the client's `from_relay` each. Loss is split across the independent receive steps to match the
//! per-direction target probability, and jitter at each step is symmetric uniform with half the upper bound.
//! Before [`begin`], datagrams pass through unchanged (handshake and route warmup are unaffected); afterwards
//! they enter a bounded queue and are delivered by monotonic deadline.

use std::cmp::{Ordering, Reverse};
use std::collections::BinaryHeap;
use std::future::Future;
use std::io::{self, IoSliceMut};
use std::net::SocketAddr;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering as MemOrdering};
use std::sync::{Arc, Mutex, OnceLock};
use std::task::{Context, Poll};
use std::time::Duration;

use quinn::udp::{RecvMeta, Transmit};
use quinn::{AsyncUdpSocket, UdpPoller};

use super::local_trial;

const LEG_DIRECT: usize = 0;
const LEG_TO_RELAY: usize = 1;
const LEG_FROM_RELAY: usize = 2;
const LEG_NAMES: [&str; 3] = ["direct", "to_relay", "from_relay"];
const PROFILES: [(u64, u64, u64); 5] = [
    (5, 0, 0),
    (40, 1, 5),
    (80, 10, 15),
    (240, 15, 10),
    (240, 20, 12),
];
const MAX_QUEUE_ENTRIES: usize = 4096;
const MAX_QUEUE_BYTES: usize = 16 * 1024 * 1024;
const MAX_INNER_POLLS: usize = 64;
const MAX_DATAGRAMS_PER_WAKE: usize = 256;
const SCRATCH_BYTES: usize = 256 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Report {
    pub leg: &'static str,
    pub received: u64,
    pub dropped: u64,
    pub delivered: u64,
    pub bytes: u64,
    pub delayed_us: u64,
    pub target_us: u64,
    pub max_us: u64,
    pub overflow: u64,
}

#[derive(Clone, Copy)]
struct Counters {
    received: u64,
    dropped: u64,
    delivered: u64,
    bytes: u64,
    delayed_us: u64,
    target_us: u64,
    max_us: u64,
    overflow: u64,
}

impl Counters {
    const ZERO: Self = Self {
        received: 0,
        dropped: 0,
        delivered: 0,
        bytes: 0,
        delayed_us: 0,
        target_us: 0,
        max_us: 0,
        overflow: 0,
    };
}

/// A single short-lived lock covers all counters: `report()` reads a consistent snapshot in one critical
/// section, and each update group is applied together only under the lock.
/// Critical sections only perform integer arithmetic, never span poll/wake/I/O, and do not nest with other counter locks.
static STATS: Mutex<[Counters; 3]> = Mutex::new([Counters::ZERO; 3]);

fn with_counters<R>(f: impl FnOnce(&mut [Counters; 3]) -> R) -> R {
    let mut guard = STATS.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    f(&mut guard)
}
static CONFIG: OnceLock<Config> = OnceLock::new();
static ACTIVE: AtomicBool = AtomicBool::new(false);
/// Serializes the [`begin`] activation barrier against in-flight unshaped polls.
static ACTIVE_BARRIER: Mutex<()> = Mutex::new(());
static NEXT_SOCKET: AtomicU64 = AtomicU64::new(0);

#[derive(Clone, Copy)]
struct LegPlan {
    base_us: u64,
    /// Symmetric jitter upper bound (per step, microseconds).
    jitter_us: u64,
    loss: f64,
}

#[derive(Clone, Copy)]
struct Config {
    relay: SocketAddr,
    seed: u64,
    direct: LegPlan,
    relay_leg: LegPlan,
}

/// Configuration accepts only profiles 0..=4 and must be called once after `local_trial::install(relay)` and before any peer registration.
pub fn configure(profile: u8, seed: u64, relay: SocketAddr) -> io::Result<()> {
    if CONFIG.get().is_some() {
        return Err(io::Error::new(
            io::ErrorKind::AlreadyExists,
            "local delay is already configured",
        ));
    }
    let Some(&(rtt_ms, loss_permille, jitter_ms)) = PROFILES.get(profile as usize) else {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "unknown local delay profile",
        ));
    };
    let relay = super::canonical(relay);
    let installed = local_trial::validate_connect(&relay.to_string(), true)?
        .ok_or_else(|| io::Error::new(io::ErrorKind::NotConnected, "local trial is not installed"))?;
    if installed != relay {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "relay does not match installed local trial",
        ));
    }
    let rtt_us = rtt_ms * 1000;
    let jitter_us = jitter_ms * 1000;
    let target_loss = loss_permille as f64 / 1000.0;
    let relay_loss = if loss_permille == 0 {
        0.0
    } else {
        1.0 - (1.0 - target_loss).sqrt()
    };
    let config = Config {
        relay,
        seed,
        direct: LegPlan {
            base_us: rtt_us / 2,
            jitter_us,
            loss: target_loss,
        },
        relay_leg: LegPlan {
            base_us: rtt_us / 4,
            jitter_us: jitter_us / 2,
            loss: relay_loss,
        },
    };
    CONFIG.set(config).map_err(|_| {
        io::Error::new(
            io::ErrorKind::AlreadyExists,
            "local delay is already configured",
        )
    })
}

/// Wraps a client endpoint socket whose ownership has been registered. When unconfigured, returns the same Arc unchanged.
pub(super) fn wrap_client(socket: Arc<dyn AsyncUdpSocket>) -> Arc<dyn AsyncUdpSocket> {
    let Some(&config) = CONFIG.get() else {
        return socket;
    };
    let wrapped: Arc<dyn AsyncUdpSocket> = Arc::new(ShaperSocket::new(socket, Mode::Client, config));
    wrapped
}

/// Wraps the in-process broker socket: requires configuration, an installed trial, and a broker local
/// address equal to the configured relay address.
/// Both receives and sends are constrained by `local_trial`'s live endpoints.
pub fn wrap_broker(socket: Arc<dyn AsyncUdpSocket>) -> io::Result<Arc<dyn AsyncUdpSocket>> {
    let Some(&config) = CONFIG.get() else {
        return Err(io::Error::new(
            io::ErrorKind::NotConnected,
            "local delay is not configured",
        ));
    };
    let installed = local_trial::validate_connect(&config.relay.to_string(), true)?
        .ok_or_else(|| io::Error::new(io::ErrorKind::NotConnected, "local trial is not installed"))?;
    if installed != config.relay {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "relay does not match installed local trial",
        ));
    }
    if super::canonical(socket.local_addr()?) != config.relay {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "broker socket is not bound to the configured relay",
        ));
    }
    let wrapped: Arc<dyn AsyncUdpSocket> = Arc::new(ShaperSocket::new(socket, Mode::Broker, config));
    Ok(wrapped)
}

/// Enables receive delay after authentication and route warmup complete; only datagrams arriving afterwards are shaped and counted.
pub fn begin() -> io::Result<()> {
    if CONFIG.get().is_none() {
        return Err(io::Error::new(
            io::ErrorKind::NotConnected,
            "local delay is not configured",
        ));
    }
    let _barrier = ACTIVE_BARRIER
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    ACTIVE.store(true, MemOrdering::Release);
    Ok(())
}

/// Returns aggregate counters for the `direct`, `to_relay`, and `from_relay` paths; empty when unconfigured.
pub fn report() -> Vec<Report> {
    if CONFIG.get().is_none() {
        return Vec::new();
    }
    with_counters(|counters| {
        (0..LEG_NAMES.len())
            .map(|i| {
                let s = &counters[i];
                Report {
                    leg: LEG_NAMES[i],
                    received: s.received,
                    dropped: s.dropped,
                    delivered: s.delivered,
                    bytes: s.bytes,
                    delayed_us: s.delayed_us,
                    target_us: s.target_us,
                    max_us: s.max_us,
                    overflow: s.overflow,
                }
            })
            .collect()
    })
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Mode {
    Client,
    Broker,
}

const SPLITMIX_GAMMA: u64 = 0x9E37_79B9_7F4A_7C15;

fn mix64(mut z: u64) -> u64 {
    z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
    z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
    z ^ (z >> 31)
}

/// Non-cryptographic deterministic local PRNG (SplitMix64), seeded independently per socket and leg.
struct Rng {
    state: u64,
}

impl Rng {
    fn seeded(seed: u64, ordinal: u64, tag: u64) -> Self {
        let state = mix64(
            seed ^ ordinal.wrapping_mul(SPLITMIX_GAMMA) ^ tag.wrapping_mul(0xD1B5_4A32_D192_ED03),
        );
        Self { state }
    }

    fn next_u64(&mut self) -> u64 {
        self.state = self.state.wrapping_add(SPLITMIX_GAMMA);
        mix64(self.state)
    }

    fn unit(&mut self) -> f64 {
        (self.next_u64() >> 11) as f64 / 9_007_199_254_740_992.0
    }

    /// Uniform integer microseconds in the closed interval `[-bound_us, +bound_us]`.
    fn jitter(&mut self, bound_us: u64) -> i64 {
        if bound_us == 0 {
            return 0;
        }
        let span = bound_us * 2 + 1;
        (self.next_u64() % span) as i64 - bound_us as i64
    }
}

struct Queued {
    due: tokio::time::Instant,
    seq: u64,
    received: tokio::time::Instant,
    target_us: u64,
    leg: usize,
    /// Original metadata (address, ECN, dst_ip, etc.); only len/stride are overwritten on delivery.
    meta: RecvMeta,
    payload: Vec<u8>,
}

impl PartialEq for Queued {
    fn eq(&self, other: &Self) -> bool {
        self.due == other.due && self.seq == other.seq
    }
}

impl Eq for Queued {}

impl PartialOrd for Queued {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl Ord for Queued {
    fn cmp(&self, other: &Self) -> Ordering {
        self.due
            .cmp(&other.due)
            .then_with(|| self.seq.cmp(&other.seq))
    }
}

struct SocketState {
    heap: BinaryHeap<Reverse<Queued>>,
    queued_bytes: usize,
    seq: u64,
    scratch: Vec<u8>,
    direct_rng: Rng,
    relay_rng: Rng,
    timer: Option<(Pin<Box<tokio::time::Sleep>>, tokio::time::Instant)>,
}

struct ShaperSocket {
    inner: Arc<dyn AsyncUdpSocket>,
    mode: Mode,
    relay: SocketAddr,
    state: Mutex<SocketState>,
}

impl std::fmt::Debug for ShaperSocket {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ShaperSocket")
            .field("mode", &self.mode)
            .finish_non_exhaustive()
    }
}

fn micros_u64(d: Duration) -> u64 {
    d.as_micros().min(u64::MAX as u128) as u64
}

struct Ingress<'a> {
    heap: &'a mut BinaryHeap<Reverse<Queued>>,
    queued_bytes: &'a mut usize,
    seq: &'a mut u64,
    rng: &'a mut Rng,
    plan: LegPlan,
    leg: usize,
}

impl Ingress<'_> {
    fn accept(&mut self, chunk: &[u8], meta: &RecvMeta) {
        if self.plan.loss > 0.0 && self.rng.unit() < self.plan.loss {
            with_counters(|counters| {
                let s = &mut counters[self.leg];
                s.received += 1;
                s.bytes += chunk.len() as u64;
                s.dropped += 1;
            });
            return;
        }
        let jitter = self.rng.jitter(self.plan.jitter_us);
        let delay_us = if jitter >= 0 {
            self.plan.base_us.saturating_add(jitter as u64)
        } else {
            self.plan.base_us.saturating_sub(jitter.unsigned_abs())
        };
        let new_bytes = (*self.queued_bytes).saturating_add(chunk.len());
        if self.heap.len() >= MAX_QUEUE_ENTRIES || new_bytes > MAX_QUEUE_BYTES {
            with_counters(|counters| {
                let s = &mut counters[self.leg];
                s.received += 1;
                s.bytes += chunk.len() as u64;
                s.overflow += 1;
            });
            return;
        }
        let now = tokio::time::Instant::now();
        let seq = *self.seq;
        *self.seq = seq.wrapping_add(1);
        let template = meta.clone();
        self.heap.push(Reverse(Queued {
            due: now + Duration::from_micros(delay_us),
            seq,
            received: now,
            target_us: delay_us,
            leg: self.leg,
            meta: RecvMeta {
                len: chunk.len(),
                stride: chunk.len(),
                ..template
            },
            payload: chunk.to_vec(),
        }));
        *self.queued_bytes = new_bytes;
        with_counters(|counters| {
            let s = &mut counters[self.leg];
            s.received += 1;
            s.bytes += chunk.len() as u64;
        });
    }
}

fn deliver_due(
    st: &mut SocketState,
    bufs: &mut [IoSliceMut<'_>],
    metas: &mut [RecvMeta],
    slots: usize,
) -> usize {
    let now = tokio::time::Instant::now();
    let mut out = 0usize;
    while out < slots {
        let Some(top) = st.heap.peek() else {
            break;
        };
        if top.0.due > now {
            break;
        }
        let Some(Reverse(entry)) = st.heap.pop() else {
            break;
        };
        st.queued_bytes = st.queued_bytes.saturating_sub(entry.payload.len());
        let dst = &mut bufs[out];
        if entry.payload.len() > dst.len() {
            with_counters(|counters| counters[entry.leg].overflow += 1);
            continue;
        }
        dst[..entry.payload.len()].copy_from_slice(&entry.payload);
        metas[out] = RecvMeta {
            len: entry.payload.len(),
            stride: entry.payload.len(),
            ..entry.meta
        };
        out += 1;
        let realized = tokio::time::Instant::now().saturating_duration_since(entry.received);
        let realized_us = micros_u64(realized);
        with_counters(|counters| {
            let s = &mut counters[entry.leg];
            s.delivered += 1;
            s.delayed_us += realized_us;
            s.target_us += entry.target_us;
            s.max_us = s.max_us.max(realized_us);
        });
    }
    if st.heap.is_empty() {
        st.timer = None;
    }
    out
}

fn poll_timer(st: &mut SocketState, cx: &mut Context<'_>) -> Poll<()> {
    let due = st.heap.peek().map(|top| top.0.due);
    let Some(due) = due else {
        st.timer = None;
        return Poll::Ready(());
    };
    let reuse = st
        .timer
        .as_ref()
        .is_some_and(|(_, deadline)| *deadline == due);
    if !reuse {
        st.timer = Some((Box::pin(tokio::time::sleep_until(due)), due));
    }
    let Some((sleep, _)) = st.timer.as_mut() else {
        return Poll::Ready(());
    };
    let polled = sleep.as_mut().poll(cx);
    match polled {
        Poll::Ready(()) => {
            st.timer = None;
            Poll::Ready(())
        }
        Poll::Pending => Poll::Pending,
    }
}

fn ready_with_timer(
    st: &mut SocketState,
    cx: &mut Context<'_>,
    out: usize,
) -> Poll<io::Result<usize>> {
    if !st.heap.is_empty() && poll_timer(st, cx).is_ready() {
        cx.waker().wake_by_ref();
    }
    Poll::Ready(Ok(out))
}

impl ShaperSocket {
    fn new(inner: Arc<dyn AsyncUdpSocket>, mode: Mode, config: Config) -> Self {
        let ordinal = NEXT_SOCKET.fetch_add(1, MemOrdering::Relaxed);
        let relay_tag = match mode {
            Mode::Client => (LEG_FROM_RELAY + 1) as u64,
            Mode::Broker => (LEG_TO_RELAY + 1) as u64,
        };
        Self {
            inner,
            mode,
            relay: config.relay,
            state: Mutex::new(SocketState {
                heap: BinaryHeap::new(),
                queued_bytes: 0,
                seq: 0,
                scratch: vec![0u8; SCRATCH_BYTES],
                direct_rng: Rng::seeded(config.seed, ordinal, (LEG_DIRECT + 1) as u64),
                relay_rng: Rng::seeded(config.seed, ordinal, relay_tag),
                timer: None,
            }),
        }
    }

    /// Unshaped path before scheduling is enabled; the broker still validates sources via `local_trial`.
    fn poll_unshaped(
        &self,
        cx: &mut Context<'_>,
        bufs: &mut [IoSliceMut<'_>],
        metas: &mut [RecvMeta],
    ) -> Poll<io::Result<usize>> {
        if self.mode == Mode::Client {
            return self.inner.poll_recv(cx, bufs, metas);
        }
        for _ in 0..MAX_INNER_POLLS {
            let n = match self.inner.poll_recv(cx, bufs, metas) {
                Poll::Pending => return Poll::Pending,
                Poll::Ready(Err(e)) => return Poll::Ready(Err(e)),
                Poll::Ready(Ok(n)) => n,
            };
            let kept = local_trial::filter_recv(bufs, metas, n);
            if kept == 0 && n != 0 {
                continue;
            }
            return Poll::Ready(Ok(kept));
        }
        cx.waker().wake_by_ref();
        Poll::Pending
    }

    fn poll_active(
        &self,
        cx: &mut Context<'_>,
        bufs: &mut [IoSliceMut<'_>],
        metas: &mut [RecvMeta],
        config: Config,
    ) -> Poll<io::Result<usize>> {
        let slots = bufs.len().min(metas.len());
        if slots == 0 {
            return Poll::Ready(Ok(0));
        }
        let mut guard = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let st = &mut *guard;

        // Deliver due queue entries first so continuous arrivals cannot starve them.
        let out = deliver_due(st, bufs, metas, slots);
        if out > 0 {
            return ready_with_timer(st, cx, out);
        }

        let mut budget = MAX_DATAGRAMS_PER_WAKE;
        let mut polls = 0usize;
        let mut wake_self = false;
        let mut inner_err: Option<io::Error> = None;

        while budget > 0 && polls < MAX_INNER_POLLS {
            polls += 1;
            let mut slot_meta = [RecvMeta::default()];
            let polled = {
                let mut slot_buf = [IoSliceMut::new(&mut st.scratch[..])];
                match self.inner.poll_recv(cx, &mut slot_buf, &mut slot_meta) {
                    Poll::Ready(Ok(n)) if n > 0 && self.mode == Mode::Broker => {
                        let kept = local_trial::filter_recv(&mut slot_buf, &mut slot_meta, n);
                        Poll::Ready(Ok((n, kept)))
                    }
                    Poll::Ready(Ok(n)) => Poll::Ready(Ok((n, n))),
                    Poll::Ready(Err(e)) => Poll::Ready(Err(e)),
                    Poll::Pending => Poll::Pending,
                }
            };
            match polled {
                Poll::Pending => break,
                Poll::Ready(Err(e)) => {
                    inner_err = Some(e);
                    break;
                }
                Poll::Ready(Ok((0, _))) => {
                    wake_self = true;
                    break;
                }
                Poll::Ready(Ok((_, 0))) => continue,
                Poll::Ready(Ok(_)) => {
                    let meta = slot_meta[0].clone();
                    let src = meta.addr;
                    let len = meta.len.min(st.scratch.len());
                    let stride = meta.stride;
                    let is_relay_src = super::canonical(src) == self.relay;
                    let (leg, plan) = match self.mode {
                        Mode::Broker => (LEG_TO_RELAY, config.relay_leg),
                        Mode::Client if is_relay_src => (LEG_FROM_RELAY, config.relay_leg),
                        Mode::Client => (LEG_DIRECT, config.direct),
                    };
                    let SocketState {
                        heap,
                        queued_bytes,
                        seq,
                        scratch,
                        direct_rng,
                        relay_rng,
                        ..
                    } = &mut *st;
                    let rng = if self.mode == Mode::Broker || leg == LEG_FROM_RELAY {
                        &mut *relay_rng
                    } else {
                        &mut *direct_rng
                    };
                    let mut ingress = Ingress {
                        heap,
                        queued_bytes,
                        seq,
                        rng,
                        plan,
                        leg,
                    };
                    let data: &[u8] = &scratch[..len];
                    if len == 0 {
                        ingress.accept(&[], &meta);
                        budget = budget.saturating_sub(1);
                    } else {
                        // Split GRO coalesced data into individual datagrams by stride, preserving payload as-is.
                        let step = if stride == 0 || stride >= len {
                            len
                        } else {
                            stride
                        };
                        for chunk in data.chunks(step) {
                            ingress.accept(chunk, &meta);
                            budget = budget.saturating_sub(1);
                        }
                    }
                }
            }
        }

        if budget == 0 || polls >= MAX_INNER_POLLS {
            wake_self = true;
        }
        if let Some(e) = inner_err {
            return Poll::Ready(Err(e));
        }

        let mut attempts = 0u8;
        loop {
            let out = deliver_due(st, bufs, metas, slots);
            if out > 0 {
                return ready_with_timer(st, cx, out);
            }
            if st.heap.is_empty() {
                st.timer = None;
                break;
            }
            if poll_timer(st, cx).is_ready() {
                attempts += 1;
                if attempts < 4 {
                    continue;
                }
                wake_self = true;
            }
            break;
        }
        if wake_self {
            cx.waker().wake_by_ref();
        }
        Poll::Pending
    }
}

impl AsyncUdpSocket for ShaperSocket {
    fn create_io_poller(self: Arc<Self>) -> Pin<Box<dyn UdpPoller>> {
        self.inner.clone().create_io_poller()
    }

    fn try_send(&self, transmit: &Transmit) -> io::Result<()> {
        match self.mode {
            // The client's inner PunchSocket already holds the guarded_send check, so do not lock twice.
            Mode::Client => self.inner.try_send(transmit),
            Mode::Broker => {
                local_trial::guarded_send(transmit.destination, || self.inner.try_send(transmit))
            }
        }
    }

    fn poll_recv(
        &self,
        cx: &mut Context<'_>,
        bufs: &mut [IoSliceMut<'_>],
        metas: &mut [RecvMeta],
    ) -> Poll<io::Result<usize>> {
        if !ACTIVE.load(MemOrdering::Acquire) {
            let barrier = ACTIVE_BARRIER
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            // Recheck after taking the lock: if begin() already activated the
            // shaper, this datagram must take the shaped path.
            if !ACTIVE.load(MemOrdering::Acquire) {
                return self.poll_unshaped(cx, bufs, metas);
            }
            drop(barrier);
        }
        let Some(&config) = CONFIG.get() else {
            return self.poll_unshaped(cx, bufs, metas);
        };
        self.poll_active(cx, bufs, metas, config)
    }

    fn local_addr(&self) -> io::Result<SocketAddr> {
        self.inner.local_addr()
    }

    fn max_transmit_segments(&self) -> usize {
        1
    }

    fn max_receive_segments(&self) -> usize {
        1
    }

    fn may_fragment(&self) -> bool {
        self.inner.may_fragment()
    }
}
