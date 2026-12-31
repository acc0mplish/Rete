//! Real host watermark application reports.
//!
//! A report is issued only after the actual encoder accepts a frame produced for
//! the current display/session. Preview receipts in `session_watermark::receipt`
//! live in a separate book and can never create an applied report here.

#![forbid(unsafe_code)]

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use rete_link::host::Outbox;
use rete_proto::session::HostMsg;

use rete_link::watermark_wire;

/// Proof carried by a real host report. Distinct from preview-only receipts.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Proof {
    RealEncoderAccepted,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ApplicationReport {
    organization: u64,
    session_reference: u64,
    display: u32,
    generation: u64,
    frame: u64,
    trace: u64,
    observed_at: u64,
    expires_at: u64,
    applied: bool,
    proof: Proof,
}

impl ApplicationReport {
    pub fn organization(&self) -> u64 {
        self.organization
    }
    pub fn session_reference(&self) -> u64 {
        self.session_reference
    }
    pub fn display(&self) -> u32 {
        self.display
    }
    pub fn generation(&self) -> u64 {
        self.generation
    }
    pub fn frame(&self) -> u64 {
        self.frame
    }
    pub fn trace(&self) -> u64 {
        self.trace
    }
    pub fn observed_at(&self) -> u64 {
        self.observed_at
    }
    pub fn expires_at(&self) -> u64 {
        self.expires_at
    }
    pub fn applied(&self) -> bool {
        self.applied
    }
    pub fn proof(&self) -> Proof {
        self.proof
    }
    /// Backward time before observation is rejected as stale.
    pub fn is_valid_at(&self, now: u64) -> bool {
        now >= self.observed_at && now < self.expires_at
    }
    /// Host-relative lifetime of this report (`expires_at - observed_at`).
    pub fn ttl(&self) -> u64 {
        self.expires_at.saturating_sub(self.observed_at)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct SessionKey {
    organization: u64,
    session_reference: u64,
}

struct Track {
    session: SessionKey,
    generation: u64,
    frame: u64,
    report: Option<ApplicationReport>,
}

impl Track {
    fn new(session: SessionKey) -> Self {
        Self {
            session,
            generation: 1,
            frame: 0,
            report: None,
        }
    }

    fn invalidate(&mut self) {
        self.generation = self.generation.saturating_add(1);
        self.report = None;
    }
}

/// Per-display real encoder acceptance state for one host session/connection.
pub struct ApplicationBook {
    ttl: u64,
    displays: HashMap<u32, Track>,
}

impl ApplicationBook {
    /// `ttl` is measured in caller-supplied monotonic ticks and must be non-zero.
    pub fn new(ttl: u64) -> Self {
        assert!(ttl > 0, "report ttl must be non-zero");
        Self {
            ttl,
            displays: HashMap::new(),
        }
    }

    /// Record a frame accepted by the real encoder. `trace` is `Some` only when
    /// the watermark was composed into that real frame. A new frame replaces the
    /// previous report; session, display, encoder or policy changes bump the
    /// generation.
    pub fn encoded(
        &mut self,
        display: u32,
        organization: u64,
        session_reference: u64,
        trace: Option<u64>,
        now: u64,
    ) -> ApplicationReport {
        let ttl = self.ttl;
        let key = SessionKey {
            organization,
            session_reference,
        };
        let track = self
            .displays
            .entry(display)
            .or_insert_with(|| Track::new(key));
        if track.session != key {
            track.session = key;
            track.invalidate();
        } else if track.report.is_some_and(|report| !report.is_valid_at(now)) {
            track.invalidate();
        } else {
            track.report = None;
        }
        let trace = trace.filter(|trace| *trace > 0 && organization > 0);
        let applied = trace.is_some();
        track.frame = track.frame.saturating_add(1);
        let report = ApplicationReport {
            organization,
            session_reference,
            display,
            generation: track.generation,
            frame: track.frame,
            trace: trace.unwrap_or(0),
            observed_at: now,
            expires_at: now.saturating_add(ttl),
            applied,
            proof: Proof::RealEncoderAccepted,
        };
        track.report = Some(report);
        report
    }

    /// Current, unexpired report for a display. Expired reports are withdrawn.
    pub fn report(&mut self, display: u32, now: u64) -> Option<ApplicationReport> {
        let track = self.displays.get_mut(&display)?;
        let report = track.report?;
        if !report.is_valid_at(now) {
            track.invalidate();
            return None;
        }
        Some(report)
    }

    /// Refresh the observation window of the current report before a heartbeat
    /// or delayed delivery without changing its generation, frame or trace.
    /// Invalid/expired reports are withdrawn and advance the generation.
    pub fn touch(&mut self, display: u32, now: u64) -> Option<ApplicationReport> {
        let ttl = self.ttl;
        let track = self.displays.get_mut(&display)?;
        let mut report = track.report?;
        if !report.is_valid_at(now) {
            track.invalidate();
            return None;
        }
        report.observed_at = now;
        report.expires_at = now.saturating_add(ttl);
        track.report = Some(report);
        Some(report)
    }

    /// Current generation for a display, including tracks whose report was
    /// withdrawn or expired. Used to reject stale queued publications.
    pub fn generation(&self, display: u32) -> Option<u64> {
        self.displays.get(&display).map(|track| track.generation)
    }

    /// Withdraw one display (display change, encoder rebuild or policy revoke).
    pub fn withdraw(&mut self, display: u32) -> Option<(u32, u64)> {
        let track = self.displays.get_mut(&display)?;
        track.invalidate();
        Some((display, track.generation))
    }

    /// Withdraw every display (session end, display topology change, view-only).
    pub fn withdraw_all(&mut self) -> Vec<(u32, u64)> {
        let mut withdrawn = Vec::new();
        for (&display, track) in self.displays.iter_mut() {
            track.invalidate();
            withdrawn.push((display, track.generation));
        }
        withdrawn
    }

    /// Drop all per-display state when the host session ends.
    pub fn end(&mut self) {
        self.displays.clear();
    }
}

/// Trusted real watermark policy for the current host session.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct WatermarkPolicy {
    organization: u64,
    session_reference: u64,
    trace: u64,
}

impl WatermarkPolicy {
    pub fn new(organization: u64, session_reference: u64, trace: u64) -> Option<Self> {
        (organization > 0 && session_reference > 0 && trace > 0 && trace <= u32::MAX as u64)
            .then_some(Self {
                organization,
                session_reference,
                trace,
            })
    }

