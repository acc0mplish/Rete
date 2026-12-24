//! File-backed local audit log with locking, fsync, startup recovery,
//! append-time retention/capacity checks, rate limiting and grant-ledger path.

use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use airhand_module::audit::AuditEventValue;
use airhand_module::reason::ReasonCode;

use crate::engine::{
    DEFAULT_CAP_BYTES, DEFAULT_RETENTION_SECS, DeleteOutcome, VerifyResult, delete_bytes,
    frame_record, recover_bytes, scan, verify_bytes,
};
use crate::error::AuditError;
use crate::lock::{AuditLock, DEFAULT_LOCK_TIMEOUT, now_unix_secs};
use crate::paths::{
    audit_lock_path, enforce_file_permissions, grant_ledger_path, prepare_audit_storage,
};
use crate::rate_limit::{EventTemplate, PendingAggregate, RateLimitConfig, SessionRateLimiter};
use crate::record::{AuditRecord, LOCAL_EVENTS, ZERO_HASH, reason_value};

static TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);
#[cfg(test)]
static FAIL_NEXT_REWRITE: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// Audit storage configuration.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AuditConfig {
    /// Capacity cap in bytes (default 64 MiB).
    pub cap_bytes: u64,
    /// Retention period in seconds (default 30 days).
    pub retention_secs: u64,
    /// Lock acquisition wait timeout.
    pub lock_timeout: Duration,
    /// Per-session event rate-limit configuration.
    pub rate_limit: RateLimitConfig,
}

impl Default for AuditConfig {
    fn default() -> Self {
        Self {
            cap_bytes: DEFAULT_CAP_BYTES,
            retention_secs: DEFAULT_RETENTION_SECS,
            lock_timeout: DEFAULT_LOCK_TIMEOUT,
            rate_limit: RateLimitConfig::default(),
        }
    }
}

/// Outcome of one typed event append.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct EventAuditOutcome {
    /// The individually written event record, when admitted by the rate limit.
    pub written: Option<AuditRecord>,
    /// A previous-window aggregate flushed while handling this event.
    pub aggregate_flushed: Option<AuditRecord>,
    /// Whether this event was suppressed by the session rate limit.
    pub suppressed: bool,
    /// Number of suppressed events in the current window after this event.
    pub suppressed_in_window: u32,
    /// Total whole frames deleted by retention/capacity maintenance.
    pub deleted_count: usize,
}

/// Outcome of explicit startup/recovery maintenance.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RecoveryReport {
    /// Bytes truncated from an incomplete trailing frame.
    pub truncated_bytes: usize,
    /// Verification of the recovered log.
    pub verify: VerifyResult,
    /// Whether the file was rewritten.
    pub rewritten: bool,
}

struct LogState {
    startup_recovery_done: bool,
    pre_append_check_done: bool,
    rate_limiter: SessionRateLimiter,
}

/// Local audit log handle. All file mutations serialize through `audit.lock`.
pub struct AuditLog {
    path: PathBuf,
    config: AuditConfig,
    state: Mutex<LogState>,
}

impl AuditLog {
    /// Opens the log with the frozen default configuration.
    pub fn open(path: impl Into<PathBuf>) -> Result<Self, AuditError> {
        Self::open_with_config(path, AuditConfig::default())
    }

    /// Opens the log with explicit configuration (tests use smaller caps).
    pub fn open_with_config(
        path: impl Into<PathBuf>,
        config: AuditConfig,
    ) -> Result<Self, AuditError> {
        let path = path.into();
        prepare_audit_storage(&path)?;
        Ok(Self {
            state: Mutex::new(LogState {
                startup_recovery_done: false,
                pre_append_check_done: false,
                rate_limiter: SessionRateLimiter::with_config(config.rate_limit),
            }),
            path,
            config,
        })
    }

    /// Returns the audit log path.
    pub fn path(&self) -> &Path {
        &self.path
    }

    /// Returns the lock file path beside the log.
    pub fn lock_path(&self) -> PathBuf {
        audit_lock_path(&self.path)
    }

