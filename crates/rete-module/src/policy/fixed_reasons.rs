use std::collections::{BTreeMap, BTreeSet};
use std::fmt;

use super::super::bundle::{FixedSetting, PolicyBundle, fixed_setting_owners};

#[derive(Clone, Default, PartialEq, Eq)]
pub(super) struct FixedReasons {
    applied: BTreeMap<String, String>,
    conflicts: BTreeSet<String>,
}

impl FixedReasons {
    pub(super) fn reason(&self, key: &str) -> Option<&str> {
        self.applied.get(key).map(String::as_str)
    }

    pub(super) fn conflicted(&self, key: &str) -> bool {
        self.conflicts.contains(key)
    }

    pub(super) fn has_conflicts(&self) -> bool {
        !self.conflicts.is_empty()
    }
}

impl fmt::Debug for FixedReasons {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("FixedReasons")
            .field("conflicts", &self.conflicts)
            .finish_non_exhaustive()
    }
}

#[derive(Default)]
pub(super) struct FixedSettings {
    active: BTreeMap<String, FixedSetting>,
    deferred: BTreeMap<String, FixedSetting>,
    conflicts: BTreeSet<String>,
}

impl FixedSettings {
    /// Deferred settings participate in conflict detection immediately.
    pub(super) fn observe(&mut self, bundle: &PolicyBundle, module: &str, active_now: bool) {
        for (key, setting) in bundle.fixed_settings() {
            if !fixed_setting_owners(key)
                .iter()
                .any(|(owner, _)| *owner == module)
            {
                continue;
            }
            if self.active.get(key).is_some_and(|seen| seen != setting)
                || self.deferred.get(key).is_some_and(|seen| seen != setting)
            {
                self.conflicts.insert(key.clone());
                continue;
            }
            let seen = if active_now {
                &mut self.active
            } else {
                &mut self.deferred
            };
            seen.entry(key.clone()).or_insert_with(|| setting.clone());
        }
    }

    pub(super) fn finish(self) -> (BTreeMap<String, String>, FixedReasons) {
        let mut values = BTreeMap::new();
        let mut reasons = BTreeMap::new();
        for (key, setting) in self.active {
            if !self.conflicts.contains(&key) {
                reasons.insert(key.clone(), setting.lock_reason);
                values.insert(key, setting.value);
            }
        }
        let fixed_reasons = FixedReasons {
            applied: reasons,
            conflicts: self.conflicts,
        };
        (values, fixed_reasons)
    }
}