    /// Explicit real-run opt-in: `RETE_SESSION_WATERMARK=<organization>:<trace>`.
    /// The host session id is used as the non-identifying session reference.
    pub fn from_env(session_reference: u64) -> Option<Self> {
        let raw = std::env::var("RETE_SESSION_WATERMARK").ok()?;
        let (organization, trace) = raw.split_once(':')?;
        let organization = organization.parse().ok()?;
        let trace = trace.parse().ok()?;
        Self::new(organization, session_reference, trace)
    }

    pub fn organization(&self) -> u64 {
        self.organization
    }
    pub fn session_reference(&self) -> u64 {
        self.session_reference
    }
    pub fn trace(&self) -> u64 {
        self.trace
    }
}

const DIGITS: [[u8; 5]; 10] = [
    [7, 5, 5, 5, 7],
    [2, 6, 2, 2, 7],
    [7, 1, 7, 4, 7],
    [7, 1, 7, 1, 7],
    [5, 5, 7, 1, 1],
    [7, 4, 7, 1, 7],
    [7, 4, 7, 5, 7],
    [7, 1, 2, 2, 2],
    [7, 5, 7, 5, 7],
    [7, 5, 7, 1, 7],
];
const SCALE: usize = 3;
const TILE_HEIGHT: usize = 7 * SCALE;
const GAP: usize = 4 * SCALE;

/// Compose the repeated trace digits onto an opaque BGRA frame in place.
/// Returns false without touching pixels when the frame cannot carry a mark.
pub fn paint_trace(bytes: &mut [u8], width: usize, height: usize, trace: u64) -> bool {
    let Ok(number) = u32::try_from(trace) else {
        return false;
    };
    if number == 0 {
        return false;
    }
    let Some(row_bytes) = width.checked_mul(4) else {
        return false;
    };
    let Some(length) = row_bytes.checked_mul(height) else {
        return false;
    };
    if row_bytes == 0 || height == 0 || bytes.len() < length {
        return false;
    }
    let stride = row_bytes;
    let number = number.to_string();
    let digits = number.as_bytes();
    let tile_width = (1 + 4 * digits.len()) * SCALE;
    if width < tile_width || height < TILE_HEIGHT {
        return false;
    }
    let positions = || {
        (0..=height - TILE_HEIGHT)
            .step_by(TILE_HEIGHT + GAP)
            .flat_map(move |y| {
                (0..=width - tile_width)
                    .step_by(tile_width + GAP)
                    .map(move |x| (x, y))
            })
    };
    if positions().nth(1).is_none() {
        return false;
    }
    for (x, y) in positions() {
        for row in y..y + TILE_HEIGHT {
            let start = row * stride + x * 4;
            if bytes[start..start + tile_width * 4]
                .chunks_exact(4)
                .any(|pixel| pixel[3] != 255)
            {
                return false;
            }
        }
    }
    for (x, y) in positions() {
        for dy in 0..TILE_HEIGHT {
            for dx in 0..tile_width {
                let (column, row) = (dx / SCALE, dy / SCALE);
                let ink = row > 0 && row < 6 && column > 0 && {
                    let offset = column - 1;
                    let glyph_column = offset % 4;
                    glyph_column < 3
                        && DIGITS[(digits[offset / 4] - b'0') as usize][row - 1]
                            & (4 >> glyph_column)
                            != 0
                };
                let pixel = (y + dy) * stride + (x + dx) * 4;
                bytes[pixel..pixel + 3].fill(if ink { 255 } else { 0 });
            }
        }
    }
    true
}

/// Latest outbound watermark state queued for one display. Only one desired
/// state is kept per display so per-frame encoding never floods the queue.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Desired {
    Report { display: u32, generation: u64 },
    Withdraw { display: u32, generation: u64 },
}