    /// Returns the grant consumption ledger path beside the log.
    pub fn grant_ledger_path(&self) -> PathBuf {
        grant_ledger_path(&self.path)
    }

    /// Returns the active configuration.
    pub fn config(&self) -> &AuditConfig {
        &self.config
    }

    /// Verifies the on-disk log without modifying it.
    pub fn verify(&self) -> Result<VerifyResult, AuditError> {
        let _lock = AuditLock::acquire_with_timeout(&self.path, self.config.lock_timeout)?;
        let bytes = read_log_bytes(&self.path)?;
        Ok(verify_bytes(&bytes))
    }

    /// Explicitly truncates an incomplete tail, verifies the remaining log and
    /// arms the pre-append trigger check for the next append.
    ///
    /// Corrupt complete frames or chain violations fail closed with
    /// [`AuditError::Corrupt`].
    pub fn recover(&self) -> Result<RecoveryReport, AuditError> {
        let _lock = AuditLock::acquire_with_timeout(&self.path, self.config.lock_timeout)?;
        let bytes = read_log_bytes(&self.path)?;
        let recovered = recover_bytes(&bytes);
        if !recovered.verify.valid {
            return Err(AuditError::Corrupt(format!(
                "recovered log failed verification: {:?}",
                recovered.verify.failures
            )));
        }
        let mut rewritten = false;
        if recovered.truncated_bytes > 0 {
            rewrite_durable(&self.path, &recovered.output)?;
            rewritten = true;
        }
        let mut state = lock_state(&self.state);
        state.startup_recovery_done = true;
        state.pre_append_check_done = false;
        Ok(RecoveryReport {
            truncated_bytes: recovered.truncated_bytes,
            verify: recovered.verify,
            rewritten,
        })
    }

    /// Runs retention/capacity deletion immediately under `audit.lock`.
    ///
    /// An incomplete trailing frame is truncated first, matching the deletion
    /// unit rule that partial tails are recovered before deletion is applied.
    pub fn delete_if_needed(&self, now: u64) -> Result<DeleteOutcome, AuditError> {
        let _lock = AuditLock::acquire_with_timeout(&self.path, self.config.lock_timeout)?;
        let bytes = read_log_bytes(&self.path)?;
        let recovered = recover_bytes(&bytes);
        if !recovered.verify.valid {
            return Err(AuditError::Corrupt(format!(
                "cannot apply retention to invalid log: {:?}",
                recovered.verify.failures
            )));
        }
        if recovered.truncated_bytes > 0 {
            rewrite_durable(&self.path, &recovered.output)?;
        }
        let mut outcome = delete_bytes(
            &recovered.output,
            now,
            self.config.cap_bytes,
            self.config.retention_secs,
        );
        outcome.truncated_tail_bytes = recovered.truncated_bytes;
        if outcome.deleted_count > 0 {
            rewrite_durable(&self.path, &outcome.output)?;
        }
        let mut state = lock_state(&self.state);
        state.startup_recovery_done = true;
        state.pre_append_check_done = true;
        Ok(outcome)
    }

