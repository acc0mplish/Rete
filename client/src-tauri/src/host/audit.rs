//! Host audit adapter: persists snapshot enforcement audit records through the
//! M1 local audit log hash chain.
//!
//! The adapter implements `rete_link::enforcement::SnapshotAuditSink` so
//! `DesktopGate`'s enforcement hub records snapshot exceptions durably. Storage
//! failures are returned to the caller as `SnapshotAuditError`; the session
//! path then applies its fail-closed behavior for risky modules.

use std::fs::OpenOptions;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use rete_audit::paths::{
    AuditScope, default_audit_path, ensure_default_audit_path, grant_ledger_path,
};
use rete_audit::storage::{AuditLog, now_unix};
use rete_audit::{
    AuditError, AuditLock, FailClosedHook, GrantLedger, LOCAL_EVENTS, RunningSessions, is_risky,
};
use rete_link::enforcement::{
    AuditFailClosedAction, SnapshotAuditError, SnapshotAuditRecord, SnapshotAuditSink,
};
use tokio::sync::broadcast;

/// Durable audit sink for host snapshot exception records.
pub(crate) struct HostAuditSink {
    path: Result<PathBuf, String>,
    log: Mutex<Option<Arc<AuditLog>>>,
    hook: Mutex<FailClosedHook>,
    /// Cached write-probe result for risky module session starts. `Some(true)`
    /// avoids re-running the full log verification on every request.
    probe: Mutex<Option<bool>>,
    /// Fail-closed actions delivered to every subscribed host session loop.
    failures: broadcast::Sender<AuditFailClosedAction>,
}

/// Adapter turning the frozen `RunningSessions` callbacks into live host
/// session actions.
struct HostFailClosedSessions {
    failures: broadcast::Sender<AuditFailClosedAction>,
}

impl RunningSessions for HostFailClosedSessions {
    fn kill_terminal_sessions(&mut self) {
        let _ = self
            .failures
            .send(AuditFailClosedAction::KillTerminalSessions);
    }

    fn release_mic_leases(&mut self) {
        let _ = self.failures.send(AuditFailClosedAction::ReleaseMicLeases);
    }

    fn end_files_sessions(&mut self) {
        let _ = self.failures.send(AuditFailClosedAction::EndFilesSessions);
    }
}

impl HostAuditSink {
    /// Creates a sink that opens and writes the audit log at `path` lazily.
    ///
    /// Explicit paths are prepared through the normal `AuditLog::open` path and
    /// never trigger legacy default-path migration.
    pub(crate) fn new(path: impl Into<PathBuf>) -> Self {
        Self::from_path_result(Ok(path.into()))
    }

    /// Creates a sink at the frozen default (`rete`) audit path for this
    /// process.
    ///
    /// Windows SYSTEM agent processes use the system scope; user-profile
    /// processes (including macOS and Linux hosts) use the user-profile scope.
    /// Startup prepares storage before any log is opened. A preparation
    /// failure is retained so risky module sessions fail closed.
    pub(crate) fn default_host() -> Self {
        Self::from_path_result(ensure_default_host_audit_storage())
    }

    fn from_path_result(path: Result<PathBuf, AuditError>) -> Self {
        let (failures, _) = broadcast::channel(32);
        Self {
            path: path.map_err(|error| error.to_string()),
            log: Mutex::new(None),
            hook: Mutex::new(FailClosedHook::new()),
            probe: Mutex::new(None),
            failures,
        }
    }

    fn log(&self) -> Result<Arc<AuditLog>, SnapshotAuditError> {
        let path = self.path.as_ref().map_err(|error| {
            SnapshotAuditError::new(format!("host audit path unavailable: {error}"))
        })?;
        let mut slot = self.log.lock().unwrap_or_else(|error| error.into_inner());
        if let Some(log) = slot.as_ref() {
            return Ok(Arc::clone(log));
        }
        let log = Arc::new(AuditLog::open(path).map_err(|error| {
            SnapshotAuditError::new(format!("host audit storage open failed: {error}"))
        })?);
        *slot = Some(Arc::clone(&log));
        Ok(log)
    }

