//! Minimal `rete_link::host` surface for the `profile-controller` build.
//!
//! Controller builds do not compile the host engine (`crates/rete-link/src/host/`
//! is the `core.host` host-side code path). The desktop controller still keeps the
//! local UI and the config identity record, which only need the pairing/terminal
//! value types. This stub keeps that API available without pulling the host
//! implementation into the controller binary.

#![allow(dead_code)]

/// Host-side pairing limits used by the controller config reader/writer.
pub mod pairing {
    use serde::{Deserialize, Serialize};

    /// Maximum paired controllers kept in config (matches the real host pairing).
    pub const MAX_PAIRED: usize = 64;
    /// Maximum failed pairing attempts before the pairing code locks.
    pub const MAX_FAILURES: u32 = 5;

    /// One paired controller public key record (`[[paired]]`).
    #[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
    pub struct Paired {
        pub key: String,
        pub name: String,
        pub since: i64,
    }

    /// Pairing state as persisted by the controller config (`[host]`).
    #[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
    pub struct PairingState {
        pub code: String,
        pub locked: bool,
        pub paired: Vec<Paired>,
    }

    /// Host pairing storage hook. Unused by the controller stub build.
    pub trait PairingStore: Send + Sync + 'static {
        fn changed(&self, state: &PairingState);
    }
}

pub use pairing::{Paired, PairingState};
pub use crate::peripheral::PeripheralOccupancy;

/// Video acknowledgement sink used by the direct-path task.
pub trait Acks: Send + Sync + 'static {
    /// Video stream acknowledgements (unused by the controller profile).
    fn ack(&self, _stream: u8, _seq: u32, _arrived: u64) {}
    /// A media path changed (relay <-> direct).
    fn path_changed(&self, _lost: bool) {}
    /// The controller could not receive a frame on a video stream.
    fn lost(&self, _stream: u8, _decoded: u32) -> bool {
        false
    }
    /// Periodic controller video report.
    fn feedback(&self, _stream: u8, _fb: rete_proto::session::VideoReport) {}
}

/// Outbox send failure placeholder.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SendError;

/// Session outbox placeholder used by the direct-path task.
#[derive(Clone, Default)]
pub struct Outbox;

impl Outbox {
    /// Sends a host message to the controller (no-op in the controller stub).
    pub fn send(&self, _msg: &rete_proto::session::HostMsg) -> Result<(), SendError> {
        Ok(())
    }
}

/// Host session request placeholder for the direct task's keyframe signal.
#[derive(Debug)]
pub enum Request {
    /// Request a keyframe for every stream (or a specific stream/frame).
    Keyframe(Option<(u8, u32)>),
}

/// Host-wide rate limits referenced by `secure::Gate` trait signatures.
pub mod limits {
    /// Host-wide pairing key attempt limit (API parity for tests).
    pub const PAIRING_KEY_LIMIT: usize = 64;

    /// Placeholder host rate-limit state for the controller build.
    #[derive(Debug, Clone, Default)]
    pub struct HostLimits;

    impl HostLimits {
        /// Creates an empty limit counter.
        pub fn new() -> Self {
            Self
        }

        /// Admits a handshake; the controller build does not run a host budget.
        pub fn admit_handshake(&self, _peer: &rete_proto::handshake::PublicKey) -> bool {
            true
        }
    }
}

/// Test-build shell stand-in alias (keeps `test-no-terminal` builds linkable
/// when combined with the controller profile).
pub mod shell_off {
    pub use super::terminal::LocalTerm;
}

/// Local terminal summary type shown in the controller status view.
pub mod terminal {
    use serde::{Deserialize, Serialize};

    /// A running local host terminal. Controller builds have no host terminal
    /// engine, so the list stays empty; the type keeps status serialization
    /// consistent with full builds.
    #[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
    pub struct LocalTerm {
        #[serde(default)]
        pub number: u32,
        #[serde(default)]
        pub shell: String,
        #[serde(default)]
        pub attached: bool,
    }
}