    /// Appends one typed audit event, applying the per-session rate limit,
    /// startup recovery, fsync and post-append retention/capacity checks.
    ///
    /// Failure and retry contract:
    ///
    /// * Lock acquisition, startup recovery, verification and pre-append
    ///   validation happen before the rate limiter plans or commits this
    ///   event, so quota and any pending previous-window aggregate stay
    ///   untouched and the append may be retried after resolving the error.
    /// * A write/fsync failure leaves the append unconfirmed; run recovery or
    ///   verification before retrying after an I/O error during the write.
    /// * [`AuditError::PostAppendMaintenance`] means a record was appended and
    ///   fsynced, but the post-append retention/capacity step failed. The
    ///   durable record is exposed by [`AuditError::appended_record`] and must
    ///   NOT be appended again. If that record is this event, do not retry the
    ///   append; resolve the failure and run [`AuditLog::recover`] or
    ///   [`AuditLog::delete_if_needed`]. If it is a previous-window aggregate
    ///   flushed while handling this event, the aggregate has already been
    ///   consumed in rate-limit state and this event was not appended, so this
    ///   event may be retried without duplicating the aggregate. Rate-limit
    ///   state for the durable record is committed.
    #[allow(clippy::too_many_arguments)]
    pub fn append_event(
        &self,
        now: u64,
        event: AuditEventValue,
        module: &str,
        reason: Option<ReasonCode>,
        peer_device: [u8; 16],
        session_id: [u8; 16],
        summary: Vec<u8>,
    ) -> Result<EventAuditOutcome, AuditError> {
        let event_value = event.as_u8();
        if event == AuditEventValue::ChainAnchor {
            return Err(AuditError::InvalidRecord(
                "chain anchors are storage-internal and cannot be appended as events".to_owned(),
            ));
        }
        if LOCAL_EVENTS.contains(&event_value)
            && (peer_device != [0u8; 16] || session_id != [0u8; 16] || !summary.is_empty())
        {
            return Err(AuditError::InvalidRecord(
                "local events require zero identifiers and an empty summary".to_owned(),
            ));
        }

        let template = EventTemplate {
            event: event_value,
            module: module.to_owned(),
            reason: reason_value(reason),
            peer_device,
            session_id,
        };

        // Serialize and validate the log before mutating rate-limit state.
        let _lock = AuditLock::acquire_with_timeout(&self.path, self.config.lock_timeout)?;
        let mut current = self.ensure_ready_under_lock(now)?;

        let plan = {
            let state = lock_state(&self.state);
            state.rate_limiter.plan(session_id, now)
        };
        let mut outcome = EventAuditOutcome {
            written: None,
            aggregate_flushed: None,
            suppressed: plan.suppressed,
            suppressed_in_window: plan.suppressed_in_window_after,
            deleted_count: 0,
        };

        if !plan.write_individual && plan.due_aggregate.is_none() {
            let mut state = lock_state(&self.state);
            state.rate_limiter.commit(session_id, now, &template, &plan);
            return Ok(outcome);
        }

        if let Some(aggregate) = plan.due_aggregate.clone() {
            match self.append_pending_under_lock(&mut current, aggregate, now) {
                Ok((record, _next, deleted)) => {
                    outcome.aggregate_flushed = Some(record);
                    outcome.deleted_count += deleted;
                }
                Err(AppendFailure::BeforeDurable(error)) => {
                    // Nothing became durable and limiter state was not committed.
                    return Err(error);
                }
                Err(AppendFailure::AfterDurable { record, error }) => {
                    // Consume the durable previous-window aggregate but do not
                    // admit the current event.
                    let mut state = lock_state(&self.state);
                    state.rate_limiter.commit_due_only(session_id, &plan);
                    return Err(AuditError::PostAppendMaintenance {
                        record,
                        source: error,
                    });
                }
            }
        }

        if plan.write_individual {
            let prev = match last_hash(&current) {
                Ok(prev) => prev,
                Err(error) => {
                    if plan.due_aggregate.is_some() {
                        let mut state = lock_state(&self.state);
                        state.rate_limiter.commit_due_only(session_id, &plan);
                    }
                    return Err(error);
                }
            };
            let record = AuditRecord::chained(
                prev,
                now,
                event_value,
                module,
                reason_value(reason),
                peer_device,
                session_id,
                summary,
            );
            match self.append_record_under_lock(&mut current, record, now) {
                Ok((record, _next, deleted)) => {
                    let mut state = lock_state(&self.state);
                    state.rate_limiter.commit(session_id, now, &template, &plan);
                    outcome.written = Some(record);
                    outcome.deleted_count += deleted;
                }
                Err(AppendFailure::BeforeDurable(error)) => {
                    if plan.due_aggregate.is_some() {
                        let mut state = lock_state(&self.state);
                        state.rate_limiter.commit_due_only(session_id, &plan);
                    }
                    return Err(error);
                }
                Err(AppendFailure::AfterDurable { record, error }) => {
                    let mut state = lock_state(&self.state);
                    state.rate_limiter.commit(session_id, now, &template, &plan);
                    return Err(AuditError::PostAppendMaintenance {
                        record,
                        source: error,
                    });
                }
            }
        } else {
            // Suppressed current event with a written previous-window aggregate.
            let mut state = lock_state(&self.state);
            state.rate_limiter.commit(session_id, now, &template, &plan);
        }

        Ok(outcome)
    }

