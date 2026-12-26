//! Minimal `crate::login_item` stand-in for the `profile-agent` build.
//!
//! `login_item.rs` belongs to `system.autostart` (Local only), which the agent
//! seed excludes. Status still references the login-item state enum; the
//! headless agent never registers a login item.

#![allow(dead_code)]

use std::path::PathBuf;

/// Login-item state shown by the status view.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum State {
    NotInstalled,
    Off,
    On,
    NeedsApproval,
}

/// Application bundle path (none in the headless agent profile).
pub fn bundle() -> Option<PathBuf> {
    None
}

/// Current login-item state.
pub fn state() -> Option<State> {
    None
}

/// Register or unregister login-on-open (no-op).
pub fn set(_on: bool, _interactive: bool) -> Result<State, String> {
    Ok(State::NotInstalled)
}

/// Run a closure on the login-item queue.
pub fn run_async(work: impl FnOnce() + Send + 'static) {
    work();
}
