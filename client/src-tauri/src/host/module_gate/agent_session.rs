//! Minimal host session module for the `profile-agent` build.
//!
//! The agent seed has no desktop session module (capture/audio/input/mic are
//! all excluded), so the full `host/session.rs` platform implementation is not
//! compiled. `terminal.rs` still reads `session::PLATFORM`, and the host loop
//! calls `session::run`; this stand-in keeps both surfaces available.

#![allow(dead_code)]

use std::sync::Arc;

use airhand_link::host::Incoming;

use super::gate::DesktopGate;

/// Platform reported in a host Hello message.
#[cfg(windows)]
pub(crate) const PLATFORM: airhand_proto::session::Platform =
    airhand_proto::session::Platform::Windows;
/// Platform reported in a host Hello message.
#[cfg(target_os = "macos")]
pub(crate) const PLATFORM: airhand_proto::session::Platform =
    airhand_proto::session::Platform::Mac;
/// Platform reported in a host Hello message.
#[cfg(not(any(windows, target_os = "macos")))]
pub(crate) const PLATFORM: airhand_proto::session::Platform =
    airhand_proto::session::Platform::Linux;

/// Run one incoming agent session. Desktop capture is outside the agent seed,
/// so the session stays open until the local user kicks controllers.
pub(crate) async fn run(inc: Incoming, _gate: Arc<DesktopGate>) {
    let mut kick = inc.kick;
    while kick.changed().await.is_ok() {}
}
