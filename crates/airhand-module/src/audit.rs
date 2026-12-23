//! Audit event type contract and E-03 kind mapping.
//!
//! PRD-1 section 7 defines the four [`AuditEventKind`] values (`session`,
//! `module`, `policy`, `approval`). PRD-3 section 11 defines the eleven audit
//! event values `0..=10`. The mapping between them is frozen by the E-03
//! errata table in PRD-1 section 7 and is consumed here without extending it:
//!
//! * 0 session start, 1 session end -> `session`
//! * 2 module denied -> `approval` only when reason is 5 (`approval_denied`),
//!   otherwise `module`
//! * 3 policy applied, 6 break-glass -> `policy`
//! * 4 module enabled, 5 module disabled -> `module`
//! * 7 entitlement failure -> `module`, only for `ui.branding` with reason 6 or
//!   7
//! * 8 file/port summary, 9 unconfirmed handshake -> `session`
//! * 10 chain anchor -> no kind; it is an internal storage record
//!
//! Values outside `0..=10` and combinations outside these rules are rejected
//! rather than guessed.

use crate::manifest::{GrantId, ModuleId};
use crate::reason::ReasonCode;

/// Manifest-declarable audit event kind (PRD-1 section 7).
///
/// The four kinds are a closed set. The PRD-3 chain anchor record (value 10)
/// belongs to no kind and no manifest may declare it.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum AuditEventKind {
    /// Session-scoped events.
    Session,
    /// Module lifecycle and module refusal events.
    Module,
    /// Policy application and break-glass events.
    Policy,
    /// Approval denial attribution.
    Approval,
}

impl AuditEventKind {
    /// All four event kinds in frozen schema order.
    pub const ALL: [AuditEventKind; 4] = [
        AuditEventKind::Session,
        AuditEventKind::Module,
        AuditEventKind::Policy,
        AuditEventKind::Approval,
    ];

    /// Returns the lowercase kind name from PRD-1 section 7.
    pub const fn as_str(self) -> &'static str {
        match self {
            AuditEventKind::Session => "session",
            AuditEventKind::Module => "module",
            AuditEventKind::Policy => "policy",
            AuditEventKind::Approval => "approval",
        }
    }
}

/// PRD-3 section 11 audit event value (`u8` 0..=10).
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum AuditEventValue {
    /// 0: session start.
    SessionStart = 0,
    /// 1: session end.
    SessionEnd = 1,
    /// 2: module denied.
    ModuleDenied = 2,
    /// 3: policy applied.
    PolicyApplied = 3,
    /// 4: module enabled.
    ModuleEnabled = 4,
    /// 5: module disabled.
    ModuleDisabled = 5,
    /// 6: break-glass.
    BreakGlass = 6,
    /// 7: entitlement failure (`ui.branding` only, reason 6 or 7).
    EntitlementFailure = 7,
    /// 8: file/port summary.
    FilePortSummary = 8,
    /// 9: unconfirmed handshake.
    UnconfirmedHandshake = 9,
    /// 10: hash-chain anchor (storage-internal record, not a kind).
    ChainAnchor = 10,
}

impl AuditEventValue {
    /// All eleven audit event values in numeric order.
    pub const ALL: [AuditEventValue; 11] = [
        AuditEventValue::SessionStart,
        AuditEventValue::SessionEnd,
        AuditEventValue::ModuleDenied,
        AuditEventValue::PolicyApplied,
        AuditEventValue::ModuleEnabled,
        AuditEventValue::ModuleDisabled,
        AuditEventValue::BreakGlass,
        AuditEventValue::EntitlementFailure,
        AuditEventValue::FilePortSummary,
        AuditEventValue::UnconfirmedHandshake,
        AuditEventValue::ChainAnchor,
    ];

    /// Returns the PRD-3 wire value.
    pub const fn as_u8(self) -> u8 {
        self as u8
    }

    /// Decodes a PRD-3 wire value; values outside `0..=10` return `None`.
    pub const fn from_wire(value: u8) -> Option<Self> {
        match value {
            0 => Some(AuditEventValue::SessionStart),
            1 => Some(AuditEventValue::SessionEnd),
            2 => Some(AuditEventValue::ModuleDenied),
            3 => Some(AuditEventValue::PolicyApplied),
            4 => Some(AuditEventValue::ModuleEnabled),
            5 => Some(AuditEventValue::ModuleDisabled),
            6 => Some(AuditEventValue::BreakGlass),
            7 => Some(AuditEventValue::EntitlementFailure),
            8 => Some(AuditEventValue::FilePortSummary),
            9 => Some(AuditEventValue::UnconfirmedHandshake),
            10 => Some(AuditEventValue::ChainAnchor),
            _ => None,
        }
    }

    /// Returns the lowercase name used in PRD-3 prose.
    pub const fn name(self) -> &'static str {
        match self {
            AuditEventValue::SessionStart => "session_start",
            AuditEventValue::SessionEnd => "session_end",
            AuditEventValue::ModuleDenied => "module_denied",
            AuditEventValue::PolicyApplied => "policy_applied",
            AuditEventValue::ModuleEnabled => "module_enabled",
            AuditEventValue::ModuleDisabled => "module_disabled",
            AuditEventValue::BreakGlass => "break_glass",
            AuditEventValue::EntitlementFailure => "entitlement_failure",
            AuditEventValue::FilePortSummary => "file_port_summary",
            AuditEventValue::UnconfirmedHandshake => "unconfirmed_handshake",
            AuditEventValue::ChainAnchor => "chain_anchor",
        }
    }
}

