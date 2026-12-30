use std::sync::{Arc, Mutex, MutexGuard, Weak};

use super::m1::HostM1;
use crate::status::{LockOnEndRule, StatusHub};

mod owners;
mod publish;
use owners::Owners;

pub(super) static LOCK_ON_END_POLICY: LockOnEndPolicy = LockOnEndPolicy::new();

/// Serialize persistence and intake. The inner lock never spans a callback,
/// so dropping a gate inside either operation can retire it immediately.
pub(super) struct LockOnEndPolicy(Mutex<()>, Mutex<Owners>);

impl LockOnEndPolicy {
    const fn new() -> Self {
        Self(Mutex::new(()), Mutex::new(Owners::new()))
    }

    fn guard(&self) -> MutexGuard<'_, ()> {
        self.0.lock().unwrap_or_else(|error| error.into_inner())
    }

    fn owners(&self) -> MutexGuard<'_, Owners> {
        let mut owners = self.1.lock().unwrap_or_else(|error| error.into_inner());
        owners.poisoned |= self.0.is_poisoned() || self.1.is_poisoned();
        owners
    }

    pub(super) fn register(&self, hub: &StatusHub) {
        self.register_with(hub, super::ending::lock_on_end);
    }

    fn register_with(&self, hub: &StatusHub, actual: impl FnOnce() -> bool) {
        let _guard = self.guard();
        let on = actual();
        self.owners().refresh(hub, Some(on));
    }

    pub(super) fn receive<T>(
        &self,
        source: &Arc<HostM1>,
        hub: &StatusHub,
        receive: impl FnOnce() -> T,
        effective_rule: impl FnOnce() -> Option<LockOnEndRule>,
    ) -> T {
        let _guard = self.guard();
        self.owners().receiving = Some(Arc::downgrade(source));
        let receipt = receive();
        // Rejection can invalidate a previously verified reason.
        let rule = effective_rule();
        let mut owners = self.owners();
        owners.finish(rule);
        owners.refresh(hub, None);
        receipt
    }

    pub(super) fn set(&self, hub: &StatusHub, actual: impl FnOnce() -> bool, save: impl FnOnce()) {
        let _guard = self.guard();
        let editable = self.owners().rule().is_none();
        if editable {
            save();
        }
        let on = actual();
        self.owners().refresh(hub, Some(on));
    }
}

#[cfg(test)]
#[path = "lock_on_end_policy_tests.rs"]
mod tests;