    fn observe(&self, ok: bool) {
        *self.probe.lock().unwrap_or_else(|error| error.into_inner()) = Some(ok);
        let mut hook = self.hook.lock().unwrap_or_else(|error| error.into_inner());
        if ok {
            hook.audit_succeeded();
        } else {
            let mut sessions = HostFailClosedSessions {
                failures: self.failures.clone(),
            };
            hook.audit_failed(&mut sessions);
        }
    }

    /// Probes whether durable audit storage can accept new writes.
    ///
    /// The probe verifies the existing chain once and then performs a real
    /// append-mode open plus fsync without changing the log bytes. A read-only
    /// verification alone must not clear a previous failure state.
    fn probe_storage(&self) -> Result<(), SnapshotAuditError> {
        let log = self.log()?;
        let _lock = AuditLock::acquire_with_timeout(log.path(), log.config().lock_timeout)
            .map_err(|error| SnapshotAuditError::new(format!("host audit lock failed: {error}")))?;
        let bytes = match std::fs::read(log.path()) {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Vec::new(),
            Err(error) => {
                return Err(SnapshotAuditError::new(format!(
                    "host audit read failed: {error}"
                )));
            }
        };
        let verification = rete_audit::verify_bytes(&bytes);
        if !verification.valid {
            return Err(SnapshotAuditError::new(format!(
                "host audit verification failed: {:?}",
                verification.failures
            )));
        }
        let mut file = OpenOptions::new()
            .append(true)
            .open(log.path())
            .map_err(|error| {
                SnapshotAuditError::new(format!("host audit write probe failed: {error}"))
            })?;
        file.write_all(&[])
            .and_then(|()| file.sync_all())
            .map_err(|error| {
                SnapshotAuditError::new(format!("host audit write probe failed: {error}"))
            })?;
        Ok(())
    }
}

/// Maps the process role to the frozen audit storage scope.
///
/// Only the Windows SYSTEM service agent uses the system scope; every
/// user-profile process (including macOS and Linux hosts) uses user-profile.
const fn scope_for(windows_agent: bool) -> AuditScope {
    if windows_agent {
        AuditScope::System
    } else {
        AuditScope::UserProfile
    }
}

fn default_scope() -> AuditScope {
    #[cfg(windows)]
    {
        scope_for(crate::winsvc::is_agent())
    }
    #[cfg(not(windows))]
    {
        scope_for(false)
    }
}

/// Resolves the frozen default (`rete`) audit log path for this host process.
///
/// Pure path resolution with no filesystem side effects.
pub(crate) fn default_host_audit_path() -> Result<PathBuf, AuditError> {
    default_audit_path(default_scope())
}

/// Ensures default host audit storage exists: prepares the storage directory
/// and log before any host component opens it.
fn ensure_default_host_audit_storage() -> Result<PathBuf, AuditError> {
    ensure_default_audit_path(default_scope())
}

/// Resolves the persistent grant ledger path beside the default audit log.
///
/// The ledger always lives as `grants.log` next to `audit.log` in the same
/// user-profile or system audit directory (see `rete_audit::paths`).
/// This resolver is pure; startup opens the ledger via
/// [`open_default_grant_ledger`], which migrates and prepares default storage
/// first.
#[cfg_attr(not(test), allow(dead_code))]
pub(crate) fn default_grant_ledger_path() -> Result<PathBuf, AuditError> {
    default_host_audit_path().map(|path| grant_ledger_path(&path))
}

/// Opens the persistent grant ledger beside the default host audit log.
///
/// Ensures default audit storage first before opening/creating `grants.log`
/// at the `rete` path.
pub(crate) fn open_default_grant_ledger() -> Result<GrantLedger, AuditError> {
    open_grant_ledger_at(ensure_default_host_audit_storage()?)
}

/// Opens the persistent grant ledger beside an explicit audit log path.
///
/// `GrantLedger::open` derives `grants.log` in the audit log's directory and
/// enforces the frozen private permissions, so fixture tests can inject a
/// temporary audit-log path without touching the user's real audit storage.
pub(crate) fn open_grant_ledger_at(
    audit_log_path: impl AsRef<Path>,
) -> Result<GrantLedger, AuditError> {
    let ledger = GrantLedger::open(audit_log_path.as_ref())?;
    // Restore the persisted consumption/cancellation ledger at startup. A
    // corrupt ledger must fail closed before any approval outcome is accepted.
    // The all-zero request id is the broadcast-cancel sentinel and never a
    // stored approval request.
    ledger.status(&[0u8; 16])?;
    Ok(ledger)
}

