use super::*;

impl Room {
    pub fn new(id: RoomId, gates: RoomGates) -> Result<Self, RoomError> {
        gates.check()?;
        Ok(Self {
            id,
            doc: LoroDoc::new(),
            members: BTreeMap::new(),
            writes: 0,
            fanout: fanout::Fanout::default(),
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
        self.update_viewer_gates(gates)?;
        if self.members.contains_key(&member) {
            self.fanout.retire(member, ViewerClosed::Replaced);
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
        self.fanout.retire(membership.member, ViewerClosed::Revoked);
        self.retire(membership.member)
    }

    pub(super) fn member_mut(&mut self, membership: Membership) -> Result<&mut Member, RoomError> {
        if membership.room != self.id {
            return Err(RoomError::WrongRoom);
        }
        self.members
            .get_mut(&membership.member)
            .filter(|state| state.active && state.generation == membership.generation)
            .ok_or(RoomError::Membership)
    }
}
