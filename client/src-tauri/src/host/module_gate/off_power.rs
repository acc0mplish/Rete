//! No-op stand-in for the system power module when it is excluded from the
//! build: Linux hosts, where `system.power` declares no Linux platform, and
//! `test-no-terminal` test builds. The real module lives in `power.rs`; this
//! file keeps the call-site API available without compiling or referencing
//! that manifest-owned source path.

#![allow(dead_code)]

use std::sync::LazyLock;
use std::sync::atomic::{AtomicBool, Ordering};

/// Session-scoped power holder (no assertions are acquired in this build).
pub struct Awake(());

/// Host-running power holder (no assertions are acquired in this build).
pub struct Hosting(());

/// Terminal-session power holder (no assertions are acquired in this build).
pub struct StayUp;

/// Virtual-display power holder (no assertions are acquired in this build).
#[cfg(target_os = "macos")]
pub struct Running;

/// Keeps the display awake for one session (no-op in this build).
pub fn keep_awake() -> Awake {
    Awake(())
}

/// Keeps the computer awake for a terminal session (no-op in this build).
pub fn stay_up() -> StayUp {
    StayUp
}

/// Wakes a sleeping display (no-op in this build).
pub fn wake_display() {}

/// Wakes the standby display on lid close (no-op in this build).
#[cfg(target_os = "macos")]
pub(super) fn wake_standby_display() {}

/// Keeps the computer awake while a virtual display is in use (no-op).
#[cfg(target_os = "macos")]
pub fn keep_running() -> Running {
    Running
}

/// Reports whether the host runs on AC power (always false in this build).
#[cfg(target_os = "macos")]
pub fn on_ac() -> bool {
    false
}

/// "Prevent automatic sleeping" setting, kept so menu toggles remain stable
/// even though no power assertions are held in this build.
static PREVENT_SLEEP: LazyLock<AtomicBool> =
    LazyLock::new(|| AtomicBool::new(crate::config::settings().prevent_sleep));

/// Whether "prevent automatic sleeping" is switched on.
pub fn prevent_sleep() -> bool {
    PREVENT_SLEEP.load(Ordering::Relaxed)
}

/// Switches "prevent automatic sleeping" on or off (state only, no assertions).
pub fn set_prevent_sleep(on: bool) {
    PREVENT_SLEEP.store(on, Ordering::Relaxed);
}

/// Marks the host as running (no-op in this build).
pub fn hosting() -> Hosting {
    Hosting(())
}
