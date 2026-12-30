use super::{Extension, Instant, Wanted, restore_guard::Owner};

impl Wanted {
    pub(super) fn advance_restore_generation(&mut self) {
        self.restore_generation = self
            .restore_generation
            .checked_add(1)
            .expect("restore generation");
    }

    pub(super) fn owns(&self, owner: Owner) -> bool {
        self.sessions.contains(&owner.session)
            && owner.matches(self.session_generations.get(&owner.session).copied())
    }

    /// Drop uses the same cleanup for an orderly exit and a lost connection.
    /// Return whether the caller needs to publish a display change.
    pub(super) fn depart(&mut self, owner: Owner, now: Instant) -> Option<bool> {
        if !self.owns(owner) {
            return None;
        }
        let extension = self.extensions.get(&owner.session).copied();
        let desktop_removed = self.leave(owner.session, now);
        let shared = self.extending();
        Some(desktop_removed || (extension.is_some() && shared))
    }

    pub(super) fn remove_extension(&mut self, id: u64) {
        self.reduce_extensions(|extensions| {
            extensions.remove(&id);
        });
    }

    pub(super) fn reject_extension(&mut self, id: u64) {
        self.reduce_extensions(|extensions| {
            extensions.insert(id, Extension::Failed);
        });
    }

    #[cfg(any(windows, target_os = "macos", test))]
    pub(super) fn fail_extensions(&mut self) {
        self.reduce_extensions(|extensions| {
            for state in extensions.values_mut() {
                *state = Extension::Failed;
            }
        });
    }

    pub(super) fn release_requests(&mut self, id: u64) {
        self.holders.remove(&id);
        self.remove_extension(id);
    }

    // Record the edge while the caller still holds the state lock.
    pub(super) fn reduce_extensions(
        &mut self,
        change: impl FnOnce(&mut std::collections::HashMap<u64, Extension>),
    ) {
        let active = self.extending();
        change(&mut self.extensions);
        if active && !self.extending() {
            self.advance_restore_generation();
            #[cfg(any(windows, test))]
            {
                self.extension_departed = true;
            }
        }
    }
}

#[cfg(any(windows, test))]
impl Wanted {
    pub(super) fn desktop_authority(
        &self,
        desktops: &std::collections::HashSet<u64>,
        now: Instant,
    ) -> Option<Owner> {
        if !self.running || !self.usable || self.stopping || self.privacy(now)
            || self.extending() || desktops.len() != 1 || self.sessions.len() != 1
        {
            return None;
        }
        let id = *desktops.iter().next()?;
        let owner = Owner::new(id, *self.session_generations.get(&id)?);
        self.owns(owner).then_some(owner)
    }
}

#[cfg(test)]
#[path = "restore_review_tests.rs"]
mod tests;
