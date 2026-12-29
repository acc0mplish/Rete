//! Trusted room coordination. Keep these APIs in the host and web backend.
//! A participant ingress binds authenticated membership and sends typed intents.

mod intents;
mod sync;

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
}

impl Room {
    pub fn new(id: RoomId, gates: RoomGates) -> Result<Self, RoomError> {
        gates.check()?;
        Ok(Self {
            id,
            doc: LoroDoc::new(),
            members: BTreeMap::new(),
            writes: 0,
        })
    }

    /// Admit or replace a connection. Replacement rotates the generation and
    /// preserves the rate window, but retires all pending coordination.
    pub fn admit(
        &mut self,
        member: MemberId,
        permissions: MemberPermissions,
        gates: RoomGates,
        now: Instant,
    ) -> Result<Membership, RoomError> {
        gates.check()?;
        if self.members.contains_key(&member) {
            self.retire(member)?;
        } else if self.members.len() >= MAX_MEMBERS {
            return Err(RoomError::Capacity);
        }
        let state = self.members.entry(member).or_insert(Member {
            generation: 0,
            permissions,
            active: false,
            last_sequence: 0,
            window: now,
            attempts: 0,
        });
        state.generation = state.generation.checked_add(1).ok_or(RoomError::Capacity)?;
        state.active = true;
        state.permissions = permissions;
        state.last_sequence = 0;
        Ok(Membership {
            room: self.id,
            member,
            generation: state.generation,
        })
    }

    /// Retire only the authenticated generation, even if room gates closed.
    pub fn disconnect(&mut self, membership: Membership) -> Result<(), RoomError> {
        self.member_mut(membership)?;
        self.retire(membership.member)
    }

    fn member_mut(&mut self, membership: Membership) -> Result<&mut Member, RoomError> {
        if membership.room != self.id {
            return Err(RoomError::WrongRoom);
        }
        self.members
            .get_mut(&membership.member)
            .filter(|state| state.active && state.generation == membership.generation)
            .ok_or(RoomError::Membership)
    }

    /// Trusted host ordering. Moving a request grants no input authority.
    pub fn move_request(
        &mut self,
        gates: RoomGates,
        from: usize,
        to: usize,
    ) -> Result<(), RoomError> {
        gates.check()?;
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
        gates.check()?;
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
