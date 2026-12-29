use rete_approval::Ed25519Crypto;
use rete_link::host::Gate;
use rete_module::{
    constraints::Timestamp,
    decision::Decision,
    identity::{DeviceId, PublicKey, derive_device_id},
};

use super::{DesktopGate, ManagedObserverEvidence, OBSERVER_MODULE, RecheckDenied};

#[cfg(test)]
#[path = "managed_host_evidence_tests.rs"]
mod tests;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct LocalEvidence {
    pub locked: Option<bool>,
    pub screen_allowed: Option<bool>,
}

pub(super) fn local_evidence() -> LocalEvidence {
    #[cfg(all(target_os = "macos", not(feature = "profile-agent")))]
    {
        use super::super::super::macos;
        LocalEvidence {
            screen_allowed: Some(macos::screen_allowed()),
            locked: macos::managed_screen_locked(),
        }
    }
    #[cfg(not(all(target_os = "macos", not(feature = "profile-agent"))))]
    {
        LocalEvidence {
            locked: None,
            screen_allowed: None,
        }
    }
}

pub(super) fn host_device(gate: &DesktopGate) -> DeviceId {
    derive_device_id(
        &Ed25519Crypto,
        &PublicKey::from_bytes(*gate.identity.public()),
    )
}

#[derive(PartialEq, Eq)]
pub(super) struct HostEvidence {
    authority: ManagedObserverEvidence,
    local: LocalEvidence,
    policy: Decision,
}

impl HostEvidence {
    pub(super) fn capture(
        gate: &DesktopGate,
        read_authority: impl FnOnce() -> Option<ManagedObserverEvidence>,
        read_local: impl FnOnce() -> LocalEvidence,
        clock: impl FnOnce() -> Option<Timestamp>,
    ) -> Result<(Self, Timestamp), RecheckDenied> {
        let authority = read_authority().ok_or(RecheckDenied::Unknown)?;
        if authority.device != host_device(gate) {
            return Err(RecheckDenied::Changed);
        }
        let local = read_local();
        let policy = gate.module_decision(authority.session_id, OBSERVER_MODULE);
        let now = clock().ok_or(RecheckDenied::Unknown)?;
        let evidence = Self {
            authority,
            local,
            policy,
        };
        evidence.validate_at(now)?;
        Ok((evidence, now))
    }

    pub(super) fn validate_at(&self, now: Timestamp) -> Result<(), RecheckDenied> {
        if self.authority.approval.module != OBSERVER_MODULE {
            return Err(RecheckDenied::Blocked);
        }
        if now >= self.authority.valid_until || now >= self.authority.approval.expires_at {
            return Err(RecheckDenied::Expired);
        }
        match (self.local.locked, self.local.screen_allowed) {
            (Some(true), _) | (_, Some(false)) => return Err(RecheckDenied::Blocked),
            (Some(false), Some(true)) => {}
            _ => return Err(RecheckDenied::Unknown),
        }
        let constraints = self.policy.constraints().ok_or(RecheckDenied::Blocked)?;
        if !constraints.read_only || constraints.subsession_limit == 0 {
            return Err(RecheckDenied::Blocked);
        }
        if constraints.expires_at.is_some_and(|expires| now >= expires) {
            return Err(RecheckDenied::Expired);
        }
        Ok(())
    }
}
