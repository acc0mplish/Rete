//! Fail-closed integration hooks between audit storage and running modules.
//!
//! PRD-3 section 11: on audit failure, new sessions for risky modules are
//! blocked with [`ReasonCode::AuditUnavailable`], running terminal sessions
//! are killed, mic leases are released and files sessions are ended. Non-risky
//! modules (including `ui.branding`) ignore audit unavailability and keep
//! their policy/entitlement result, matching the E-08 priority table.

use airhand_module::audit::AuditEventValue;
use airhand_module::decision::{AuditAvailability, RISKY_MODULES, is_risky};
use airhand_module::reason::ReasonCode;

use crate::engine::VerifyResult;
use crate::error::AuditError;
use crate::record::AuditRecord;
use crate::storage::{AuditLog, EventAuditOutcome, RecoveryReport};

/// Side effects the audit failure hook must invoke on live module sessions.
pub trait RunningSessions {
    /// Kill every running terminal session.
    fn kill_terminal_sessions(&mut self);
    /// Release all held mic leases and discard queued audio.
    fn release_mic_leases(&mut self);
    /// End every active files session.
    fn end_files_sessions(&mut self);
}

/// Report of the fail-closed actions executed for one failure.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct FailClosedReport {
    /// Terminal sessions were killed.
    pub terminal_killed: bool,
    /// Mic leases were released.
    pub mic_leases_released: bool,
    /// Files sessions were ended.
    pub files_sessions_ended: bool,
}

/// Recording fake used by tests and by callers that only need counters.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct RecordingSessions {
    /// Number of terminal kill calls.
    pub terminal_kills: usize,
    /// Number of mic lease release calls.
    pub mic_releases: usize,
    /// Number of files session end calls.
    pub files_session_ends: usize,
}

impl RunningSessions for RecordingSessions {
    fn kill_terminal_sessions(&mut self) {
        self.terminal_kills += 1;
    }

    fn release_mic_leases(&mut self) {
        self.mic_releases += 1;
    }

    fn end_files_sessions(&mut self) {
        self.files_session_ends += 1;
    }
}

/// Tracks local audit availability and applies the PRD-3 fail-closed actions.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FailClosedHook {
    available: bool,
}

impl Default for FailClosedHook {
    fn default() -> Self {
        Self::new()
    }
}

impl FailClosedHook {
    /// Starts in the available state.
    pub fn new() -> Self {
        Self { available: true }
    }

    /// Returns whether audit writes currently succeed.
    pub fn is_available(&self) -> bool {
        self.available
    }

    /// Returns the pure-core audit availability input.
    pub fn availability(&self) -> AuditAvailability {
        if self.available {
            AuditAvailability::Available
        } else {
            AuditAvailability::Unavailable
        }
    }

    /// Marks the audit storage healthy after a successful write.
    pub fn audit_succeeded(&mut self) {
        self.available = true;
    }

    /// Marks audit storage unavailable and invokes the frozen fail-closed
    /// actions on running sessions.
    pub fn audit_failed(&mut self, sessions: &mut impl RunningSessions) -> FailClosedReport {
        self.available = false;
        sessions.kill_terminal_sessions();
        sessions.release_mic_leases();
        sessions.end_files_sessions();
        FailClosedReport {
            terminal_killed: true,
            mic_leases_released: true,
            files_sessions_ended: true,
        }
    }

    /// Observes a storage result, applying fail-closed actions on error.
    ///
    /// Returns `true` when the storage operation succeeded.
    pub fn observe_result(
        &mut self,
        result: Result<(), AuditError>,
        sessions: &mut impl RunningSessions,
    ) -> bool {
        match result {
            Ok(()) => {
                self.audit_succeeded();
                true
            }
            Err(_) => {
                self.audit_failed(sessions);
                false
            }
        }
    }

    /// Gate for starting a new module session.
    ///
    /// Risky modules fail closed with `audit_unavailable`; non-risky modules
    /// are allowed to continue to their policy/entitlement judgment.
    pub fn check_new_session(&self, module: &str) -> Result<(), ReasonCode> {
        if !self.available && is_risky(module) {
            Err(ReasonCode::AuditUnavailable)
        } else {
            Ok(())
        }
    }

