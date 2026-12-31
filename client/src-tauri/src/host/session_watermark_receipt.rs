//! Per-display preview receipts for rendered frames matching encoder marks.
//!
//! A receipt is issued only from this module's preview render path, after
//! `compose` applied the watermark and the matching preview frame mark was
//! accepted. The proof is preview-only: it never proves a live encoder
//! accepted the frame and must never grant real UI. Preview helpers never
//! create receipts.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};

use super::{
    ApprovedTrace, BgraFrame, Blocked, Composition, NonZeroU32 as Id, Preview, compose,
};

static NEXT_BOOK: AtomicU64 = AtomicU64::new(1);

fn next_book_identity() -> u64 {
    NEXT_BOOK
        .fetch_update(Ordering::Relaxed, Ordering::Relaxed, |id| id.checked_add(1))
        .unwrap_or_else(|_| panic!("receipt book identity exhausted"))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct FrameMark {
    pub display: Id,
    pub frame: u64,
    pub generation: u64,
    book: u64,
}

/// Preview-only proof. This is never live encoder proof and must never grant
/// real UI.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Proof {
    PreviewEncoderAccepted,
}

/// Immutable receipt for the last encoder-accepted watermarked frame of a display.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct HostReceipt {
    organization: Id,
    session_reference: Id,
    display: Id,
    frame: u64,
    generation: u64,
    issued_at: u64,
    expires_at: u64,
    proof: Proof,
}

impl HostReceipt {
    pub fn organization(&self) -> Id {
        self.organization
    }
    pub fn session_reference(&self) -> Id {
        self.session_reference
    }
    pub fn display(&self) -> Id {
        self.display
    }
    pub fn frame(&self) -> u64 {
        self.frame
    }
    pub fn generation(&self) -> u64 {
        self.generation
    }
    pub fn issued_at(&self) -> u64 {
        self.issued_at
    }
    pub fn expires_at(&self) -> u64 {
        self.expires_at
    }
    pub fn proof(&self) -> Proof {
        self.proof
    }
    /// Preview-only receipt validity; backward time is rejected.
    pub fn is_valid_at(&self, now: u64) -> bool {
        now >= self.issued_at && now < self.expires_at
    }
}

/// Opaque claim for one rendered frame awaiting encoder acceptance.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Pending {
    mark: FrameMark,
    organization: Id,
    session_reference: Id,
    issued_at: u64,
    expires_at: u64,
}