impl SnapshotAuditSink for HostAuditSink {
    fn record(&self, record: SnapshotAuditRecord) -> Result<(), SnapshotAuditError> {
        let result = (|| {
            let log = self.log()?;
            // Local events require zero peer/session identifiers and an empty
            // summary by the frozen record contract. Non-local records keep
            // the controller peer hash prefix and the random 16-byte session
            // audit id supplied by the session supervisor.
            let local = LOCAL_EVENTS.contains(&record.event.as_u8());
            let (peer_device, session_id) = if local {
                ([0u8; 16], [0u8; 16])
            } else {
                (record.peer_device, record.session_audit_id)
            };
            log.append_event(
                now_unix(),
                record.event,
                &record.module,
                Some(record.reason),
                peer_device,
                session_id,
                Vec::new(),
            )
            .map(|_| ())
            .map_err(|error| SnapshotAuditError::new(format!("host audit append failed: {error}")))
        })();
        self.observe(result.is_ok());
        result
    }

    fn record_module_toggle(
        &self,
        module: &str,
        enabled: bool,
        now: rete_module::constraints::Timestamp,
    ) -> Result<(), SnapshotAuditError> {
        let result = (|| {
            let log = self.log()?;
            let event = if enabled {
                rete_audit::AuditEventValue::ModuleEnabled
            } else {
                rete_audit::AuditEventValue::ModuleDisabled
            };
            log.append_local_event(now, event, module, None)
                .map(|_| ())
                .map_err(|error| {
                    SnapshotAuditError::new(format!("host audit append failed: {error}"))
                })
        })();
        self.observe(result.is_ok());
        result
    }

    fn check_new_session(&self, module: &str) -> Result<(), SnapshotAuditError> {
        if !is_risky(module) {
            return Ok(());
        }
        let cached = *self.probe.lock().unwrap_or_else(|error| error.into_inner());
        if cached != Some(true) {
            let probe = self.probe_storage();
            self.observe(probe.is_ok());
            probe?;
        }
        let gate = {
            let hook = self.hook.lock().unwrap_or_else(|error| error.into_inner());
            hook.check_new_session(module)
        };
        gate.map_err(|reason| {
            SnapshotAuditError::new(format!("host audit unavailable: {reason:?}"))
        })
    }