    /// Convenience wrapper for local events (policy applied, break-glass,
    /// module enabled/disabled) with the frozen zero identifiers and empty
    /// summary.
    pub fn append_local_event(
        &self,
        now: u64,
        event: AuditEventValue,
        module: &str,
        reason: Option<ReasonCode>,
    ) -> Result<EventAuditOutcome, AuditError> {
        self.append_event(now, event, module, reason, [0u8; 16], [0u8; 16], Vec::new())
    }

    /// Flushes every pending rate-limit aggregate as one record per session.
    ///
    /// The lock and startup/pre-append validation run before pending records
    /// are drained from memory. If writing fails before an aggregate becomes
    /// durable, that aggregate and all later aggregates are restored to the
    /// limiter. An aggregate reported by
    /// [`AuditError::PostAppendMaintenance`] is already durable and is not
    /// restored; aggregates durably written before the error are also not
    /// returned or restored.
    pub fn flush_aggregates(&self, now: u64) -> Result<Vec<AuditRecord>, AuditError> {
        let _lock = AuditLock::acquire_with_timeout(&self.path, self.config.lock_timeout)?;
        let mut current = self.ensure_ready_under_lock(now)?;
        let pending = {
            let mut state = lock_state(&self.state);
            state.rate_limiter.flush_all()
        };
        self.write_pending_aggregates_under_lock(pending, now, &mut current)
    }

    /// Flushes one session's pending rate-limit aggregate.
    ///
    /// The lock and startup/pre-append validation run before the pending
    /// aggregate is drained, so lock or corruption failures leave it pending
    /// for a later flush. On a pre-durable write failure the aggregate is
    /// restored; on [`AuditError::PostAppendMaintenance`] it is durable and is
    /// not restored.
    pub fn flush_session(
        &self,
        session_id: &[u8; 16],
        now: u64,
    ) -> Result<Option<AuditRecord>, AuditError> {
        let _lock = AuditLock::acquire_with_timeout(&self.path, self.config.lock_timeout)?;
        let mut current = self.ensure_ready_under_lock(now)?;
        let pending = {
            let mut state = lock_state(&self.state);
            state.rate_limiter.flush_session(session_id)
        };
        let Some(pending) = pending else {
            return Ok(None);
        };
        let mut written =
            self.write_pending_aggregates_under_lock(vec![pending], now, &mut current)?;
        Ok(written.pop())
    }

    fn write_pending_aggregates_under_lock(
        &self,
        pending: Vec<PendingAggregate>,
        now: u64,
        current: &mut Vec<u8>,
    ) -> Result<Vec<AuditRecord>, AuditError> {
        let mut written = Vec::with_capacity(pending.len());
        let mut iter = pending.into_iter();
        while let Some(aggregate) = iter.next() {
            match self.append_pending_under_lock(current, aggregate.clone(), now) {
                Ok((record, _next, _deleted)) => written.push(record),
                Err(AppendFailure::BeforeDurable(error)) => {
                    let mut state = lock_state(&self.state);
                    state.rate_limiter.restore_pending(aggregate);
                    for remaining in iter {
                        state.rate_limiter.restore_pending(remaining);
                    }
                    return Err(error);
                }
                Err(AppendFailure::AfterDurable { record, error }) => {
                    let mut state = lock_state(&self.state);
                    for remaining in iter {
                        state.rate_limiter.restore_pending(remaining);
                    }
                    return Err(AuditError::PostAppendMaintenance {
                        record,
                        source: error,
                    });
                }
            }
        }
        Ok(written)
    }