impl Pending {
    pub fn mark(&self) -> FrameMark {
        self.mark
    }
    pub fn organization(&self) -> Id {
        self.organization
    }
    pub fn session_reference(&self) -> Id {
        self.session_reference
    }
    pub fn issued_at(&self) -> u64 {
        self.issued_at
    }
    pub fn expires_at(&self) -> u64 {
        self.expires_at
    }
    /// Pending claim validity; backward time before issue is rejected.
    pub fn is_valid_at(&self, now: u64) -> bool {
        now >= self.issued_at && now < self.expires_at
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct SessionKey {
    organization: Id,
    reference: Id,
}

struct Track {
    session: SessionKey,
    generation: u64,
    frame: u64,
    pending: Option<Pending>,
    receipt: Option<HostReceipt>,
}

impl Track {
    fn new(session: SessionKey) -> Self {
        Self {
            session,
            generation: 1,
            frame: 0,
            pending: None,
            receipt: None,
        }
    }
    fn invalidate(&mut self) {
        self.generation = self.generation.saturating_add(1);
        self.pending = None;
        self.receipt = None;
    }
}

pub struct ReceiptBook {
    id: u64,
    ttl: u64,
    displays: HashMap<Id, Track>,
}

impl ReceiptBook {
    /// `ttl` is measured in caller-supplied monotonic ticks and must be non-zero.
    pub fn new(ttl: u64) -> Self {
        assert!(ttl > 0, "receipt ttl must be non-zero");
        Self {
            id: next_book_identity(),
            ttl,
            displays: HashMap::new(),
        }
    }

    /// Render through `compose` and return a pending claim only when applied.
    /// Any earlier receipt or pending claim for the display is invalidated.
    #[allow(clippy::too_many_arguments)]
    pub fn render(
        &mut self,
        display: Id,
        organization: Id,
        session_reference: Id,
        trace: Option<&ApprovedTrace>,
        preview: Preview,
        frame: BgraFrame<'_>,
        now: u64,
    ) -> Result<Option<Pending>, Blocked> {
        let key = SessionKey {
            organization,
            reference: session_reference,
        };
        let track = self
            .displays
            .entry(display)
            .or_insert_with(|| Track::new(key));
        if track.session != key {
            track.session = key;
            track.invalidate();
        } else {
            track.pending = None;
            track.receipt = None;
        }
        let outcome = compose(preview, organization, session_reference, trace, frame);
        match outcome {
            Ok(Composition::Applied) => {
                track.frame = track.frame.saturating_add(1);
                let mark = FrameMark {
                    display,
                    frame: track.frame,
                    generation: track.generation,
                    book: self.id,
                };
                let pending = Pending {
                    mark,
                    organization,
                    session_reference,
                    issued_at: now,
                    expires_at: now.saturating_add(self.ttl),
                };
                track.pending = Some(pending);
                Ok(Some(pending))
            }
            Ok(Composition::Inactive) => {
                track.invalidate();
                Ok(None)
            }
            Err(reason) => {
                track.invalidate();
                Err(reason)
            }
        }
    }

    /// Issue a preview-only receipt only when `accepted` identifies the exact
    /// pending frame that is still current, unexpired, and not issued in the
    /// future. A stale or mismatched claim never consumes a newer pending.
    pub fn accept(&mut self, pending: Pending, accepted: FrameMark, now: u64) -> Option<HostReceipt> {
        if pending.mark != accepted
            || pending.mark.book != self.id
            || now < pending.issued_at
            || !pending.is_valid_at(now)
        {
            return None;
        }
        let track = self.displays.get_mut(&pending.mark.display)?;
        if track.pending != Some(pending)
            || track.generation != pending.mark.generation
            || track.session.organization != pending.organization
            || track.session.reference != pending.session_reference
        {
            return None;
        }
        track.pending = None;
        let receipt = HostReceipt {
            organization: pending.organization,
            session_reference: pending.session_reference,
            display: pending.mark.display,
            frame: pending.mark.frame,
            generation: pending.mark.generation,
            issued_at: pending.issued_at,
            expires_at: pending.expires_at,
            proof: Proof::PreviewEncoderAccepted,
        };
        track.receipt = Some(receipt);
        Some(receipt)
    }

    /// Drop a pending claim when the encoder rejects the frame.
    pub fn discard(&mut self, pending: Pending) {
        if let Some(track) = self.displays.get_mut(&pending.mark.display) {
            if track.pending == Some(pending) {
                track.pending = None;
            }
        }
    }

    /// Current, unexpired receipt for a display. Expired receipts are dropped.
    pub fn receipt(&mut self, display: Id, now: u64) -> Option<HostReceipt> {
        let track = self.displays.get_mut(&display)?;
        let receipt = track.receipt?;
        if !receipt.is_valid_at(now) {
            track.receipt = None;
            track.pending = None;
            track.generation = track.generation.saturating_add(1);
            return None;
        }
        Some(receipt)
    }

    /// Explicitly invalidate one display; its generation advances.
    pub fn invalidate(&mut self, display: Id) {
        if let Some(track) = self.displays.get_mut(&display) {
            track.invalidate();
        }
    }

    /// Invalidate every display, for example when the host session ends.
    pub fn invalidate_all(&mut self) {
        for track in self.displays.values_mut() {
            track.invalidate();
        }
    }
}

#[cfg(test)]
#[path = "session_watermark_receipt_tests.rs"]
mod tests;
