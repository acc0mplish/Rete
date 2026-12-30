use std::{
    collections::HashMap,
    sync::Arc,
    time::{Duration, Instant},
};

use super::organization::Tab;

pub(super) const HANDOFF_TTL: Duration = Duration::from_secs(15);

#[derive(Clone)]
pub(crate) struct Grant {
    pub(super) number: u64,
    marker: Arc<()>,
}

impl Grant {
    pub(super) fn matches(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.marker, &other.marker)
    }
}

struct Pending {
    grant: Grant,
    tab: Tab,
    target: String,
    expires: Instant,
}

#[derive(Default)]
pub(super) struct PendingGrants {
    next: u64,
    entries: HashMap<u64, Pending>,
}

impl PendingGrants {
    pub(super) fn issue(&mut self, tab: &Tab, target: &str, now: Instant) -> Option<Grant> {
        let expires = now.checked_add(HANDOFF_TTL)?;
        self.next = self.next.checked_add(1)?;
        let grant = Grant {
            number: self.next,
            marker: Arc::new(()),
        };
        self.entries.insert(
            grant.number,
            Pending {
                grant: grant.clone(),
                tab: tab.clone(),
                target: target.to_owned(),
                expires,
            },
        );
        Some(grant)
    }

    pub(super) fn consume(&mut self, grant: &Grant, tab: &Tab, target: &str) -> Option<()> {
        let pending = self.entries.get(&grant.number)?;
        if !pending.grant.matches(grant)
            || !pending.tab.same_revision(tab)
            || pending.target != target
        {
            return None;
        }
        self.entries.remove(&grant.number);
        Some(())
    }

    pub(super) fn expire(&mut self, now: Instant) {
        self.entries.retain(|_, pending| now < pending.expires);
    }

    pub(super) fn retain_tabs(&mut self, keep: impl Fn(&Tab) -> bool) {
        self.entries.retain(|_, pending| keep(&pending.tab));
    }

    #[cfg(test)]
    pub(super) fn len(&self) -> usize {
        self.entries.len()
    }
}
