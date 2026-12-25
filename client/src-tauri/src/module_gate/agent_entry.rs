//! Entry point for the headless `profile-agent` desktop build.
//!
//! The agent profile compiles only the host identity/host/terminal core plus
//! its direct dependencies (no controller UI, no tray/console, no capture,
//! audio, mic or clipboard modules). It runs the host connection loop and keeps
//! the configuration file alive, without creating any Tauri windows.

use tracing::warn;

/// Start the headless agent process.
pub(crate) fn run() {
    init_logging();
    if let Err(e) = crate::config::ensure_file() {
        warn!("can't create the configuration file: {e:#}");
    }
    crate::config::keep_file();
    crate::host::run_agent();
}

fn init_logging() {
    let filter = tracing_subscriber::EnvFilter::try_from_env("AIRHAND_LOG")
        .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info,quinn=warn,quinn_proto=warn"));
    let _ = tracing_subscriber::fmt()
        .with_env_filter(filter)
        .with_writer(std::io::stderr)
        .try_init();
}