    /// Startup/recovery and pre-first-append trigger check under the lock.
    fn ensure_ready_under_lock(&self, now: u64) -> Result<Vec<u8>, AuditError> {
        let (startup_done, pre_append_done) = {
            let state = lock_state(&self.state);
            (state.startup_recovery_done, state.pre_append_check_done)
        };
        let mut bytes = read_log_bytes(&self.path)?;
        let mut startup_done = startup_done;
        let mut pre_append_done = pre_append_done;

        if !startup_done {
            let recovered = recover_bytes(&bytes);
            if !recovered.verify.valid {
                return Err(AuditError::Corrupt(format!(
                    "audit log failed startup verification: {:?}",
                    recovered.verify.failures
                )));
            }
            if recovered.truncated_bytes > 0 {
                rewrite_durable(&self.path, &recovered.output)?;
            }
            bytes = recovered.output;
            startup_done = true;
        }

        if !pre_append_done {
            let deletion = delete_bytes(
                &bytes,
                now,
                self.config.cap_bytes,
                self.config.retention_secs,
            );
            if !deletion.verify.valid {
                return Err(AuditError::Corrupt(format!(
                    "pre-append retention check failed verification: {:?}",
                    deletion.verify.failures
                )));
            }
            if deletion.deleted_count > 0 {
                rewrite_durable(&self.path, &deletion.output)?;
                bytes = deletion.output;
            }
            pre_append_done = true;
        }

        {
            let mut state = lock_state(&self.state);
            state.startup_recovery_done = startup_done;
            state.pre_append_check_done = pre_append_done;
        }
        Ok(bytes)
    }

    fn append_pending_under_lock(
        &self,
        current: &mut Vec<u8>,
        pending: PendingAggregate,
        now: u64,
    ) -> Result<(AuditRecord, Vec<u8>, usize), AppendFailure> {
        let prev = last_hash(current).map_err(AppendFailure::BeforeDurable)?;
        let record = pending.into_record(prev);
        self.append_record_under_lock(current, record, now)
    }

    fn append_record_under_lock(
        &self,
        current: &mut Vec<u8>,
        record: AuditRecord,
        now: u64,
    ) -> Result<(AuditRecord, Vec<u8>, usize), AppendFailure> {
        let frame = frame_record(&record).map_err(AppendFailure::BeforeDurable)?;
        let mut next = current.clone();
        next.extend_from_slice(&frame);
        let pre_verify = verify_bytes(&next);
        if !pre_verify.valid {
            return Err(AppendFailure::BeforeDurable(AuditError::Corrupt(format!(
                "audit log failed verification before append: {:?}",
                pre_verify.failures
            ))));
        }
        append_durable(&self.path, &frame).map_err(AppendFailure::BeforeDurable)?;

        let deletion = delete_bytes(
            &next,
            now,
            self.config.cap_bytes,
            self.config.retention_secs,
        );
        if !deletion.verify.valid {
            return Err(AppendFailure::AfterDurable {
                record: Box::new(record),
                error: Box::new(AuditError::Corrupt(format!(
                    "post-append retention check failed verification: {:?}",
                    deletion.verify.failures
                ))),
            });
        }
        let deleted = deletion.deleted_count;
        if deleted > 0 {
            match rewrite_durable(&self.path, &deletion.output) {
                Ok(()) => next = deletion.output,
                Err(error) => {
                    return Err(AppendFailure::AfterDurable {
                        record: Box::new(record),
                        error: Box::new(error),
                    });
                }
            }
        }
        *current = next.clone();
        Ok((record, next, deleted))
    }
}

/// Internal distinction between a failed append that is still retryable and an
/// append that already became durable before post-append maintenance failed.
enum AppendFailure {
    /// The record was not appended; rate-limit state may be rolled back.
    BeforeDurable(AuditError),
    /// The record was appended and fsynced; do not re-append it.
    AfterDurable {
        record: Box<AuditRecord>,
        error: Box<AuditError>,
    },
}

fn lock_state(state: &Mutex<LogState>) -> std::sync::MutexGuard<'_, LogState> {
    state
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn read_log_bytes(path: &Path) -> Result<Vec<u8>, AuditError> {
    match fs::read(path) {
        Ok(bytes) => Ok(bytes),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(error) => Err(AuditError::Io(error)),
    }
}

