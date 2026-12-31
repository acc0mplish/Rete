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

struct Inner {
    out: Outbox,
    session_reference: u64,
    policy: Mutex<Option<WatermarkPolicy>>,
    book: Mutex<ApplicationBook>,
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
                policy: Mutex::new(policy),
                book: Mutex::new(ApplicationBook::new(ttl)),
            }),
        }
    }

    pub fn policy_trace(&self) -> Option<u64> {
        self.inner
            .policy
            .lock()
            .unwrap()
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

    /// Record a frame that the real encoder accepted and publish the report.
    pub fn accepted(&self, display: u32, applied_trace: Option<u64>, now: u64) {
        let report = {
            let policy = *self.inner.policy.lock().unwrap();
            let mut book = self.inner.book.lock().unwrap();
            let (organization, session_reference, trace) = match policy {
                Some(policy) => (
                    policy.organization(),
                    policy.session_reference(),
                    applied_trace.filter(|trace| *trace == policy.trace()),
                ),
                None => (0, self.inner.session_reference, None),
            };
            book.encoded(display, organization, session_reference, trace, now)
        };
        self.publish(&watermark_wire::Frame::Report {
            organization: report.organization(),
            session_reference: report.session_reference(),
            display: report.display(),
            generation: report.generation(),
            frame: report.frame(),
            trace: report.trace(),
            applied: report.applied(),
            observed_at: report.observed_at(),
            proof: watermark_wire::Proof::EncoderAccepted,
        });
    }

    pub fn invalidate(&self, display: u32) {
        let withdrawn = self.inner.book.lock().unwrap().withdraw(display);
        if let Some((display, generation)) = withdrawn {
            self.publish(&watermark_wire::Frame::Withdraw { display, generation });
        }
    }

    pub fn withdraw_all(&self) {
        let withdrawn = self.inner.book.lock().unwrap().withdraw_all();
        for (display, generation) in withdrawn {
            self.publish(&watermark_wire::Frame::Withdraw { display, generation });
        }
    }

    /// Policy revocation (for example entering view-only) withdraws every mark
    /// and makes subsequent real frames report as not applied.
    pub fn revoke_policy(&self) {
        *self.inner.policy.lock().unwrap() = None;
        self.withdraw_all();
    }

    pub fn set_policy(&self, policy: Option<WatermarkPolicy>) {
        *self.inner.policy.lock().unwrap() = policy;
    }

    pub fn begin_session(&self) {
        self.inner.book.lock().unwrap().end();
    }

    pub fn end_session(&self) {
        self.withdraw_all();
        self.inner.book.lock().unwrap().end();
    }

    fn publish(&self, frame: &watermark_wire::Frame) {
        if let Ok(payload) = serde_json::to_vec(frame) {
            let header = watermark_wire::Frame::header_for(payload);
            let _ = self.inner.out.send(&HostMsg::ModuleControl(header));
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
