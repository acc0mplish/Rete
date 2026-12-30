//! Request-bound evidence from a trusted local adapter.
//!
//! The caller must control both callbacks and supply fresh local context at each
//! transition. A callback's success is a trusted adapter assertion, so callbacks
//! must never forward a remote client's claim or reuse an earlier result.

use std::sync::atomic::{AtomicU64, Ordering};

use crate::decision::EntitlementState;

use super::{PolicyExceptionReview, PolicyExceptionReviewContext};

const MAX_REASON_BYTES: usize = 1024;
static NEXT_REQUEST_ID: AtomicU64 = AtomicU64::new(1);

/// An outstanding request. Dropping it cancels the review.
#[must_use]
pub struct PendingReview {
    id: u64,
    reason: String,
    review: PolicyExceptionReview,
    entitlement: EntitlementState,
}

/// A request confirmed by the trusted local OS administrator adapter.
#[must_use]
pub struct ConfirmedReview(PendingReview);

/// A confirmed request with a successful local audit write.
#[must_use]
pub struct RecordedReview(PendingReview);

/// Borrowed request and target supplied to the trusted local adapter.
pub struct ReviewEvidence<'a, 'context> {
    /// Process-local request identifier shared by confirmation and audit.
    pub request_id: u64,
    /// Exact bounded reason supplied when the request was opened.
    pub reason: &'a str,
    /// Current target, registration and evaluation inputs.
    pub context: &'a PolicyExceptionReviewContext<'context>,
}

impl PendingReview {
    fn recheck(self, context: &PolicyExceptionReviewContext<'_>) -> Option<Self> {
        if self.entitlement != context.evaluation.entitlement {
            return None;
        }
        Some(Self {
            review: self.review.recheck(context)?,
            ..self
        })
    }

    fn evidence<'a, 'context>(
        &'a self,
        context: &'a PolicyExceptionReviewContext<'context>,
    ) -> ReviewEvidence<'a, 'context> {
        ReviewEvidence {
            request_id: self.id,
            reason: &self.reason,
            context,
        }
    }
}

impl PolicyExceptionReview {
    /// Compatibility entry point for advisory checks with caller-supplied flags.
    /// Use the staged entry points for request-bound local evidence.
    pub fn start(
        context: &PolicyExceptionReviewContext<'_>,
        reason: &str,
        administrator_confirmed: bool,
        audit_recorded: bool,
    ) -> Option<Self> {
        if !valid_reason(reason) || !administrator_confirmed || !audit_recorded {
            return None;
        }
        Self::snapshot(context)
    }

    /// Opens a single advisory request. Its 24-hour lifetime begins here.
    pub fn request(
        context: &PolicyExceptionReviewContext<'_>,
        reason: &str,
    ) -> Option<PendingReview> {
        if !valid_reason(reason) {
            return None;
        }
        let review = Self::snapshot(context)?;
        let mut id = NEXT_REQUEST_ID.load(Ordering::Relaxed);
        loop {
            let next = id.checked_add(1)?;
            match NEXT_REQUEST_ID.compare_exchange(id, next, Ordering::Relaxed, Ordering::Relaxed) {
                Ok(_) => break,
                Err(current) => id = current,
            }
        }
        Some(PendingReview {
            id,
            reason: reason.to_owned(),
            review,
            entitlement: context.evaluation.entitlement,
        })
    }

    /// Consumes the pending request and asks the trusted local adapter for
    /// explicit OS administrator confirmation of this exact request and target.
    /// The adapter must return success only after confirmation completes.
    pub fn confirm<E>(
        pending: PendingReview,
        context: &PolicyExceptionReviewContext<'_>,
        confirm_os_admin: impl FnOnce(ReviewEvidence<'_, '_>) -> Result<(), E>,
    ) -> Option<ConfirmedReview> {
        let pending = pending.recheck(context)?;
        confirm_os_admin(pending.evidence(context)).ok()?;
        Some(ConfirmedReview(pending))
    }

    /// Consumes confirmation and records the same request via the trusted local
    /// audit adapter. Success must mean that this event was recorded.
    pub fn record<E>(
        confirmed: ConfirmedReview,
        context: &PolicyExceptionReviewContext<'_>,
        record_audit: impl FnOnce(ReviewEvidence<'_, '_>) -> Result<(), E>,
    ) -> Option<RecordedReview> {
        let pending = confirmed.0.recheck(context)?;
        record_audit(pending.evidence(context)).ok()?;
        Some(RecordedReview(pending))
    }

    /// Consumes the local receipt and rechecks current inputs after audit.
    /// The resulting review carries no execution authority.
    pub fn finish(
        recorded: RecordedReview,
        context: &PolicyExceptionReviewContext<'_>,
    ) -> Option<Self> {
        Some(recorded.0.recheck(context)?.review)
    }
}

fn valid_reason(reason: &str) -> bool {
    reason.len() <= MAX_REASON_BYTES && !reason.trim().is_empty()
}