fn last_hash(bytes: &[u8]) -> Result<[u8; 32], AuditError> {
    let scanned = scan(bytes);
    if scanned.partial_tail_start.is_some() {
        return Err(AuditError::Corrupt(
            "partial tail present while computing chain tip".to_owned(),
        ));
    }
    let mut previous = ZERO_HASH;
    for frame in &scanned.frames {
        let record = frame.record.as_ref().map_err(|error| {
            AuditError::Corrupt(format!("record failed CBOR decoding: {error}"))
        })?;
        previous = record.hash;
    }
    Ok(previous)
}

fn append_durable(path: &Path, bytes: &[u8]) -> Result<(), AuditError> {
    let mut options = OpenOptions::new();
    options.append(true);
    let mut file = options.open(path)?;
    file.write_all(bytes)?;
    file.sync_all()?;
    Ok(())
}

fn rewrite_durable(path: &Path, bytes: &[u8]) -> Result<(), AuditError> {
    #[cfg(test)]
    if FAIL_NEXT_REWRITE.swap(false, Ordering::SeqCst) {
        return Err(AuditError::Io(std::io::Error::other(
            "injected audit rewrite failure",
        )));
    }
    let parent = path
        .parent()
        .ok_or_else(|| AuditError::Path("audit path has no parent".to_owned()))?;
    let file_name = path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("audit.log");
    let counter = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
    let temp_path = parent.join(format!(
        ".{file_name}.tmp.{}.{}.{counter}",
        std::process::id(),
        now_unix_secs()
    ));
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let result = (|| -> Result<(), AuditError> {
        let mut temp = options.open(&temp_path)?;
        temp.write_all(bytes)?;
        temp.sync_all()?;
        drop(temp);
        enforce_file_permissions(&temp_path)?;
        fs::rename(&temp_path, path)?;
        #[cfg(unix)]
        {
            let directory = File::open(parent)?;
            directory.sync_all()?;
        }
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temp_path);
    }
    result
}

