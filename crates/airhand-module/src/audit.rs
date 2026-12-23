//! Audit event type contract.
//!
//! PRD-1 section 7 declares four [`AuditEventKind`] values (`session`, `module`,
//! `policy`, `approval`). Their mapping to the PRD-3 audit event value table is
//! frozen by E-03 and consumed by the audit event mapping in this module.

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
