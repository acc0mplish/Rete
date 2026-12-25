//! Minimal audio datagram bundler/unbundler for the `profile-agent` build.
//!
//! Agent builds exclude `crates/airhand-link/src/audio.rs` (`media.audio` is
//! outside the agent seed). Host session/streams still call the bundler API;
//! this stand-in forwards each packet without redundancy so the protocol path
//! stays compilable and safe without compiling the excluded module.

#![allow(dead_code)]

use std::collections::VecDeque;

use bytes::Bytes;

/// Unused redundancy constant kept for API parity.
pub(crate) const REDUNDANCY: usize = 0;

/// Outgoing audio datagram bundler stand-in.
#[derive(Default)]
pub(crate) struct Bundler;

impl Bundler {
    /// Wrap one framed audio packet for sending.
    pub fn bundle(&mut self, framed: Bytes) -> Option<Vec<u8>> {
        Some(framed.to_vec())
    }

    /// Wrap one raw Opus packet for sending.
    pub fn bundle_packet(&mut self, packet: Bytes) -> Option<Vec<u8>> {
        Some(packet.to_vec())
    }
}

/// Incoming audio datagram unbundler stand-in.
#[derive(Default)]
pub(crate) struct Unbundler;

impl Unbundler {
    /// Pass through the single packet contained in the datagram payload.
    pub fn unbundle(&mut self, plain: &[u8], out: &mut VecDeque<Vec<u8>>) -> usize {
        out.push_back(plain.to_vec());
        1
    }
}
