//! Entry point for the headless `profile-agent` desktop build.
//!
//! The agent profile compiles only the host identity/host/terminal core plus
//! its direct dependencies (no controller UI, no tray/console, no capture,
//! audio, mic or clipboard modules). It runs the host connection loop and keeps
//! the configuration file alive, without creating any Tauri windows.

use tracing::warn;

/// Start the headless agent process.
pub(crate) fn run() {
    // Windows: SYSTEM host sessions spawn the terminal helper as `--terminal`
    // with the signed-in user's token. Dispatch it before starting a host loop.
    #[cfg(all(windows, not(feature = "test-no-terminal")))]
    if let Some(args) = terminal_helper_args() {
        std::process::exit(crate::host::terminal::helper::helper_main(&args));
    }
    init_logging();
    if let Err(e) = crate::config::ensure_file() {
        warn!("can't create the configuration file: {e:#}");
    }
    crate::config::keep_file();
    crate::host::run_agent();
}

#[cfg(all(windows, not(feature = "test-no-terminal")))]
fn terminal_helper_args() -> Option<Vec<String>> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    (args.first().map(String::as_str) == Some("--terminal")).then(|| args[1..].to_vec())
}

fn init_logging() {
    let filter = crate::env_compat::var("LOG")
        .ok()
        .and_then(|value| tracing_subscriber::EnvFilter::try_new(value).ok())
        .unwrap_or_else(|| tracing_subscriber::EnvFilter::new("info,quinn=warn,quinn_proto=warn"));
    let _ = tracing_subscriber::fmt()
        .with_env_filter(filter)
        .with_writer(std::io::stderr)
        .try_init();
}
