//! Trusted room coordination. Keep these APIs in the host and web backend.
//! A participant ingress binds authenticated membership and sends typed intents.

mod fanout;
mod intents;
mod presence;
mod sync;

pub use fanout::{ViewerClosed, ViewerFrames};
pub use intents::{Intent, MemberPermissions};
pub use sync::{Replica, ReplicaCursor, SyncError};

use loro::{LoroDoc, LoroValue, ValueOrContainer};
use std::collections::BTreeMap;
use std::time::{Duration, Instant};

pub type RoomId = [u8; 16];
pub type MemberId = u32;

const QUEUE: &str = "control_requests";
const MAX_MEMBERS: usize = 64;
const MAX_WRITES: u32 = 512;
const BURST: u8 = 8;
const WINDOW: Duration = Duration::from_secs(1);

/// Current trusted room verdicts, following the view-only room gate contract.
/// Build inclusion is enforced by the module's Cargo feature.
#[derive(Clone, Copy)]
pub struct RoomGates {
    pub enabled: bool,
    pub organization_allows: bool,
    pub entitled: bool,
    pub peer_supported: bool,
}

impl RoomGates {
    fn check(self) -> Result<(), RoomError> {
        if self.enabled && self.organization_allows && self.entitled && self.peer_supported {
            Ok(())
        } else {
            Err(RoomError::GateDenied)
        }
    }
}

#[derive(Debug, PartialEq, Eq, thiserror::Error)]
pub enum RoomError {
    #[error("room gate denied")]
    GateDenied,
    #[error("wrong room")]
    WrongRoom,
    #[error("inactive or replaced membership")]
    Membership,
    #[error("intent is outside the membership scope")]
    Permission,
    #[error("invalid intent or queue position")]
    Invalid,
    #[error("intent sequence already accepted")]
    Replay,
    #[error("member rate limit reached")]
    RateLimited,
    #[error("room capacity reached")]
    Capacity,
    #[error("room document operation failed")]
    Document,
}

/// Issued and held by trusted ingress, which binds it to the authenticated
/// connection. Never construct membership from participant request fields.
#[derive(Clone, Copy)]
pub struct Membership {
    room: RoomId,
    member: MemberId,
    generation: u32,
}

struct Member {
    generation: u32,
    permissions: MemberPermissions,
    active: bool,
    last_sequence: u64,
    window: Instant,
    attempts: u8,
}

/// Authoritative writer. Assign a new unique room ID for each room lifetime.
pub struct Room {
    id: RoomId,
    doc: LoroDoc,
    members: BTreeMap<MemberId, Member>,
    writes: u32,
    fanout: fanout::Fanout,
}

impl Room {
    /// Trusted host ordering. Moving a request grants no input authority.
    pub fn move_request(
        &mut self,
        gates: RoomGates,
        from: usize,
        to: usize,
    ) -> Result<(), RoomError> {
        self.update_viewer_gates(gates)?;
        let queue = self.doc.get_movable_list(QUEUE);
        if from >= queue.len() || to >= queue.len() {
            return Err(RoomError::Invalid);
        }
        if from != to {
            self.write(|doc| doc.get_movable_list(QUEUE).mov(from, to))?;
        }
        Ok(())
    }

    /// Trusted host removal, including cleanup when membership is revoked.
    pub fn remove_request(&mut self, gates: RoomGates, member: MemberId) -> Result<(), RoomError> {
        self.update_viewer_gates(gates)?;
        let at = self.request_index(member).ok_or(RoomError::Invalid)?;
        self.delete_request(at)?;
        self.doc.commit();
        Ok(())
    }

    fn request_index(&self, member: MemberId) -> Option<usize> {
        let queue = self.doc.try_get_movable_list(QUEUE)?;
        (0..queue.len()).find(|&at| {
            matches!(queue.get(at), Some(ValueOrContainer::Value(LoroValue::I64(id))) if id == i64::from(member))
        })
    }

    fn write<E>(&mut self, apply: impl FnOnce(&LoroDoc) -> Result<(), E>) -> Result<(), RoomError> {
        if self.writes >= MAX_WRITES {
            return Err(RoomError::Capacity);
        }
        apply(&self.doc).map_err(|_| RoomError::Document)?;
        self.doc.commit();
        self.writes += 1;
        Ok(())
    }
}

#[cfg(test)]
mod room_tests;
#[cfg(test)]
mod sync_tests;

#[cfg(test)]
mod fanout_tests;
#[cfg(test)]
mod relay_tests;

#[cfg(test)]
mod gate_tests;

#[cfg(test)]
mod stream_resume_tests;
#[cfg(test)]
mod stream_tests;
