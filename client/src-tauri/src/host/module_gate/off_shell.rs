//! Compile-time stand-in for the remote terminal module in `test-no-terminal`
//! builds. The module is excluded as a whole; the host loop still observes an
//! empty terminal status list and every terminal request is refused.

#![allow(dead_code)]

use std::sync::{Arc, OnceLock};

use airhand_link::host::shell_off::LocalTerm;
use tokio::sync::watch;

/// Empty terminal status list holder.
pub(crate) struct ShellHost {
    tx: watch::Sender<()>,
}

impl ShellHost {
    fn new() -> Self {
        let (tx, _rx) = watch::channel(());
        Self { tx }
    }

    /// Watches terminal list changes (never fires in this build).
    pub(crate) fn subscribe(&self) -> watch::Receiver<()> {
        self.tx.subscribe()
    }

    /// Lists local terminals (always empty in this build).
    pub(crate) fn list(&self) -> Vec<LocalTerm> {
        Vec::new()
    }

    /// Terminates one local terminal (no-op in this build).
    pub(crate) fn terminate(&self, _number: u32) {}

    /// Terminates all local terminals (no-op in this build).
    pub(crate) fn kill_all(&self) {}
}

static HOST: OnceLock<Arc<ShellHost>> = OnceLock::new();

/// Returns the process-wide empty terminal host.
pub(crate) fn host() -> Arc<ShellHost> {
    HOST.get_or_init(|| Arc::new(ShellHost::new())).clone()
}

/// Remote terminal is never allowed in this build.
pub(crate) fn allowed() -> bool {
    false
}

/// The terminal module is compiled out of `test-no-terminal` builds.
pub(crate) fn supported() -> bool {
    false
}

/// Enables or disables remote terminals (no-op in this build).
pub(crate) fn set_allowed(_on: bool) {}

/// Ends all terminals after a view-only or policy change (no-op).
pub(crate) fn kill_all() {
    host().kill_all();
}
