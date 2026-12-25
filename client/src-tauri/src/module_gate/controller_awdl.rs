//! Minimal `crate::awdl` stand-in for the `profile-controller` build.
//!
//! `awdl/` is the `system.awdl` host-only code path and the controller seed
//! excludes it. The tray/status surface still references the AWDL view type;
//! this stand-in reports the feature as disabled.

#![allow(dead_code)]

use tauri::AppHandle;

use crate::status::StatusHub;

/// AWDL helper installation state.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Installed {
    Yes,
    No,
    Outdated,
}

/// Menu/status view of the "pause AWDL" host toggle.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct View {
    pub enabled: bool,
    pub installed: Installed,
    pub paused: bool,
    pub error: Option<String>,
    pub busy: bool,
}

/// Session-scoped AWDL guard (drop releases it).
pub struct Session;

/// Initialize the AWDL state holder.
pub fn init(_hub: &StatusHub) {}

/// Current view.
pub fn view() -> View {
    View {
        enabled: false,
        installed: Installed::No,
        paused: false,
        error: None,
        busy: false,
    }
}

/// Whether "pause AWDL" is enabled.
pub fn enabled() -> bool {
    false
}

/// Whether a remote session should tell the controller about Wi-Fi AWDL.
pub fn hint() -> bool {
    false
}

/// Session guard for the console.
pub fn session() -> Session {
    Session
}

/// Toggle "pause AWDL" (inert in controller builds).
pub fn toggle(_app: &AppHandle) {}

/// Repair the AWDL helper (inert in controller builds).
pub fn repair(_app: &AppHandle) {}

/// Whether the AWDL helper is installed.
pub fn present() -> bool {
    false
}

/// Remove the AWDL helper during uninstall.
pub fn remove() -> Result<(), String> {
    Ok(())
}