/// State last verified as queued to the session writer.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Sent {
    Report {
        generation: u64,
        applied: bool,
        trace: u64,
        sent_at: u64,
    },
    Withdraw {
        generation: u64,
    },
}

#[derive(Default)]
struct Link {
    pending: Option<Desired>,
    sent: Option<Sent>,
}

struct State {
    policy: Option<WatermarkPolicy>,
    book: ApplicationBook,
    ttl: u64,
    links: HashMap<u32, Link>,
    closed: bool,
}

impl State {
    /// Heartbeat interval is strictly below half the report TTL.
    fn heartbeat_interval(&self) -> u64 {
        (self.ttl / 3).max(1)
    }
}

struct Inner {
    out: Outbox,
    session_reference: u64,
    state: Mutex<State>,
}

/// Per-session host watermark runtime shared with every encoding pipeline.
#[derive(Clone)]
pub struct WatermarkSession {
    inner: Arc<Inner>,
}

impl WatermarkSession {
    pub fn new(
        out: Outbox,
        session_reference: u64,
        policy: Option<WatermarkPolicy>,
        ttl: u64,
    ) -> Self {
        let session_reference = if session_reference == 0 {
            1
        } else {
            session_reference
        };
        Self {
            inner: Arc::new(Inner {
                out,
                session_reference,
                state: Mutex::new(State {
                    policy,
                    book: ApplicationBook::new(ttl),
                    ttl,
                    links: HashMap::new(),
                    closed: false,
                }),
            }),
        }
    }

    /// Reference for diagnostics/tests; reports use the trusted policy value.
    pub fn session_reference(&self) -> u64 {
        self.inner.session_reference
    }

    pub fn policy_trace(&self) -> Option<u64> {
        self.inner
            .state
            .lock()
            .unwrap()
            .policy
            .as_ref()
            .map(WatermarkPolicy::trace)
    }

    /// Mark a copy of the real BGRA frame when a policy is active. Returns the
    /// trace number that was actually composed into the returned pixels.
    pub fn mark_pixels(&self, pixels: &[u8], width: u32, height: u32) -> Option<(Vec<u8>, u64)> {
        let trace = self.policy_trace()?;
        let (width, height) = (
            usize::try_from(width).ok()?,
            usize::try_from(height).ok()?,
        );
        let expected = width.checked_mul(height)?.checked_mul(4)?;
        if pixels.len() != expected {
            return None;
        }
        let mut bytes = pixels.to_vec();
        paint_trace(&mut bytes, width, height, trace).then_some((bytes, trace))
    }

    /// Record a frame that the real encoder accepted. Reports are emitted only
    /// when a watermark policy is configured and only on state/trace/generation
    /// change (or heartbeat/retry), all serialized under one lock with publish.
    pub fn accepted(&self, display: u32, applied_trace: Option<u64>, now: u64) {
        let mut state = self.inner.state.lock().unwrap();
        if state.closed {
            return;
        }
        let Some(policy) = state.policy else {
            // No configured policy: still flush pending withdrawals, never
            // create per-frame "not applied" chatter for ordinary sessions.
            flush(&self.inner.out, &mut state, now);
            return;
        };
        let trace = applied_trace.filter(|trace| *trace == policy.trace());
        let report = state.book.encoded(
            display,
            policy.organization(),
            policy.session_reference(),
            trace,
            now,
        );
        let link = state.links.entry(display).or_default();
        let same_state = matches!(
            link.sent,
            Some(Sent::Report {
                generation,
                applied,
                trace,
                ..
            }) if generation == report.generation()
                && applied == report.applied()
                && trace == report.trace()
        );
        let pending_report = matches!(link.pending, Some(Desired::Report { .. }));
        if !same_state || pending_report {
            link.pending = Some(Desired::Report {
                display,
                generation: report.generation(),
            });
        }
        flush(&self.inner.out, &mut state, now);
    }

