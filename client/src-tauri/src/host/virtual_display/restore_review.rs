use super::{Extension, ExtensionLayout, Instant, Wanted};
use rete_proto::session::DisplayInfo;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Departure {
    NormalExit,
    LostConnection,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum RestoreReason {
    ActiveSession,
    StaleOwnership,
    LayoutChanged,
    DriverMissing,
}

#[derive(Debug, PartialEq)]
pub(super) struct LayoutProof {
    pub generation: u64,
    pub extension: ExtensionLayout,
    pub physical: Vec<DisplayInfo>,
}

pub(super) struct RestoreBaseline {
    layout_generation: u64,
    expected: LayoutProof,
    previous: Vec<DisplayInfo>,
}

pub(super) struct RestoreTicket {
    owner: u64,
    ownership_generation: u64,
    session_generation: u64,
}

#[derive(Debug, PartialEq)]
pub(super) struct SyntheticRestore {
    pub departure: Departure,
    pub remove_extension: ExtensionLayout,
    pub restore_physical: Vec<DisplayInfo>,
}

impl Wanted {
    pub(super) fn advance_restore_generation(&mut self) {
        self.restore_generation = self
            .restore_generation
            .checked_add(1)
            .expect("restore generation");
    }

    pub(super) fn advance_restore_layout_generation(&mut self) {
        self.restore_layout_generation = self
            .restore_layout_generation
            .checked_add(1)
            .expect("layout generation");
        self.advance_restore_generation();
    }

    pub(super) fn restore_baseline(
        &self,
        expected: LayoutProof,
        previous: Vec<DisplayInfo>,
    ) -> Option<RestoreBaseline> {
        (self.usable
            && self.extending()
            && !self.placement_pending
            && self.extension_layout == Some(expected.extension)
            && !expected.physical.is_empty()
            && !previous.is_empty())
        .then_some(RestoreBaseline {
            layout_generation: self.restore_layout_generation,
            expected,
            previous,
        })
    }

    pub(super) fn restore_ticket(&self, owner: u64) -> Option<RestoreTicket> {
        (self.sessions.contains(&owner)
            && matches!(self.extensions.get(&owner), Some(Extension::On)))
        .then_some(RestoreTicket {
            session_generation: *self.session_generations.get(&owner)?,
            owner,
            ownership_generation: self.restore_generation,
        })
    }

    pub(super) fn review_departure(
        &mut self,
        owner: u64,
        departure: Departure,
        now: Instant,
        ticket: &RestoreTicket,
        baseline: &RestoreBaseline,
        observed: Option<&LayoutProof>,
    ) -> Result<SyntheticRestore, RestoreReason> {
        if ticket.owner != owner
            || self.session_generations.get(&owner) != Some(&ticket.session_generation)
        {
            return Err(RestoreReason::StaleOwnership);
        }
        // Other sessions may invalidate restoration without cancelling this departure.
        let fresh = ticket.ownership_generation == self.restore_generation
            && self.restore_ticket(owner).is_some();
        let expected = &baseline.expected;
        let current = self.restore_layout_generation == baseline.layout_generation
            && self.extension_layout == Some(expected.extension)
            && !self.placement_pending;
        self.leave(owner, now);

        if !self.sessions.is_empty() {
            return Err(RestoreReason::ActiveSession);
        }
        if !self.usable {
            return Err(RestoreReason::DriverMissing);
        }
        if !fresh || self.extending() {
            return Err(RestoreReason::StaleOwnership);
        }
        if !current || observed != Some(expected) {
            return Err(RestoreReason::LayoutChanged);
        }
        Ok(SyntheticRestore {
            departure,
            remove_extension: expected.extension,
            restore_physical: baseline.previous.clone(),
        })
    }
}

#[path = "restore_review_tests.rs"]
mod tests;