    fn subscribe_fail_closed(&self) -> Option<broadcast::Receiver<AuditFailClosedAction>> {
        Some(self.failures.subscribe())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    use rete_audit::{ZERO_HASH, verify_bytes};
    use rete_module::audit::AuditEventKind;
    use rete_module::decision::SnapshotExceptionKind;
    use rete_module::reason::ReasonCode;

    static TEMP_SEQUENCE: AtomicU64 = AtomicU64::new(0);

    struct TempDir(PathBuf);

    impl TempDir {
        fn new(label: &str) -> Self {
            let nanos = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos();
            let path = std::env::temp_dir().join(format!(
                "rete-host-audit-{label}-{}-{nanos}-{}",
                std::process::id(),
                TEMP_SEQUENCE.fetch_add(1, Ordering::Relaxed)
            ));
            fs::create_dir_all(&path).unwrap();
            Self(path)
        }

        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn snapshot_record(
        session_id: u64,
        event: rete_module::audit::AuditEventValue,
        exception: SnapshotExceptionKind,
        reason: ReasonCode,
    ) -> SnapshotAuditRecord {
        let mut session_audit_id = [0u8; 16];
        session_audit_id[..8].copy_from_slice(&session_id.to_be_bytes());
        SnapshotAuditRecord {
            session_id,
            peer_device: [0u8; 16],
            session_audit_id,
            module: "terminal".to_owned(),
            exception,
            reason,
            event,
            kind: AuditEventKind::Module,
            terminate_subsession: true,
            core_session_continues: true,
        }
    }

    #[test]
    fn storage_scope_selects_system_only_for_windows_agent() {
        assert_eq!(super::scope_for(false), AuditScope::UserProfile);
        assert_eq!(super::scope_for(true), AuditScope::System);
    }

    #[test]
    fn default_grant_ledger_path_is_beside_default_audit_log() {
        let audit_path = super::default_host_audit_path().unwrap();
        let ledger_path = super::default_grant_ledger_path().unwrap();
        assert_eq!(ledger_path, rete_audit::grant_ledger_path(&audit_path));
        assert_eq!(
            ledger_path.file_name().and_then(|name| name.to_str()),
            Some("grants.log")
        );
        assert_eq!(ledger_path.parent(), audit_path.parent());
        assert_eq!(
            audit_path.parent().and_then(|parent| parent.file_name()),
            Some(std::ffi::OsStr::new("rete"))
        );
        #[cfg(windows)]
        let agent = crate::winsvc::is_agent();
        #[cfg(not(windows))]
        let agent = false;
        assert_eq!(super::default_scope(), super::scope_for(agent));
    }

    #[test]
    fn default_host_migration_failure_fails_closed_for_risky_modules() {
        let sink = HostAuditSink::from_path_result(Err(AuditError::MigrationConflict(
            "legacy and new audit storage both exist".to_owned(),
        )));
        let mut rx = sink
            .subscribe_fail_closed()
            .expect("host sink exposes fail-closed actions");

        assert!(sink.check_new_session("terminal").is_err());
        let mut actions = Vec::new();
        while let Ok(action) = rx.try_recv() {
            actions.push(action);
        }
        assert_eq!(
            actions,
            vec![
                AuditFailClosedAction::KillTerminalSessions,
                AuditFailClosedAction::ReleaseMicLeases,
                AuditFailClosedAction::EndFilesSessions,
            ]
        );

        for module in rete_audit::FailClosedHook::risky_modules() {
            assert!(
                sink.check_new_session(module).is_err(),
                "{module} must fail closed when legacy migration fails"
            );
        }
        assert_eq!(
            sink.check_new_session("ui.branding"),
            Ok(()),
            "non-risky modules ignore audit unavailability after migration failure"
        );

        let error = sink
            .record(snapshot_record(
                7,
                rete_audit::AuditEventValue::ModuleDenied,
                SnapshotExceptionKind::PolicyImmediateDeny,
                ReasonCode::PolicyDenied,
            ))
            .expect_err("failed migration must prevent audit record writes");
        assert!(error.detail.contains("host audit"), "{error}");
    }

    #[test]
    fn grant_ledger_opens_beside_an_explicit_audit_path() {
        let temp = TempDir::new("ledger-path");
        let audit_path = temp.path().join("audit.log");
        let ledger = super::open_grant_ledger_at(&audit_path).unwrap();
        assert_eq!(ledger.path(), temp.path().join("grants.log"));
        assert!(ledger.path().exists());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let dir_mode = fs::metadata(temp.path()).unwrap().permissions().mode() & 0o777;
            let file_mode = fs::metadata(ledger.path()).unwrap().permissions().mode() & 0o777;
            assert_eq!(dir_mode, 0o700);
            assert_eq!(file_mode, 0o600);
        }
    }

    #[test]
    fn records_persist_through_the_audit_chain() {
        let temp = TempDir::new("chain");
        let path = temp.path().join("audit.log");
        let sink = HostAuditSink::new(&path);

        let denied = snapshot_record(
            0x0102_0304_0506_0708,
            rete_audit::AuditEventValue::ModuleDenied,
            SnapshotExceptionKind::PolicyImmediateDeny,
            ReasonCode::PolicyDenied,
        );
        sink.record(denied).unwrap();

        let disabled = snapshot_record(
            0x0102_0304_0506_0708,
            rete_audit::AuditEventValue::ModuleDisabled,
            SnapshotExceptionKind::LocalRuntimeDisabled,
            ReasonCode::DisabledLocal,
        );
        sink.record(disabled).unwrap();

        let bytes = fs::read(&path).unwrap();
        let verification = verify_bytes(&bytes);
        assert!(verification.valid, "{:?}", verification.failures);
        assert_eq!(verification.complete_frames, 2);

        let scan = rete_audit::engine::scan(&bytes);
        assert_eq!(scan.frames.len(), 2);
        let first = scan.frames[0].record.as_ref().unwrap();
        let second = scan.frames[1].record.as_ref().unwrap();

        assert_eq!(first.event, 2);
        assert_eq!(first.module, "terminal");
        assert_eq!(first.reason, ReasonCode::PolicyDenied.as_u8());
        assert_eq!(first.peer_device, [0u8; 16]);
        let mut expected_session = [0u8; 16];
        expected_session[..8].copy_from_slice(&0x0102_0304_0506_0708u64.to_be_bytes());
        assert_eq!(first.session_id, expected_session);
        assert_eq!(first.prev_hash, ZERO_HASH);

        assert_eq!(second.event, 5);
        assert_eq!(second.module, "terminal");
        assert_eq!(second.reason, ReasonCode::DisabledLocal.as_u8());
        assert_eq!(second.peer_device, [0u8; 16]);
        assert_eq!(second.session_id, [0u8; 16]);
        assert_eq!(second.prev_hash, first.hash);
        assert!(second.summary.is_empty());
    }

    #[test]
    fn storage_failure_is_returned_to_the_session() {
        let temp = TempDir::new("failure");
        let blocker = temp.path().join("blocker");
        fs::write(&blocker, b"not a directory").unwrap();
        let sink = HostAuditSink::new(blocker.join("audit.log"));

        let error = sink
            .record(snapshot_record(
                7,
                rete_audit::AuditEventValue::ModuleDenied,
                SnapshotExceptionKind::PolicyImmediateDeny,
                ReasonCode::PolicyDenied,
            ))
            .expect_err("blocked audit path must fail");
        assert!(
            error.detail.contains("host audit"),
            "unexpected detail: {}",
            error.detail
        );
    }

    #[test]
    fn new_risky_session_check_fails_closed_when_storage_is_unavailable() {
        let temp = TempDir::new("availability");
        let blocker = temp.path().join("blocker");
        fs::write(&blocker, b"not a directory").unwrap();
        let sink = HostAuditSink::new(blocker.join("audit.log"));

        for module in rete_audit::FailClosedHook::risky_modules() {
            assert!(
                sink.check_new_session(module).is_err(),
                "{module} must fail closed when audit storage is unavailable"
            );
        }
        assert_eq!(
            sink.check_new_session("ui.branding"),
            Ok(()),
            "non-risky modules ignore audit unavailability"
        );

        let good = HostAuditSink::new(temp.path().join("audit.log"));
        for module in rete_audit::FailClosedHook::risky_modules() {
            assert_eq!(good.check_new_session(module), Ok(()), "{module}");
        }
    }

    #[test]
    fn fail_closed_actions_are_broadcast_to_subscribers() {
        let temp = TempDir::new("actions");
        let blocker = temp.path().join("blocker");
        fs::write(&blocker, b"not a directory").unwrap();
        let sink = HostAuditSink::new(blocker.join("audit.log"));
        let mut rx = sink
            .subscribe_fail_closed()
            .expect("host sink exposes fail-closed actions");

        assert!(sink.check_new_session("terminal").is_err());
        let mut actions = Vec::new();
        while let Ok(action) = rx.try_recv() {
            actions.push(action);
        }
        assert_eq!(
            actions,
            vec![
                AuditFailClosedAction::KillTerminalSessions,
                AuditFailClosedAction::ReleaseMicLeases,
                AuditFailClosedAction::EndFilesSessions,
            ]
        );
        assert_eq!(sink.check_new_session("ui.branding"), Ok(()));
        assert!(rx.try_recv().is_err());
    }

    #[test]
    fn record_failure_broadcasts_fail_closed_actions() {
        let temp = TempDir::new("record-actions");
        let blocker = temp.path().join("blocker");
        fs::write(&blocker, b"not a directory").unwrap();
        let sink = HostAuditSink::new(blocker.join("audit.log"));
        let mut rx = sink
            .subscribe_fail_closed()
            .expect("host sink exposes fail-closed actions");

        sink.record(snapshot_record(
            7,
            rete_audit::AuditEventValue::ModuleDenied,
            SnapshotExceptionKind::PolicyImmediateDeny,
            ReasonCode::PolicyDenied,
        ))
        .expect_err("blocked audit path must fail");
        let mut actions = Vec::new();
        while let Ok(action) = rx.try_recv() {
            actions.push(action);
        }
        assert_eq!(
            actions,
            vec![
                AuditFailClosedAction::KillTerminalSessions,
                AuditFailClosedAction::ReleaseMicLeases,
                AuditFailClosedAction::EndFilesSessions,
            ]
        );
        assert!(sink.check_new_session("terminal").is_err());
    }

    #[test]
    fn cached_availability_avoids_repeated_log_verify_on_lock_contention() {
        let temp = TempDir::new("cache");
        let path = temp.path().join("audit.log");
        let sink = HostAuditSink::new(&path);
        assert_eq!(sink.check_new_session("terminal"), Ok(()));
        assert!(path.exists());

        let lock_path = rete_audit::audit_lock_path(&path);
        fs::write(
            &lock_path,
            format!(
                "pid={}\nstarted_at={}\ntoken=held\n",
                std::process::id(),
                rete_audit::lock::now_unix_secs()
            ),
        )
        .unwrap();
        let started = std::time::Instant::now();
        assert_eq!(sink.check_new_session("terminal"), Ok(()));
        assert!(
            started.elapsed() < std::time::Duration::from_millis(1500),
            "cached probe must not wait on audit lock contention"
        );
        fs::remove_file(lock_path).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn read_only_verify_does_not_clear_audit_failure_state() {
        use std::os::unix::fs::PermissionsExt;

        let temp = TempDir::new("write-probe");
        let path = temp.path().join("audit.log");
        let sink = HostAuditSink::new(&path);
        let _rx = sink.subscribe_fail_closed().unwrap();
        assert_eq!(sink.check_new_session("terminal"), Ok(()));
        assert!(path.exists());

        fs::set_permissions(&path, fs::Permissions::from_mode(0o400)).unwrap();
        sink.record(snapshot_record(
            7,
            rete_audit::AuditEventValue::ModuleDenied,
            SnapshotExceptionKind::PolicyImmediateDeny,
            ReasonCode::PolicyDenied,
        ))
        .expect_err("read-only audit log must reject append writes");

        // Read-only verification would succeed, but the write probe fails so
        // the failure state must remain closed.
        assert!(sink.check_new_session("terminal").is_err());
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
        assert_eq!(sink.check_new_session("terminal"), Ok(()));
    }

    #[test]
    fn records_preserve_peer_hash_prefix_and_random_session_audit_id() {
        let temp = TempDir::new("identity");
        let path = temp.path().join("audit.log");
        let sink = HostAuditSink::new(&path);

        let mut record = snapshot_record(
            0x0102_0304_0506_0708,
            rete_audit::AuditEventValue::ModuleDenied,
            SnapshotExceptionKind::PolicyImmediateDeny,
            ReasonCode::PolicyDenied,
        );
        record.peer_device = [0xAB; 16];
        record.session_audit_id = [0xCD; 16];
        sink.record(record).unwrap();

        let bytes = fs::read(&path).unwrap();
        let scan = rete_audit::engine::scan(&bytes);
        let saved = scan.frames[0].record.as_ref().unwrap();
        assert_eq!(saved.peer_device, [0xAB; 16]);
        assert_eq!(saved.session_id, [0xCD; 16]);

        // Local events stay zero per the frozen record contract.
        sink.record(snapshot_record(
            9,
            rete_audit::AuditEventValue::ModuleDisabled,
            SnapshotExceptionKind::LocalRuntimeDisabled,
            ReasonCode::DisabledLocal,
        ))
        .unwrap();
        let bytes = fs::read(&path).unwrap();
        let scan = rete_audit::engine::scan(&bytes);
        let local = scan.frames[1].record.as_ref().unwrap();
        assert_eq!(local.peer_device, [0u8; 16]);
        assert_eq!(local.session_id, [0u8; 16]);
    }
}