    /// Returns the E-08 risky module set for callers that need to enumerate it.
    pub const fn risky_modules() -> [&'static str; 5] {
        RISKY_MODULES
    }
}

/// Audit log wrapper that feeds every storage result into a [`FailClosedHook`].
pub struct GuardedAudit<S: RunningSessions> {
    log: AuditLog,
    hook: FailClosedHook,
    sessions: S,
}

impl<S: RunningSessions> GuardedAudit<S> {
    /// Wraps an opened audit log and running-session control surface.
    pub fn new(log: AuditLog, sessions: S) -> Self {
        Self {
            log,
            hook: FailClosedHook::new(),
            sessions,
        }
    }

    /// Returns the underlying audit log.
    pub fn log(&self) -> &AuditLog {
        &self.log
    }

    /// Returns the fail-closed hook state.
    pub fn hook(&self) -> &FailClosedHook {
        &self.hook
    }

    /// Returns the running-session control surface.
    pub fn sessions(&self) -> &S {
        &self.sessions
    }

    /// Returns the running-session control surface mutably.
    pub fn sessions_mut(&mut self) -> &mut S {
        &mut self.sessions
    }

    /// Returns the current audit availability.
    pub fn availability(&self) -> AuditAvailability {
        self.hook.availability()
    }

    /// Gates a new module session through the fail-closed hook.
    pub fn check_new_session(&self, module: &str) -> Result<(), ReasonCode> {
        self.hook.check_new_session(module)
    }

    /// Verifies the log and fails closed when verification reports corruption.
    pub fn health_check(&mut self) -> Result<VerifyResult, AuditError> {
        match self.log.verify() {
            Ok(result) if result.valid => {
                self.hook.audit_succeeded();
                Ok(result)
            }
            Ok(result) => {
                self.hook.audit_failed(&mut self.sessions);
                Err(AuditError::Corrupt(format!(
                    "health check failed: {:?}",
                    result.failures
                )))
            }
            Err(error) => {
                self.hook.audit_failed(&mut self.sessions);
                Err(error)
            }
        }
    }

    /// Recovers the log and fails closed on error or corruption.
    pub fn recover(&mut self) -> Result<RecoveryReport, AuditError> {
        match self.log.recover() {
            Ok(report) => {
                self.hook.audit_succeeded();
                Ok(report)
            }
            Err(error) => {
                self.hook.audit_failed(&mut self.sessions);
                Err(error)
            }
        }
    }

    /// Appends one typed event, applying fail-closed actions on failure.
    #[allow(clippy::too_many_arguments)]
    pub fn record_event(
        &mut self,
        now: u64,
        event: AuditEventValue,
        module: &str,
        reason: Option<ReasonCode>,
        peer_device: [u8; 16],
        session_id: [u8; 16],
        summary: Vec<u8>,
    ) -> Result<EventAuditOutcome, AuditError> {
        match self
            .log
            .append_event(now, event, module, reason, peer_device, session_id, summary)
        {
            Ok(outcome) => {
                self.hook.audit_succeeded();
                Ok(outcome)
            }
            Err(error) => {
                self.hook.audit_failed(&mut self.sessions);
                Err(error)
            }
        }
    }

    /// Appends one local event, applying fail-closed actions on failure.
    pub fn record_local_event(
        &mut self,
        now: u64,
        event: AuditEventValue,
        module: &str,
        reason: Option<ReasonCode>,
    ) -> Result<EventAuditOutcome, AuditError> {
        match self.log.append_local_event(now, event, module, reason) {
            Ok(outcome) => {
                self.hook.audit_succeeded();
                Ok(outcome)
            }
            Err(error) => {
                self.hook.audit_failed(&mut self.sessions);
                Err(error)
            }
        }
    }

    /// Flushes pending rate-limit aggregates, applying fail-closed actions on
    /// failure.
    pub fn flush_aggregates(&mut self, now: u64) -> Result<Vec<AuditRecord>, AuditError> {
        match self.log.flush_aggregates(now) {
            Ok(records) => {
                self.hook.audit_succeeded();
                Ok(records)
            }
            Err(error) => {
                self.hook.audit_failed(&mut self.sessions);
                Err(error)
            }
        }
    }
}
