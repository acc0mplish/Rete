/// None means access was denied. Only an enumerated catalog can pass the second check.
pub(super) fn checked_catalog<T>(listed: Option<T>, unlocked: impl FnOnce() -> bool) -> Option<T> {
    listed.filter(|_| unlocked())
}

pub(super) enum Lookup<'a, C, S> {
    Locked,
    Missing,
    Offered(&'a C),
    Current(&'a S),
}

/// Session-local IDs are issued once. The catalog and active target are mutually exclusive.
pub(super) struct Selection<C, S> {
    next_id: u32,
    choices: Vec<(u32, C)>,
    active: Option<(u32, S)>,
}

impl<C, S> Selection<C, S> {
    pub(super) fn new() -> Self {
        Self { next_id: 0, choices: Vec::new(), active: None }
    }

    pub(super) fn offer(&mut self, make: impl FnOnce(u32) -> C) -> Option<&C> {
        let id = self.next_id.checked_add(1)?;
        self.next_id = id;
        self.choices.push((id, make(id)));
        self.choices.last().map(|(_, choice)| choice)
    }

    pub(super) fn lookup(&self, id: u32, unlocked: bool) -> Lookup<'_, C, S> {
        if !unlocked {
            return Lookup::Locked;
        }
        if let Some((current, target)) = &self.active {
            return if *current == id { Lookup::Current(target) } else { Lookup::Missing };
        }
        self.choices.iter().find(|(issued, _)| *issued == id)
            .map_or(Lookup::Missing, |(_, choice)| Lookup::Offered(choice))
    }

    pub(super) fn select(&mut self, id: u32, target: S) {
        self.choices.clear();
        self.active = Some((id, target));
    }

    pub(super) fn active(&self) -> Option<&S> {
        self.active.as_ref().map(|(_, target)| target)
    }

    pub(super) fn owner(&self) -> Option<u32> {
        self.active.as_ref().map(|(id, _)| *id)
    }

    pub(super) fn active_mut(&mut self) -> Option<&mut S> {
        self.active.as_mut().map(|(_, target)| target)
    }

    pub(super) fn invalidate(&mut self) -> Option<S> {
        self.choices.clear();
        self.active.take().map(|(_, target)| target)
    }
}

#[cfg(test)]
#[path = "selection_tests.rs"]
mod selection_tests;
