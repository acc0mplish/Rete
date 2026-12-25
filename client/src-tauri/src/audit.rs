//! Host audit adapter: persists snapshot enforcement audit records through the
//! M1 local audit log hash chain.
//!
//! The adapter implements `airhand_link::enforcement::SnapshotAuditSink` so
//! `DesktopGate`'s enforcement hub records snapshot exceptions durably. Storage
//! failures are returned to the caller as `SnapshotAuditError`; the session
//! path then applies its fail-closed behavior for risky modules.

use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use airhand_audit::LOCAL_EVENTS;
use airhand_audit::paths::{AuditScope, default_audit_path};
use airhand_audit::storage::{AuditLog, now_unix};
use airhand_link::enforcement::{SnapshotAuditError, SnapshotAuditRecord, SnapshotAuditSink};

/// Durable audit sink for host snapshot exception records.
pub(crate) struct HostAuditSink {
    path: Result<PathBuf, String>,
    log: Mutex<Option<Arc<AuditLog>>>,
}

impl HostAuditSink {
    /// Creates a sink that opens and writes the audit log at `path` lazily.
    pub(crate) fn new(path: impl Into<PathBuf>) -> Self {
        Self {
            path: Ok(path.into()),
            log: Mutex::new(None),
        }
    }

    /// Creates a sink at the frozen default audit path for this process.
    ///
    /// Windows SYSTEM agent processes use the system scope; user-profile
    /// processes (including macOS and Linux hosts) use the user-profile scope.
    pub(crate) fn default_host() -> Self {
        Self {
            path: default_audit_path(default_scope()).map_err(|error| error.to_string()),
            log: Mutex::new(None),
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
}

fn default_scope() -> AuditScope {
    #[cfg(windows)]
    if crate::winsvc::is_agent() {
        return AuditScope::System;
    }
    AuditScope::UserProfile
}

/// Encodes the host session identifier into the frozen 16-byte audit field.
///
/// `SnapshotAuditRecord` carries the host's u64 session id; the frozen audit
/// format stores a 16-byte session id. The identifier is mapped deterministically
/// into the leading eight bytes so records for the same session link visibly.
fn session_bytes(session_id: u64) -> [u8; 16] {
    let mut bytes = [0u8; 16];
    bytes[..8].copy_from_slice(&session_id.to_be_bytes());
    bytes
}

impl SnapshotAuditSink for HostAuditSink {
    fn record(&self, record: SnapshotAuditRecord) -> Result<(), SnapshotAuditError> {
        let log = self.log()?;
        // Local events require zero peer/session identifiers and an empty
        // summary by the frozen record contract.
        let local = LOCAL_EVENTS.contains(&record.event.as_u8());
        let (peer_device, session_id) = if local {
            ([0u8; 16], [0u8; 16])
        } else {
            ([0u8; 16], session_bytes(record.session_id))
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
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    use airhand_audit::{ZERO_HASH, verify_bytes};
    use airhand_module::audit::AuditEventKind;
    use airhand_module::decision::SnapshotExceptionKind;
    use airhand_module::reason::ReasonCode;

    static TEMP_SEQUENCE: AtomicU64 = AtomicU64::new(0);

    struct TempDir(PathBuf);

    impl TempDir {
        fn new(label: &str) -> Self {
            let nanos = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos();
            let path = std::env::temp_dir().join(format!(
                "airhand-host-audit-{label}-{}-{nanos}-{}",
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
        event: airhand_module::audit::AuditEventValue,
        exception: SnapshotExceptionKind,
        reason: ReasonCode,
    ) -> SnapshotAuditRecord {
        SnapshotAuditRecord {
            session_id,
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
    fn records_persist_through_the_audit_chain() {
        let temp = TempDir::new("chain");
        let path = temp.path().join("audit.log");
        let sink = HostAuditSink::new(&path);

        let denied = snapshot_record(
            0x0102_0304_0506_0708,
            airhand_audit::AuditEventValue::ModuleDenied,
            SnapshotExceptionKind::PolicyImmediateDeny,
            ReasonCode::PolicyDenied,
        );
        sink.record(denied).unwrap();

        let disabled = snapshot_record(
            0x0102_0304_0506_0708,
            airhand_audit::AuditEventValue::ModuleDisabled,
            SnapshotExceptionKind::LocalRuntimeDisabled,
            ReasonCode::DisabledLocal,
        );
        sink.record(disabled).unwrap();

        let bytes = fs::read(&path).unwrap();
        let verification = verify_bytes(&bytes);
        assert!(verification.valid, "{:?}", verification.failures);
        assert_eq!(verification.complete_frames, 2);

        let scan = airhand_audit::engine::scan(&bytes);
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
                airhand_audit::AuditEventValue::ModuleDenied,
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
}
