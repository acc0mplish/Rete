//! Compile-time stand-in for the microphone module in `test-no-mic` builds.
//! The module is excluded as a whole; no native capture, encoder or lease is
//! compiled and the host reports the unsupported state.

use std::sync::{Arc, OnceLock};

use airhand_link::host::MicSink;
use airhand_proto::session::MicState;
use anyhow::Result;
use tokio::sync::watch;

/// Microphone state pair reported to controllers.
pub(crate) type Status = (MicState, Option<String>);

/// Empty microphone input sink.
#[derive(Default)]
pub(crate) struct MicInput;

impl MicSink for MicInput {
    fn packet(&self, _packet: Vec<u8>) {}
}

/// No microphone lease exists in this build.
pub(crate) struct MicLease;

impl MicLease {
    /// Reports the unsupported state.
    pub(crate) fn status(&self) -> Status {
        (MicState::Unsupported, None)
    }

    /// Waits for a lease state change; never resolves in this build.
    pub(crate) async fn changed(&mut self) -> Status {
        std::future::pending().await
    }
}

/// Tracks one session's microphone ownership (no-op in this build).
pub(crate) struct MicSession;

impl MicSession {
    /// Creates an empty session token.
    pub(crate) fn new(_session_id: u64) -> Self {
        Self
    }
}

/// Microphone support is disabled in this build.
pub(crate) fn supported() -> bool {
    false
}

/// Returns a receiver that never reports a lease owner change.
pub(crate) fn owner_changed() -> watch::Receiver<Option<u64>> {
    static OWNER: OnceLock<watch::Sender<Option<u64>>> = OnceLock::new();
    OWNER
        .get_or_init(|| {
            let (tx, _rx) = watch::channel(None);
            tx
        })
        .subscribe()
}

/// Reports the unsupported state for a session.
pub(crate) async fn probe(_session_id: u64) -> Status {
    (MicState::Unsupported, None)
}

/// Opening a microphone always fails as unsupported in this build.
pub(crate) fn open(_session_id: u64, _input: &Arc<MicInput>) -> Result<MicLease, MicState> {
    Err(MicState::Unsupported)
}

/// Session end hook (no-op in this build).
pub(crate) fn ended(_session_id: u64, _normal: bool) {}

/// Stale device cleanup (no-op in this build).
pub(crate) fn cleanup_stale() -> Result<()> {
    Ok(())
}

/// Shutdown hook (no-op in this build).
pub(crate) fn shutdown() -> Result<()> {
    Ok(())
}
