//! Error and recovery types for local audit storage.

use std::io;

use thiserror::Error;

use crate::record::AuditRecord;

/// Canonical CBOR encoding or decoding error.
#[derive(Clone, Debug, Error, PartialEq, Eq)]
pub enum CborError {
    /// The input ended before a complete CBOR item was decoded.
    #[error("unexpected end of CBOR input")]
    UnexpectedEnd,
    /// Bytes remained after the top-level CBOR item.
    #[error("trailing bytes after CBOR item")]
    TrailingBytes,
    /// Indefinite-length encoding is forbidden by the frozen formats.
    #[error("indefinite-length CBOR is forbidden")]
    IndefiniteLength,
    /// A value used a longer encoding than the shortest canonical form.
    #[error("non-canonical CBOR encoding: {0}")]
    NonCanonical(String),
    /// A CBOR major type outside the frozen formats was encountered.
    #[error("unsupported CBOR type: {0}")]
    Unsupported(String),
    /// A text string was not valid UTF-8.
    #[error("invalid UTF-8 text string")]
    InvalidUtf8,
    /// A map repeated a key.
    #[error("duplicate CBOR map key")]
    DuplicateMapKey,
    /// Map keys were not in canonical order (encoded length, then bytes).
    #[error("CBOR map keys are not in canonical order")]
    MapKeyOrder,
    /// Nesting exceeded the decoder depth limit.
    #[error("CBOR nesting depth limit exceeded")]
    DepthLimit,
    /// A declared length did not fit or exceeded the remaining input.
    #[error("CBOR length exceeds input or address space")]
    LengthOverflow,
}

/// Failure raised by audit storage operations.
#[derive(Debug, Error)]
pub enum AuditError {
    /// Filesystem operation failed.
    #[error("audit storage I/O error: {0}")]
    Io(#[from] io::Error),
    /// The canonical CBOR layer rejected bytes.
    #[error(transparent)]
    Cbor(#[from] CborError),
    /// The audit lock was held by another writer past the wait timeout.
    #[error("audit lock is busy")]
    LockBusy,
    /// The stored log or ledger failed structural or chain verification.
    #[error("audit storage is corrupt: {0}")]
    Corrupt(String),
    /// A record supplied to a typed writer violates the frozen format.
    #[error("invalid audit record: {0}")]
    InvalidRecord(String),
    /// A storage path could not be resolved.
    #[error("audit storage path unavailable: {0}")]
    Path(String),
    /// The grant ledger rejected a malformed record.
    #[error("grant ledger is corrupt: {0}")]
    GrantCorrupt(String),
    /// Both legacy and destination audit storage exist while the migration
    /// conflict policy is fail.
    #[error("audit storage migration conflict: {0}")]
    MigrationConflict(String),
    /// Audit storage migration could not be completed safely.
    #[error("audit storage migration failed: {0}")]
    Migration(String),
    /// The record was appended and fsynced, but the post-append retention or
    /// capacity step failed.
    ///
    /// Retry contract: the audit record is already durable and must NOT be
    /// re-appended, otherwise the log gains a duplicate record. Resolve the
    /// underlying failure and run [`crate::storage::AuditLog::recover`],
    /// [`crate::storage::AuditLog::delete_if_needed`] or verification instead.
    /// The rate-limit quota for the durable record is committed.
    #[error("audit record was appended durably but post-append maintenance failed: {source}")]
    PostAppendMaintenance {
        /// Record already durable in the audit log.
        record: Box<AuditRecord>,
        /// Post-append retention/capacity failure.
        #[source]
        source: Box<AuditError>,
    },
}

/// Recovery guidance attached to recoverable audit failures.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RecoveryKind {
    /// Free disk space and retry.
    FreeSpace,
    /// Restore permissions on the audit directory or files.
    FixPermissions,
    /// Adjust the retention period or capacity cap.
    AdjustRetention,
    /// Retry after the other writer releases the lock.
    RetryLock,
}

impl RecoveryKind {
    /// Short English recovery guidance (no localization layer lives here).
    pub const fn guidance(self) -> &'static str {
        match self {
            RecoveryKind::FreeSpace => "free storage space and retry",
            RecoveryKind::FixPermissions => "restore audit directory and file permissions",
            RecoveryKind::AdjustRetention => "check the retention period or capacity cap",
            RecoveryKind::RetryLock => "retry after the current audit writer finishes",
        }
    }
}

/// Error classification used by the fail-closed integration.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AuditFailureKind {
    /// Disk full or quota exceeded; recoverable by freeing space.
    StorageFull,
    /// Permission failure; recoverable by fixing ownership or mode.
    PermissionDenied,
    /// Lock contention; recoverable by retrying.
    LockBusy,
    /// Corrupt log or ledger; requires operator recovery.
    Corrupt,
    /// Any other storage failure.
    Other,
}

/// Failure detail with recovery guidance.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FailureGuidance {
    /// Classification of the failure.
    pub kind: AuditFailureKind,
    /// Recovery step when the failure is recoverable by the user.
    pub recovery: Option<RecoveryKind>,
}

impl AuditError {
    /// Classifies the failure for fail-closed handling and recovery UX.
    pub fn failure_guidance(&self) -> FailureGuidance {
        match self {
            AuditError::Io(error) => {
                let kind = match error.kind() {
                    io::ErrorKind::PermissionDenied => AuditFailureKind::PermissionDenied,
                    io::ErrorKind::StorageFull => AuditFailureKind::StorageFull,
                    _ => AuditFailureKind::Other,
                };
                let recovery = match kind {
                    AuditFailureKind::PermissionDenied => Some(RecoveryKind::FixPermissions),
                    AuditFailureKind::StorageFull => Some(RecoveryKind::AdjustRetention),
                    _ => None,
                };
                FailureGuidance { kind, recovery }
            }
            AuditError::LockBusy => FailureGuidance {
                kind: AuditFailureKind::LockBusy,
                recovery: Some(RecoveryKind::RetryLock),
            },
            AuditError::Corrupt(_) | AuditError::Cbor(_) | AuditError::GrantCorrupt(_) => {
                FailureGuidance {
                    kind: AuditFailureKind::Corrupt,
                    recovery: None,
                }
            }
            AuditError::InvalidRecord(_)
            | AuditError::Path(_)
            | AuditError::MigrationConflict(_)
            | AuditError::Migration(_) => FailureGuidance {
                kind: AuditFailureKind::Other,
                recovery: None,
            },
            AuditError::PostAppendMaintenance { source, .. } => source.failure_guidance(),
        }
    }

    /// Returns whether the failure has user-facing recovery guidance.
    pub fn is_recoverable(&self) -> bool {
        self.failure_guidance().recovery.is_some()
    }

    /// Returns the durable record when the failure happened after append.
    ///
    /// `Some(record)` means the record was appended and fsynced and must not
    /// be retried as a new append. `None` means the append did not become
    /// durable; resolve the error, run recovery/verification when the failure
    /// was an I/O error during the write itself, and then retry safely.
    pub fn appended_record(&self) -> Option<&AuditRecord> {
        match self {
            AuditError::PostAppendMaintenance { record, .. } => Some(record.as_ref()),
            _ => None,
        }
    }

    /// Returns true when the record was appended durably before the error.
    pub fn is_appended(&self) -> bool {
        self.appended_record().is_some()
    }
}
