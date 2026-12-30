use super::publish::View;
use super::*;

pub(super) struct Owners {
    rules: Vec<(Weak<HostM1>, LockOnEndRule)>,
    views: Vec<View>,
    actual: Option<bool>,
    pub(super) receiving: Option<Weak<HostM1>>,
    pub(super) poisoned: bool,
}

impl Drop for crate::host::gate::DesktopGate {
    fn drop(&mut self) {
        LOCK_ON_END_POLICY.release(self.m1());
    }
}

impl LockOnEndPolicy {
    pub(super) fn release(&self, source: &Arc<HostM1>) {
        let mut owners = self.owners();
        let id = Arc::downgrade(source);
        if owners
            .receiving
            .as_ref()
            .is_some_and(|other| other.ptr_eq(&id))
        {
            owners.receiving = None;
        }
        let count = owners.rules.len();
        owners.rules.retain(|(other, _)| !other.ptr_eq(&id));
        // A concurrent receipt publishes the combined result before unlocking.
        // Avoid exposing an interim clear between removing A and installing B.
        if owners.rules.len() != count && (owners.receiving.is_none() || owners.poisoned) {
            owners.publish();
        }
    }
}

impl Owners {
    pub(super) const fn new() -> Self {
        Self {
            rules: Vec::new(),
            views: Vec::new(),
            actual: None,
            receiving: None,
            poisoned: false,
        }
    }

    pub(super) fn finish(&mut self, rule: Option<LockOnEndRule>) {
        // A retirement during intake must not resurrect the source.
        if let Some(id) = self.receiving.take() {
            self.rules.retain(|(other, _)| !other.ptr_eq(&id));
            if let Some(rule) = rule {
                self.rules.push((id, rule));
            }
        }
    }

    pub(super) fn rule(&mut self) -> Option<LockOnEndRule> {
        self.rules.retain(|(source, _)| source.strong_count() != 0);
        if self.poisoned {
            Some(LockOnEndRule::Unavailable)
        } else {
            self.rules
                .iter()
                .map(|(_, rule)| rule.clone())
                .reduce(|a, b| if a == b { a } else { LockOnEndRule::Conflict })
        }
    }

    pub(super) fn refresh(&mut self, hub: &StatusHub, actual: Option<bool>) {
        self.actual = actual.or(self.actual);
        if !self.views.iter().any(|view| view.matches(hub)) {
            self.views.push(View::new(hub));
        }
        self.publish();
    }

    fn publish(&mut self) {
        let rule = self.rule();
        self.views.retain(|view| view.schedule(&rule, self.actual));
    }

    #[cfg(test)]
    pub(super) fn idle(&self) -> bool {
        self.views.iter().all(View::idle)
    }
}

#[cfg(test)]
#[path = "owners_tests.rs"]
pub(super) mod tests;