/// Returns the current Unix timestamp in seconds.
pub fn now_unix() -> u64 {
    now_unix_secs()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::engine::DEFAULT_CAP_BYTES;
    use crate::record::NO_REASON;

    #[cfg(test)]
    static REWRITE_FAILURE_LOCK: Mutex<()> = Mutex::new(());

    fn unique_log_path(label: &str) -> (PathBuf, PathBuf) {
        let dir = std::env::temp_dir().join(format!(
            "airhand-audit-storage-unit-{label}-{}-{}",
            std::process::id(),
            TEMP_COUNTER.fetch_add(1, Ordering::Relaxed)
        ));
        let path = dir.join("audit.log");
        (dir, path)
    }

    #[test]
    fn no_reason_constant_matches_frozen_255() {
        assert_eq!(NO_REASON, 255);
        assert_eq!(DEFAULT_CAP_BYTES, 67_108_864);
        assert_eq!(DEFAULT_RETENTION_SECS, 2_592_000);
    }

    #[test]
    fn appending_to_missing_file_uses_genesis_previous_hash() {
        let (dir, path) = unique_log_path("genesis");
        let log = AuditLog::open(&path).unwrap();
        let outcome = log
            .append_event(
                100,
                AuditEventValue::SessionStart,
                "",
                None,
                [1u8; 16],
                [2u8; 16],
                Vec::new(),
            )
            .unwrap();
        let written = outcome.written.unwrap();
        assert_eq!(written.prev_hash, ZERO_HASH);
        assert!(log.verify().unwrap().valid);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn post_append_maintenance_failure_reports_durable_record_for_non_duplicate_retry() {
        let _guard = REWRITE_FAILURE_LOCK.lock().unwrap();
        let (dir, path) = unique_log_path("post-append");
        let config = AuditConfig {
            retention_secs: 100,
            ..AuditConfig::default()
        };
        let log = AuditLog::open_with_config(&path, config).unwrap();
        let first = log
            .append_event(
                1000,
                AuditEventValue::ModuleDenied,
                "terminal",
                Some(ReasonCode::PolicyDenied),
                [1u8; 16],
                [2u8; 16],
                Vec::new(),
            )
            .unwrap()
            .written
            .unwrap();

        FAIL_NEXT_REWRITE.store(true, Ordering::SeqCst);
        let error = log
            .append_event(
                1101,
                AuditEventValue::SessionEnd,
                "",
                None,
                [1u8; 16],
                [2u8; 16],
                Vec::new(),
            )
            .unwrap_err();
        assert!(error.is_appended(), "{error}");
        let durable = error.appended_record().expect("durable record").clone();
        assert_eq!(durable.prev_hash, first.hash);
        assert_eq!(durable.timestamp, 1101);

        // The second record is durable even though maintenance failed.
        let bytes = fs::read(&path).unwrap();
        let scanned = scan(&bytes);
        assert_eq!(scanned.frames.len(), 2);
        assert_eq!(scanned.frames[1].record.as_ref().unwrap(), &durable);
        assert!(verify_bytes(&bytes).valid);

        // Finish maintenance explicitly; no duplicate record is created.
        let deletion = log.delete_if_needed(1101).unwrap();
        assert_eq!(deletion.deleted_count, 1);
        assert!(deletion.verify.valid);
        let next = log
            .append_event(
                1200,
                AuditEventValue::SessionStart,
                "",
                None,
                [1u8; 16],
                [2u8; 16],
                Vec::new(),
            )
            .unwrap()
            .written
            .unwrap();
        assert_eq!(next.prev_hash, durable.hash);
        let verification = log.verify().unwrap();
        assert!(verification.valid, "{:?}", verification.failures);
        assert_eq!(verification.complete_frames, 3);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn flush_post_append_maintenance_failure_does_not_restore_durable_aggregate() {
        let _guard = REWRITE_FAILURE_LOCK.lock().unwrap();
        let (dir, path) = unique_log_path("flush-post-append");
        let config = AuditConfig {
            retention_secs: 100,
            rate_limit: RateLimitConfig {
                limit: 1,
                window_secs: 60,
            },
            ..AuditConfig::default()
        };
        let log = AuditLog::open_with_config(&path, config).unwrap();
        let session = [2u8; 16];
        let first = log
            .append_event(
                1000,
                AuditEventValue::ModuleDenied,
                "terminal",
                Some(ReasonCode::PolicyDenied),
                [1u8; 16],
                session,
                Vec::new(),
            )
            .unwrap()
            .written
            .unwrap();
        let suppressed = log
            .append_event(
                1000,
                AuditEventValue::ModuleDenied,
                "terminal",
                Some(ReasonCode::PolicyDenied),
                [1u8; 16],
                session,
                Vec::new(),
            )
            .unwrap();
        assert!(suppressed.suppressed);
        assert_eq!(suppressed.suppressed_in_window, 1);

        FAIL_NEXT_REWRITE.store(true, Ordering::SeqCst);
        let error = log.flush_session(&session, 1101).unwrap_err();
        assert!(error.is_appended(), "{error}");
        let durable = error.appended_record().expect("durable aggregate").clone();
        assert_eq!(durable.prev_hash, first.hash);
        assert_eq!(durable.timestamp, 1000);

        // Durable aggregate is in the file; pending was not restored.
        let bytes = fs::read(&path).unwrap();
        let scanned = scan(&bytes);
        assert_eq!(scanned.frames.len(), 2);
        assert_eq!(scanned.frames[1].record.as_ref().unwrap(), &durable);
        assert!(verify_bytes(&bytes).valid);
        assert!(log.flush_session(&session, 1101).unwrap().is_none());

        let deletion = log.delete_if_needed(1101).unwrap();
        assert_eq!(deletion.deleted_count, 2);
        assert_eq!(deletion.retained_count, 0);
        assert!(deletion.verify.valid);
        let verification = log.verify().unwrap();
        assert!(verification.valid);
        assert_eq!(verification.complete_frames, 1);
        let _ = fs::remove_dir_all(&dir);
    }
}
