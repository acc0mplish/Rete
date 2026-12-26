//! Airhand local audit storage (M1).
//!
//! This crate is the lowest-level IO and cryptography layer for the local
//! audit log. It sits outside the pure decision core (`airhand-module`) and
//! consumes its frozen event values, reason codes and risky-module set:
//!
//! * [`cbor`]: strict canonical CBOR codec for the frozen formats.
//! * [`record`]: nine-element audit record, SHA-256 hash chain and anchor
//!   construction.
//! * [`engine`]: framing, verification, partial-tail recovery, append and the
//!   E-06 retention/capacity deletion table with anchor replacement.
//! * [`corpus`]: E-06 fixture corpus loader and runner.
//! * [`storage`]: file-backed [`AuditLog`] with `audit.lock`, fsync, startup
//!   recovery, trigger timing and event rate limiting.
//! * [`rate_limit`]: per-session 60-events-per-minute limit and aggregation.
//! * [`grant`]: persistent single-use grant consumption ledger.
//! * [`paths`]: frozen `rete` Windows/macOS/Linux system and user-profile
//!   storage paths, legacy `airhand` sibling resolution, permission
//!   specification and default-path migration/preparation.
//! * [`migrate`]: one-time copy/move migration of `audit.log`, `grants.log`
//!   and lock state between legacy and new storage paths, including the
//!   automatic legacy-to-default migration used at host startup.
//! * [`lock`]: exclusive lock file and 60-second dead-holder stale reclaim.
//! * [`fail_closed`]: fail-closed hook calling terminal kill, mic lease
//!   release and files session end on audit failure.
//!
//! The pure core `airhand-module` still has zero dependencies; this crate is
//! a separate workspace member and is not depended on by the core.

#![warn(missing_docs)]
#![deny(unsafe_op_in_unsafe_fn)]

pub mod cbor;
pub mod corpus;
pub mod engine;
pub mod error;
pub mod fail_closed;
pub mod grant;
pub mod lock;
pub mod migrate;
pub mod paths;
pub mod rate_limit;
pub mod record;
pub mod storage;

pub use airhand_module::audit::{AuditEventKind, AuditEventValue};
pub use airhand_module::decision;
pub use airhand_module::decision::{AuditAvailability, RISKY_MODULES, is_risky};
pub use airhand_module::reason::ReasonCode;

pub use corpus::{
    AuditCase, AuditCaseInput, AuditOp, CaseOutcome, CorpusError, CorpusFailure, CorpusReport,
    load_corpus, run_case, run_cases, run_corpus_bytes,
};
pub use engine::{
    AppendBytesOutcome, DeleteOutcome, RecoverOutcome, VerifyFailure, VerifyResult, append_bytes,
    capacity_target, delete_bytes, frame_record, recover_bytes, verify_bytes,
};
pub use error::{AuditError, AuditFailureKind, CborError, FailureGuidance, RecoveryKind};
pub use fail_closed::{
    FailClosedHook, FailClosedReport, GuardedAudit, RecordingSessions, RunningSessions,
};
pub use grant::{
    CancelVerdict, GrantConsumption, GrantLedger, GrantLedgerConfig, GrantStatus, GrantVerdict,
};
pub use lock::{AuditLock, STALE_LOCK_AFTER_SECS};
pub use migrate::{
    ConflictPolicy, FileMigration, MigrationMode, MigrationOptions, MigrationReport,
    MigrationStatus, migrate_audit_directories, migrate_audit_storage,
};
pub use paths::{
    AuditPlatform, AuditScope, PathRoots, PermissionSpec, WindowsAccess, audit_lock_path,
    default_audit_path, ensure_default_audit_path, ensure_default_audit_storage, grant_ledger_path,
    permission_spec, resolve_audit_log_path, resolve_legacy_audit_log_path,
};
pub use rate_limit::{
    EVENT_RATE_LIMIT, EVENT_RATE_WINDOW_SECS, EventTemplate, PendingAggregate, RateDecision,
    RateLimitConfig, SessionRateLimiter,
};
pub use record::{
    AuditRecord, EVENT_CHAIN_ANCHOR, LOCAL_EVENTS, NO_REASON, RECORD_ELEMENTS, ZERO_HASH,
};
pub use storage::{AuditConfig, AuditLog, EventAuditOutcome, RecoveryReport, now_unix};