    /// Periodic host heartbeat and retry. Emits a refreshed report at most once
    /// per `TTL / 3` while a proof is active and retries any publication whose
    /// queue enqueue previously failed.
    pub fn poll(&self, now: u64) {
        let mut state = self.inner.state.lock().unwrap();
        if state.closed {
            return;
        }
        let interval = state.heartbeat_interval();
        let mut displays: Vec<u32> = state.links.keys().copied().collect();
        displays.sort_unstable();
        for display in displays {
            let due = match state.links.get(&display).and_then(|link| link.sent) {
                Some(Sent::Report {
                    generation,
                    applied,
                    trace,
                    sent_at,
                }) if now.saturating_sub(sent_at) >= interval => Some((generation, applied, trace)),
                _ => None,
            };
            let Some((generation, applied, trace)) = due else {
                continue;
            };
            match state.book.report(display, now) {
                Some(report)
                    if report.generation() == generation
                        && report.applied() == applied
                        && report.trace() == trace =>
                {
                    state.links.get_mut(&display).unwrap().pending = Some(Desired::Report {
                        display,
                        generation,
                    });
                }
                Some(report) => {
                    state.links.get_mut(&display).unwrap().pending = Some(Desired::Report {
                        display,
                        generation: report.generation(),
                    });
                }
                None => {
                    if let Some(generation) = state.book.generation(display) {
                        state.links.get_mut(&display).unwrap().pending =
                            Some(Desired::Withdraw { display, generation });
                    }
                }
            }
        }
        flush(&self.inner.out, &mut state, now);
    }

    /// Withdraw one display (display change, encoder rebuild or policy revoke).
    pub fn invalidate(&self, display: u32) {
        let mut state = self.inner.state.lock().unwrap();
        if state.closed {
            return;
        }
        if let Some((display, generation)) = state.book.withdraw(display) {
            state.links.entry(display).or_default().pending =
                Some(Desired::Withdraw { display, generation });
            flush(&self.inner.out, &mut state, now_ms());
        }
    }

    /// Withdraw every display (session end, display topology change, view-only).
    pub fn withdraw_all(&self) {
        let mut state = self.inner.state.lock().unwrap();
        if state.closed {
            return;
        }
        queue_withdraw_all(&mut state);
        flush(&self.inner.out, &mut state, now_ms());
    }

    /// Policy revocation (for example entering view-only) withdraws every mark
    /// and stops new reports until a policy is configured again.
    pub fn revoke_policy(&self) {
        self.set_policy(None);
    }

    /// Changing policy invalidates/withdraws the previous proof under the same
    /// lock as report publication so a late acceptance cannot resurrect it.
    pub fn set_policy(&self, policy: Option<WatermarkPolicy>) {
        let mut state = self.inner.state.lock().unwrap();
        if state.policy == policy {
            return;
        }
        state.policy = policy;
        if state.closed {
            return;
        }
        let withdrawn = queue_withdraw_all(&mut state);
        if !withdrawn {
            return;
        }
        flush(&self.inner.out, &mut state, now_ms());
    }

    pub fn begin_session(&self) {
        let mut state = self.inner.state.lock().unwrap();
        state.book.end();
        state.links.clear();
    }

    pub fn end_session(&self) {
        let mut state = self.inner.state.lock().unwrap();
        if !state.closed {
            queue_withdraw_all(&mut state);
            flush(&self.inner.out, &mut state, now_ms());
        }
        state.book.end();
    }
}

/// Queue withdrawal for every display currently tracked by the book. Returns
/// true when at least one withdrawal was queued.
fn queue_withdraw_all(state: &mut State) -> bool {
    let withdrawn = state.book.withdraw_all();
    for (display, generation) in &withdrawn {
        state.links.entry(*display).or_default().pending = Some(Desired::Withdraw {
            display: *display,
            generation: *generation,
        });
    }
    !withdrawn.is_empty()
}

