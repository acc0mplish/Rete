//! Single-use grant consumption decisions backed by the M1 audit ledger.
//!
//! Storage ownership: [`airhand_audit::GrantLedger`] owns the persistent
//! consumption and cancellation records. This crate only builds the binding
//! from the approved approval request and consults the ledger, keeping the
//! single-consumption decision deterministic across host restarts.

use airhand_audit::{AuditError, CancelVerdict, GrantConsumption, GrantLedger, GrantVerdict};
use airhand_module::reason::ReasonCode;

use crate::context::ApprovalContext;

/// Binding presented when consuming an approved grant.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ApprovalGrantBinding {
    /// Request identifier of the approved grant.
    pub request_id: [u8; 16],
    /// Organization identifier bound into the grant.
    pub org_id: [u8; 16],
    /// Session nonce bound into the grant.
    pub session_nonce: [u8; 16],
    /// Module name bound into the local audit record.
    pub module: String,
    /// Parameter hash bound into the grant.
    pub params_hash: [u8; 32],
    /// Peer key hash bound into the grant.
    pub peer_key_hash: [u8; 32],
    /// Grant expiry instant in Unix seconds.
    pub expires_at: u64,
}

impl From<&ApprovalContext> for ApprovalGrantBinding {
    fn from(context: &ApprovalContext) -> Self {
        Self {
            request_id: context.request_id.into_bytes(),
            org_id: context.org_id.into_bytes(),
            session_nonce: context.session_nonce,
            module: context.module.clone(),
            params_hash: context.params_hash,
            peer_key_hash: context.peer_key_hash,
            expires_at: context.expires_at,
        }
    }
}

impl ApprovalGrantBinding {
    /// Converts the binding into the audit crate consumption record.
    pub fn to_consumption(&self) -> GrantConsumption {
        GrantConsumption {
            request_id: self.request_id,
            org_id: self.org_id,
            session_nonce: self.session_nonce,
            module: self.module.clone(),
            params_hash: self.params_hash,
            peer_key_hash: self.peer_key_hash,
            expires_at: self.expires_at,
        }
    }
}

/// Single-use grant consumption decision.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ApprovalGrantOutcome {
    /// This call consumed the grant; the module may start.
    Allowed {
        /// Consumption timestamp.
        consumed_at: u64,
    },
    /// The grant was already consumed with the same binding.
    AlreadyConsumed {
        /// Original consumption timestamp.
        consumed_at: u64,
    },
    /// Cancellation arrived before consumption and wins.
    Cancelled {
        /// Cancellation timestamp.
        cancelled_at: u64,
    },
    /// Another request with the same ID carried a different binding.
    BindingMismatch,
    /// The grant expiry instant was reached; nothing was consumed.
    Expired {
        /// Approval expiry instant.
        expires_at: u64,
    },
}

impl From<GrantVerdict> for ApprovalGrantOutcome {
    fn from(verdict: GrantVerdict) -> Self {
        match verdict {
            GrantVerdict::Consumed { consumed_at } => Self::Allowed { consumed_at },
            GrantVerdict::AlreadyConsumed { consumed_at } => Self::AlreadyConsumed { consumed_at },
            GrantVerdict::Cancelled { cancelled_at } => Self::Cancelled { cancelled_at },
            GrantVerdict::BindingMismatch => Self::BindingMismatch,
            GrantVerdict::Expired { expires_at } => Self::Expired { expires_at },
        }
    }
}

impl ApprovalGrantOutcome {
    /// Returns `true` only for a freshly consumed grant.
    pub fn permitted(&self) -> bool {
        matches!(self, Self::Allowed { .. })
    }

    /// Maps a denied consumption to the frozen approval denial reason.
    pub fn reason_code(&self) -> Option<ReasonCode> {
        if self.permitted() {
            None
        } else {
            Some(ReasonCode::ApprovalDenied)
        }
    }
}

/// Consumes an approved grant exactly once through the audit ledger.
///
/// The ledger enforces single use across restarts, cancellation precedence,
/// binding equality and expiry. Callers must additionally enforce the
/// one-second confirmation window from the Pending state machine (M0-08).
pub fn consume_approval_grant(
    ledger: &GrantLedger,
    binding: &ApprovalGrantBinding,
    now: u64,
) -> Result<ApprovalGrantOutcome, AuditError> {
    Ok(ledger.consume(&binding.to_consumption(), now)?.into())
}

/// Records an approval cancellation in the audit ledger.
///
/// Cancellation wins only when it arrives before consumption.
pub fn cancel_approval_grant(
    ledger: &GrantLedger,
    request_id: [u8; 16],
    now: u64,
) -> Result<CancelVerdict, AuditError> {
    ledger.cancel(request_id, now)
}
