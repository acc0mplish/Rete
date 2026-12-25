//! Minimal camera receive surface for the `profile-agent` build.
//!
//! Agent builds exclude `crates/airhand-link/src/camera.rs` (`media.camera` is
//! outside the agent seed). The host stream reader still compiles a camera
//! task, so this stand-in drains nothing and completes immediately.

#![allow(dead_code)]

use bytes::Bytes;
use tokio::sync::watch;

use crate::lanes::LaneStreams;
use crate::secure::Opener;

/// One camera JPEG frame tagged with its request generation.
pub(crate) type Frame = (u32, Bytes);

/// Receive camera frames from the controller; no camera streams carry frames
/// in the agent profile, so the task simply waits for the stream lane to end.
pub(crate) async fn receive(
    mut streams: LaneStreams,
    _opener: Opener,
    _out: watch::Sender<Option<Frame>>,
) {
    while streams.recv().await.is_some() {}
}
