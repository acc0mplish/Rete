//! Closed reason-code set (PRD-1 section 6, PRD-2 appendix G).
//!
//! The numeric values match the PRD-2 appendix G `refuse_reason: u8` table.
//! The list is closed: unknown wire values are not invented here and callers
//! that need PRD-2's fallback behaviour use
//! [`ReasonCode::from_wire_or_temporarily_unavailable`].

/// Reason code in the closed set.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum ReasonCode {
    /// Module is not compiled into this artifact.
    NotIncluded = 1,
    /// Module is disabled by local runtime settings.
    DisabledLocal = 2,
    /// A dependency module is disabled or absent.
    DependencyUnavailable = 3,
    /// Denied by policy.
    PolicyDenied = 4,
    /// Host approval denied or timed out.
    ApprovalDenied = 5,
    /// `ui.branding` product token absent or target/signature mismatch.
    EntitlementRequired = 6,
    /// `ui.branding` product token expired.
    EntitlementExpired = 7,
    /// Peer does not support the module, version intersection is empty, or the
    /// security floor is not met.
    PeerUnsupported = 8,
    /// OS, driver or permission is unavailable.
    PlatformUnavailable = 9,
    /// Exclusive module is busy.
    ModuleBusy = 10,
    /// Forbidden in the current session mode.
    SessionModeForbidden = 11,
    /// Reserved: no producer exists and the number must not be reused.
    QuotaExceeded = 12,
    /// Audit is unavailable, so the request fails closed.
    AuditUnavailable = 13,
    /// Temporary error.
    TemporarilyUnavailable = 14,
}

impl ReasonCode {
    /// Wire value for "no reason" in audit records.
    pub const NO_REASON: u8 = 255;

    /// All reason codes in numeric order.
    pub const ALL: [ReasonCode; 14] = [
        ReasonCode::NotIncluded,
        ReasonCode::DisabledLocal,
        ReasonCode::DependencyUnavailable,
        ReasonCode::PolicyDenied,
        ReasonCode::ApprovalDenied,
        ReasonCode::EntitlementRequired,
        ReasonCode::EntitlementExpired,
        ReasonCode::PeerUnsupported,
        ReasonCode::PlatformUnavailable,
        ReasonCode::ModuleBusy,
        ReasonCode::SessionModeForbidden,
        ReasonCode::QuotaExceeded,
        ReasonCode::AuditUnavailable,
        ReasonCode::TemporarilyUnavailable,
    ];

    /// Returns the wire value from PRD-2 appendix G.
    pub const fn as_u8(self) -> u8 {
        self as u8
    }

    /// Returns the lowercase name used in PRD-1 prose.
    pub const fn name(self) -> &'static str {
        match self {
            ReasonCode::NotIncluded => "not_included",
            ReasonCode::DisabledLocal => "disabled_local",
            ReasonCode::DependencyUnavailable => "dependency_unavailable",
            ReasonCode::PolicyDenied => "policy_denied",
            ReasonCode::ApprovalDenied => "approval_denied",
            ReasonCode::EntitlementRequired => "entitlement_required",
            ReasonCode::EntitlementExpired => "entitlement_expired",
            ReasonCode::PeerUnsupported => "peer_unsupported",
            ReasonCode::PlatformUnavailable => "platform_unavailable",
            ReasonCode::ModuleBusy => "module_busy",
            ReasonCode::SessionModeForbidden => "session_mode_forbidden",
            ReasonCode::QuotaExceeded => "quota_exceeded",
            ReasonCode::AuditUnavailable => "audit_unavailable",
            ReasonCode::TemporarilyUnavailable => "temporarily_unavailable",
        }
    }

    /// Decodes a wire value, returning `None` for unknown values.
    pub const fn from_u8(value: u8) -> Option<Self> {
        match value {
            1 => Some(ReasonCode::NotIncluded),
            2 => Some(ReasonCode::DisabledLocal),
            3 => Some(ReasonCode::DependencyUnavailable),
            4 => Some(ReasonCode::PolicyDenied),
            5 => Some(ReasonCode::ApprovalDenied),
            6 => Some(ReasonCode::EntitlementRequired),
            7 => Some(ReasonCode::EntitlementExpired),
            8 => Some(ReasonCode::PeerUnsupported),
            9 => Some(ReasonCode::PlatformUnavailable),
            10 => Some(ReasonCode::ModuleBusy),
            11 => Some(ReasonCode::SessionModeForbidden),
            12 => Some(ReasonCode::QuotaExceeded),
            13 => Some(ReasonCode::AuditUnavailable),
            14 => Some(ReasonCode::TemporarilyUnavailable),
            _ => None,
        }
    }

    /// Decodes a wire value using PRD-2 appendix G's unknown-value fallback.
    pub const fn from_wire_or_temporarily_unavailable(value: u8) -> Self {
        match Self::from_u8(value) {
            Some(reason) => reason,
            None => ReasonCode::TemporarilyUnavailable,
        }
    }
}
