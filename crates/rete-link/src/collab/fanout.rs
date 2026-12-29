use super::*;
use std::collections::VecDeque;
use std::sync::{Arc, Mutex, OnceLock};

const MAX_PENDING: usize = 2;
const MAX_SAMPLE_BYTES: usize = 64 * 1024;

/// Terminal reason for this registration's frame stream.
#[derive(Clone, Copy, Debug, PartialEq, Eq, thiserror::Error)]
pub enum ViewerClosed {
    #[error("viewer registration replaced")]
    Replaced,
    #[error("viewer registration revoked")]
    Revoked,
    #[error("host room ended")]
    HostEnded,
    #[error("room gate denied")]
    GateDenied,
}

/// In-process view-only receiver bound to an admitted room generation.
pub struct ViewerFrames {
    pub(super) membership: Membership,
    closed: Arc<OnceLock<ViewerClosed>>,
}

impl ViewerFrames {
    /// Report termination even if the room has already been dropped.
    pub fn closed(&self) -> Option<ViewerClosed> {
        self.closed.get().copied()
    }
}

struct Mailbox {
    closed: Arc<OnceLock<ViewerClosed>>,
    pending: VecDeque<Arc<[u8]>>,
}

#[derive(Default)]
pub(super) struct Fanout {
    viewers: Mutex<BTreeMap<MemberId, Mailbox>>,
}

impl Fanout {
    fn mailboxes(&mut self) -> &mut BTreeMap<MemberId, Mailbox> {
        self.viewers
            .get_mut()
            .unwrap_or_else(|err| err.into_inner())
    }

    pub(super) fn retire(&mut self, member: MemberId, reason: ViewerClosed) {
        if let Some(mailbox) = self.mailboxes().remove(&member) {
            drop(mailbox.pending);
            let _ = mailbox.closed.set(reason);
        }
    }

    fn close(&self, reason: ViewerClosed) {
        let mut viewers = self.viewers.lock().unwrap_or_else(|err| err.into_inner());
        for mailbox in std::mem::take(&mut *viewers).into_values() {
            drop(mailbox.pending);
            let _ = mailbox.closed.set(reason);
        }
    }
}

impl Drop for Fanout {
    fn drop(&mut self) {
        self.close(ViewerClosed::HostEnded);
    }
}

impl Room {
    /// Admit a trusted viewer through the normal room registration path.
    pub fn admit_viewer(
        &mut self,
        member: MemberId,
        gates: RoomGates,
        now: Instant,
    ) -> Result<ViewerFrames, RoomError> {
        let membership = self.admit(member, MemberPermissions::default(), gates, now)?;
        let closed = Arc::new(OnceLock::new());
        self.fanout.mailboxes().insert(
            member,
            Mailbox {
                closed: Arc::clone(&closed),
                pending: VecDeque::with_capacity(MAX_PENDING),
            },
        );
        Ok(ViewerFrames { membership, closed })
    }

    /// Apply trusted gate changes as soon as they occur, even without frames
    /// or polling. Restored gates require fresh viewer registration.
    pub fn update_viewer_gates(&self, gates: RoomGates) -> Result<(), RoomError> {
        let verdict = gates.check();
        if verdict.is_err() {
            self.fanout.close(ViewerClosed::GateDenied);
        }
        verdict
    }

    /// Trusted in-process producer. Copy the synthetic sample once and bound
    /// each viewer's backlog independently by dropping its oldest frame.
    pub fn publish_synthetic_frame(
        &mut self,
        gates: RoomGates,
        sample: &[u8],
    ) -> Result<(), RoomError> {
        self.update_viewer_gates(gates)?;
        if sample.is_empty() || sample.len() > MAX_SAMPLE_BYTES {
            return Err(RoomError::Invalid);
        }
        let frame: Arc<[u8]> = Arc::from(sample);
        for mailbox in self.fanout.mailboxes().values_mut() {
            if mailbox.pending.len() == MAX_PENDING {
                mailbox.pending.pop_front();
            }
            mailbox.pending.push_back(Arc::clone(&frame));
        }
        Ok(())
    }

    /// Take one pending frame without waiting on producer or other viewers.
    pub fn poll_viewer_frame(
        &mut self,
        gates: RoomGates,
        viewer: &ViewerFrames,
    ) -> Result<Option<Arc<[u8]>>, RoomError> {
        self.update_viewer_gates(gates)?;
        self.member_mut(viewer.membership)?;
        let mailbox = self
            .fanout
            .mailboxes()
            .get_mut(&viewer.membership.member)
            .filter(|mailbox| Arc::ptr_eq(&mailbox.closed, &viewer.closed))
            .ok_or(RoomError::Membership)?;
        Ok(mailbox.pending.pop_front())
    }

    /// Revoke this receiver's room registration.
    pub fn revoke_viewer(&mut self, viewer: &ViewerFrames) -> Result<(), RoomError> {
        self.fanout
            .mailboxes()
            .get(&viewer.membership.member)
            .filter(|mailbox| Arc::ptr_eq(&mailbox.closed, &viewer.closed))
            .ok_or(RoomError::Membership)?;
        self.disconnect(viewer.membership)
    }

    /// End the room and discard all pending frames.
    pub fn end(self) {}
}