fn report_frame(report: &ApplicationReport) -> watermark_wire::Frame {
    watermark_wire::Frame::Report {
        organization: report.organization(),
        session_reference: report.session_reference(),
        display: report.display(),
        generation: report.generation(),
        frame: report.frame(),
        trace: report.trace(),
        applied: report.applied(),
        observed_at: report.observed_at(),
        expires_at: report.expires_at(),
        proof: watermark_wire::Proof::EncoderAccepted,
    }
}

fn publish(out: &Outbox, frame: &watermark_wire::Frame) -> Result<(), rete_link::host::SendError> {
    let payload = serde_json::to_vec(frame).map_err(|_| rete_link::host::SendError::TooLarge)?;
    let header = watermark_wire::Frame::header_for(payload);
    out.send(&HostMsg::ModuleBulk(header))
}

/// Publish every pending state under the already held state lock. A failed
/// enqueue leaves the desired state pending and never marks it as sent.
fn flush(out: &Outbox, state: &mut State, now: u64) {
    if state.closed {
        return;
    }
    let mut displays: Vec<u32> = state.links.keys().copied().collect();
    displays.sort_unstable();
    for display in displays {
        let Some(pending) = state.links.get(&display).and_then(|link| link.pending) else {
            continue;
        };
        let (frame, sent) = match pending {
            Desired::Report {
                display,
                generation,
            } => {
                if state.policy.is_none() {
                    let generation = state.book.generation(display).unwrap_or(generation);
                    state.links.get_mut(&display).unwrap().pending =
                        Some(Desired::Withdraw { display, generation });
                    (
                        watermark_wire::Frame::Withdraw {
                            display,
                            generation,
                        },
                        Sent::Withdraw { generation },
                    )
                } else {
                    match state.book.touch(display, now) {
                        Some(report)
                            if report.generation() == generation
                                && state.book.generation(display) == Some(generation) =>
                        {
                            (
                                report_frame(&report),
                                Sent::Report {
                                    generation: report.generation(),
                                    applied: report.applied(),
                                    trace: report.trace(),
                                    sent_at: now,
                                },
                            )
                        }
                        Some(report) => {
                            // A queued report for an older generation is stale;
                            // replace it with the current book state.
                            let generation = report.generation();
                            state.links.get_mut(&display).unwrap().pending =
                                Some(Desired::Report { display, generation });
                            (
                                report_frame(&report),
                                Sent::Report {
                                    generation,
                                    applied: report.applied(),
                                    trace: report.trace(),
                                    sent_at: now,
                                },
                            )
                        }
                        None => {
                            let generation = state
                                .book
                                .generation(display)
                                .unwrap_or(generation.saturating_add(1));
                            state.links.get_mut(&display).unwrap().pending =
                                Some(Desired::Withdraw { display, generation });
                            (
                                watermark_wire::Frame::Withdraw {
                                    display,
                                    generation,
                                },
                                Sent::Withdraw { generation },
                            )
                        }
                    }
                }
            }
            Desired::Withdraw {
                display,
                generation,
            } => {
                let generation = state
                    .book
                    .generation(display)
                    .map_or(generation, |current| current.max(generation));
                if state.links.get(&display).and_then(|link| link.pending)
                    != Some(Desired::Withdraw {
                        display,
                        generation,
                    })
                {
                    state.links.get_mut(&display).unwrap().pending = Some(Desired::Withdraw {
                        display,
                        generation,
                    });
                }
                (
                    watermark_wire::Frame::Withdraw {
                        display,
                        generation,
                    },
                    Sent::Withdraw { generation },
                )
            }
        };
        match publish(out, &frame) {
            Ok(()) => {
                let link = state.links.get_mut(&display).unwrap();
                link.pending = None;
                link.sent = Some(sent);
            }
            // Queue full: keep the desired state and retry on the next poll or
            // acceptance. `sent` is intentionally unchanged.
            Err(rete_link::host::SendError::Full) => {}
            Err(rete_link::host::SendError::TooLarge) => {
                state.links.get_mut(&display).unwrap().pending = None;
            }
            Err(rete_link::host::SendError::Closed) => {
                state.closed = true;
                for link in state.links.values_mut() {
                    link.pending = None;
                }
                break;
            }
        }
    }
}

/// Wall clock milliseconds used for host observation and report expiry.
pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis().min(u128::from(u64::MAX)) as u64)
        .unwrap_or(0)
}

#[cfg(test)]
#[path = "session_watermark_report_tests.rs"]
mod tests;
