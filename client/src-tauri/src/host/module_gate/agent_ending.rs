//! Minimal session-ending surface for the `profile-agent` build.
//!
//! `host/ending.rs` is under the `host/` umbrella (`core.host` is included),
//! but it depends on virtual display/capture helpers outside the agent seed;
//! the headless agent never locks the screen, so this stand-in is inert.

#![allow(dead_code)]

/// Whether "lock the screen when remote control ends" is enabled.
pub(crate) fn lock_on_end() -> bool {
    false
}

/// Set the lock-on-end preference (inert).
pub(crate) fn set_lock_on_end(_on: bool) {}

/// Process exit hook (no-op).
pub(crate) fn shutdown() {}
