//! Final precondition for the in-process managed synthetic observer.
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use rete_approval::ApprovalGrantBinding;
use rete_module::{constraints::Timestamp, identity::DeviceId};

use super::DesktopGate;

#[path = "managed_host_evidence.rs"]
mod managed_host_evidence;
use managed_host_evidence::{HostEvidence, LocalEvidence, local_evidence};

#[path = "managed_observer.rs"]
mod managed_observer;
pub use managed_observer::{
    SyntheticObserverAdmission, SyntheticObserverError, SyntheticObserverRequest,
    SyntheticObserverStarted,
};

#[cfg(test)]
#[path = "managed_dispatch_tests.rs"]
mod dispatch_tests;
#[cfg(test)]
#[path = "managed_recheck_tests.rs"]
mod tests;

const OBSERVER_MODULE: &str = "session.view-only";

/// Trusted synthetic authority snapshot for a live, approved read-only request.
/// Supply this from the current authority, including its device and policy
/// revisions. Return no snapshot for personal, revoked or unknown requests.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ManagedObserverEvidence {
    pub device: DeviceId,
    pub generation: u64,
    pub approval: ApprovalGrantBinding,
    pub session_id: u64,
    pub policy_revision: u64,
    pub valid_until: Timestamp,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RecheckDenied {
    Unknown,
    Blocked,
    Expired,
    Changed,
    AlreadyUsed,
}

/// One selection for one synthetic observer dispatch. Keep it with the pending
/// request and use the same selection for every competing dispatch attempt.
pub struct ManagedObserverSelection<'gate> {
    gate: &'gate DesktopGate,
    selected: HostEvidence,
    selected_at: Timestamp,
    policy_sequence: u64,
    used: AtomicBool,
}

impl DesktopGate {
    /// Capture the initial selection using the host's live preflight checks.
    pub fn select_managed_observer(
        &self,
        read_authority: impl FnOnce() -> Option<ManagedObserverEvidence>,
    ) -> Result<ManagedObserverSelection<'_>, RecheckDenied> {
        self.select_observer_with(read_authority, local_evidence, now)
    }

    fn select_observer_with(
        &self,
        read_authority: impl FnOnce() -> Option<ManagedObserverEvidence>,
        read_local: impl FnOnce() -> LocalEvidence,
        clock: impl FnOnce() -> Option<Timestamp>,
    ) -> Result<ManagedObserverSelection<'_>, RecheckDenied> {
        // Bracket capture so a racing policy update cannot bind stale evidence.
        let policy_sequence = self.m1().policy_sequence();
        let (selected, selected_at) =
            HostEvidence::capture(self, read_authority, read_local, clock)?;
        if policy_sequence == u64::MAX || self.m1().policy_sequence() != policy_sequence {
            return Err(RecheckDenied::Changed);
        }
        Ok(ManagedObserverSelection {
            gate: self,
            selected,
            selected_at,
            policy_sequence,
            used: AtomicBool::new(false),
        })
    }
}

impl ManagedObserverSelection<'_> {
    /// Reread current authority immediately before synthetic dispatch.
    /// Every attempted dispatch consumes the selection, including refusals.
    /// Success describes the final observation and carries no connection grant.
    pub fn check_before_dispatch(
        &self,
        read_authority: impl FnOnce() -> Option<ManagedObserverEvidence>,
    ) -> Result<(), RecheckDenied> {
        self.check_with(read_authority, local_evidence, now)
    }

    fn check_with(
        &self,
        read_authority: impl FnOnce() -> Option<ManagedObserverEvidence>,
        read_local: impl FnOnce() -> LocalEvidence,
        clock: impl FnOnce() -> Option<Timestamp>,
    ) -> Result<(), RecheckDenied> {
        if self.used.swap(true, Ordering::Relaxed) {
            return Err(RecheckDenied::AlreadyUsed);
        }
        let (current, checked_at) =
            HostEvidence::capture(self.gate, read_authority, read_local, clock)?;
        if checked_at < self.selected_at {
            return Err(RecheckDenied::Unknown);
        }
        self.selected.validate_at(checked_at)?;
        if current != self.selected || self.gate.m1().policy_sequence() != self.policy_sequence {
            return Err(RecheckDenied::Changed);
        }
        Ok(())
    }
}

fn now() -> Option<Timestamp> {
    Some(SystemTime::now().duration_since(UNIX_EPOCH).ok()?.as_secs())
}