/// Result of classifying an audit event value against the E-03 table.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AuditClassification {
    /// The event belongs to one of the four manifest event kinds.
    Kind(AuditEventKind),
    /// The chain anchor belongs to no kind; it is a storage-internal record.
    StorageInternalAnchor,
}

impl AuditClassification {
    /// Returns the event kind, or `None` for the chain anchor.
    pub const fn kind(self) -> Option<AuditEventKind> {
        match self {
            AuditClassification::Kind(kind) => Some(kind),
            AuditClassification::StorageInternalAnchor => None,
        }
    }
}

/// Reasons an audit event value/kind combination is rejected by E-03.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum AuditMappingError {
    /// Wire value outside PRD-3's eleven-event table.
    UnknownEventValue(u8),
    /// Event 7 is only valid for the `ui.branding` module.
    EntitlementFailureRequiresBranding {
        /// Module supplied with the event, if any.
        module: Option<String>,
    },
    /// Event 7 is only valid with reason 6 (`entitlement_required`) or 7
    /// (`entitlement_expired`).
    EntitlementFailureRequiresEntitlementReason {
        /// Reason supplied with the event, if any.
        reason: Option<ReasonCode>,
    },
    /// Event 10 is a storage-internal record with an empty module and no
    /// reason.
    ChainAnchorMustBeInternalRecord {
        /// Module supplied with the event, if any.
        module: Option<String>,
        /// Reason supplied with the event, if any.
        reason: Option<ReasonCode>,
    },
}

/// Classifies a PRD-3 audit event value using the frozen E-03 mapping.
///
/// `module` is the audit record's module field (`None` or an empty string means
/// the field is blank, as for local policy events and the chain anchor).
/// `reason` is the record reason; `None` represents PRD-3's reason 255 ("no
/// reason").
///
/// Returns an error for combinations the E-03 table does not define, so no
/// caller invents an attribution.
pub fn classify_audit_event(
    event: AuditEventValue,
    reason: Option<ReasonCode>,
    module: Option<&ModuleId>,
) -> Result<AuditClassification, AuditMappingError> {
    classify_audit_event_str(event, reason, module.map(ModuleId::as_str))
}

/// Classifies a PRD-3 audit event value with a raw module-field string.
///
/// This is the same mapping as [`classify_audit_event`] for callers holding a
/// decoded audit record rather than a [`ModuleId`].
pub fn classify_audit_event_str(
    event: AuditEventValue,
    reason: Option<ReasonCode>,
    module: Option<&str>,
) -> Result<AuditClassification, AuditMappingError> {
    match event {
        AuditEventValue::SessionStart
        | AuditEventValue::SessionEnd
        | AuditEventValue::FilePortSummary
        | AuditEventValue::UnconfirmedHandshake => {
            Ok(AuditClassification::Kind(AuditEventKind::Session))
        }
        AuditEventValue::PolicyApplied | AuditEventValue::BreakGlass => {
            Ok(AuditClassification::Kind(AuditEventKind::Policy))
        }
        AuditEventValue::ModuleEnabled | AuditEventValue::ModuleDisabled => {
            Ok(AuditClassification::Kind(AuditEventKind::Module))
        }
        AuditEventValue::ModuleDenied => {
            if reason == Some(ReasonCode::ApprovalDenied) {
                Ok(AuditClassification::Kind(AuditEventKind::Approval))
            } else {
                Ok(AuditClassification::Kind(AuditEventKind::Module))
            }
        }
        AuditEventValue::EntitlementFailure => {
            if module != Some(GrantId::UI_BRANDING) {
                return Err(AuditMappingError::EntitlementFailureRequiresBranding {
                    module: module.map(str::to_owned),
                });
            }
            if !matches!(
                reason,
                Some(ReasonCode::EntitlementRequired | ReasonCode::EntitlementExpired)
            ) {
                return Err(
                    AuditMappingError::EntitlementFailureRequiresEntitlementReason { reason },
                );
            }
            Ok(AuditClassification::Kind(AuditEventKind::Module))
        }
        AuditEventValue::ChainAnchor => {
            let blank_module = module.is_none_or(str::is_empty);
            if !blank_module || reason.is_some() {
                return Err(AuditMappingError::ChainAnchorMustBeInternalRecord {
                    module: module.map(str::to_owned),
                    reason,
                });
            }
            Ok(AuditClassification::StorageInternalAnchor)
        }
    }
}

/// Classifies a raw PRD-3 event value `u8`, rejecting unknown wire values.
pub fn classify_audit_event_wire(
    value: u8,
    reason: Option<ReasonCode>,
    module: Option<&str>,
) -> Result<AuditClassification, AuditMappingError> {
    let event =
        AuditEventValue::from_wire(value).ok_or(AuditMappingError::UnknownEventValue(value))?;
    classify_audit_event_str(event, reason, module)
}
