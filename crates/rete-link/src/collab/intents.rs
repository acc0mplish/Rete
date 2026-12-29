use super::*;

const PRESENCE: &str = "presence";
const PROPOSALS: &str = "proposals";
const ANNOTATIONS: &str = "annotations";
const CHAT: &str = "chat";
const MAX_TEXT_BYTES: usize = 256;
const MAX_COORDINATE: u16 = 10_000;

/// Granted only by trusted room policy, independently of viewing permission.
#[derive(Clone, Copy, Default)]
pub struct MemberPermissions {
    pub presence: bool,
    pub request_control: bool,
    pub proposal: bool,
    pub annotation: bool,
    pub chat: bool,
}

/// Local typed ingress. Actor identity and membership generation are bound
/// out of band. Coordinates are normalized to 0..=10000.
pub enum Intent {
    SetReady(bool),
    RequestControl,
    CancelOwnRequest,
    Propose(String),
    Annotate { x: u16, y: u16, text: String },
    Chat(String),
}

impl MemberPermissions {
    fn allows(self, intent: &Intent) -> bool {
        match intent {
            Intent::SetReady(_) => self.presence,
            Intent::RequestControl | Intent::CancelOwnRequest => self.request_control,
            Intent::Propose(_) => self.proposal,
            Intent::Annotate { .. } => self.annotation,
            Intent::Chat(_) => self.chat,
        }
    }
}

impl Member {
    fn charge(&mut self, now: Instant) -> Result<(), RoomError> {
        if now.saturating_duration_since(self.window) >= WINDOW {
            self.window = now;
            self.attempts = 0;
        }
        if self.attempts >= BURST {
            return Err(RoomError::RateLimited);
        }
        self.attempts += 1;
        Ok(())
    }
}

impl Room {
    pub(super) fn delete_request(&self, at: usize) -> Result<(), RoomError> {
        self.doc
            .get_movable_list(QUEUE)
            .delete(at, 1)
            .map_err(|_| RoomError::Document)
    }

    // Only delete existing entries: each cleanup operation is backed by a
    // capped write. Retire ingress first so a document error fails closed.
    pub(super) fn retire(&mut self, member: MemberId) -> Result<(), RoomError> {
        let state = self.members.get_mut(&member).ok_or(RoomError::Membership)?;
        state.active = false;
        let prefix = format!("{member}:{}:", state.generation);
        if let Some(at) = self.request_index(member) {
            self.delete_request(at)?;
        }
        let key = member.to_string();
        if let Some(presence) = self.doc.try_get_map(PRESENCE) {
            if presence.get(&key).is_some() {
                presence.delete(&key).map_err(|_| RoomError::Document)?;
            }
        }
        if let Some(proposals) = self.doc.try_get_map(PROPOSALS) {
            let keys: Vec<_> = proposals
                .keys()
                .map(|key| key.to_string())
                .filter(|key| key.starts_with(&prefix))
                .collect();
            for key in keys {
                proposals.delete(&key).map_err(|_| RoomError::Document)?;
            }
        }
        self.doc.commit();
        Ok(())
    }

    /// Submit from trusted ingress using its monotonic clock and current gates.
    /// Sequences start at one and increase within a membership generation.
    pub fn submit(
        &mut self,
        gates: RoomGates,
        membership: Membership,
        sequence: u64,
        intent: Intent,
        now: Instant,
    ) -> Result<(), RoomError> {
        self.update_viewer_gates(gates)?;
        let state = self.member_mut(membership)?;
        state.charge(now)?;
        if !state.permissions.allows(&intent) {
            return Err(RoomError::Permission);
        }
        if sequence <= state.last_sequence {
            return Err(RoomError::Replay);
        }
        self.apply_intent(membership, sequence, intent)?;
        self.member_mut(membership)?.last_sequence = sequence;
        Ok(())
    }

    fn apply_intent(
        &mut self,
        membership: Membership,
        sequence: u64,
        intent: Intent,
    ) -> Result<(), RoomError> {
        let member = membership.member;
        let record = format!("{member}:{}:{sequence}", membership.generation);
        match intent {
            Intent::SetReady(ready) => {
                self.write(|doc| doc.get_map(PRESENCE).insert(&member.to_string(), ready))
            }
            Intent::RequestControl => {
                if self.request_index(member).is_some() {
                    return Err(RoomError::Invalid);
                }
                self.write(|doc| {
                    let queue = doc.get_movable_list(QUEUE);
                    queue.insert(queue.len(), i64::from(member))
                })
            }
            Intent::CancelOwnRequest => {
                let at = self.request_index(member).ok_or(RoomError::Invalid)?;
                self.write(|doc| doc.get_movable_list(QUEUE).delete(at, 1))
            }
            Intent::Propose(text) => self.write_text(PROPOSALS, &record, None, text),
            Intent::Annotate { x, y, text } => {
                self.write_text(ANNOTATIONS, &record, Some((x, y)), text)
            }
            Intent::Chat(text) => self.write_text(CHAT, &record, None, text),
        }
    }

    fn write_text(
        &mut self,
        collection: &str,
        key: &str,
        point: Option<(u16, u16)>,
        text: String,
    ) -> Result<(), RoomError> {
        if text.len() > MAX_TEXT_BYTES || text.trim().is_empty() || text.contains(char::is_control)
        {
            return Err(RoomError::Invalid);
        }
        let value = match point {
            Some((x, y)) if x <= MAX_COORDINATE && y <= MAX_COORDINATE => {
                LoroValue::List(vec![i64::from(x).into(), i64::from(y).into(), text.into()].into())
            }
            Some(_) => return Err(RoomError::Invalid),
            None => text.into(),
        };
        self.write(|doc| doc.get_map(collection).insert(key, value))
    }
}
