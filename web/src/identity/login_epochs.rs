use std::{collections::HashMap, sync::Arc};

use super::organization::{Actor, Controller};

// Outstanding epochs keep their issuer allocation alive across authority recreation.
#[derive(Clone, Default)]
struct Issuer(Arc<()>);

impl PartialEq for Issuer {
    fn eq(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.0, &other.0)
    }
}

impl Eq for Issuer {}

/// A single successful login of one registered controller for one actor.
#[derive(Clone, Eq, PartialEq)]
pub(super) struct LoginEpoch {
    issuer: Issuer,
    controller: Controller,
    generation: u64,
}

impl LoginEpoch {
    pub(super) fn controller(&self) -> &Controller {
        &self.controller
    }

    pub(super) fn actor(&self) -> &Actor {
        &self.controller.actor
    }

    #[cfg(test)]
    pub(super) fn generation(&self) -> u64 {
        self.generation
    }
}

/// Tracks the latest login generation for each registered controller.
#[derive(Default)]
pub(super) struct LoginEpochs {
    issuer: Issuer,
    next: u64,
    current: HashMap<Controller, u64>,
}

impl LoginEpochs {
    fn epoch(&self, controller: &Controller, generation: u64) -> LoginEpoch {
        LoginEpoch {
            issuer: self.issuer.clone(),
            controller: controller.clone(),
            generation,
        }
    }

    pub(super) fn begin(&mut self, controller: &Controller) -> Option<LoginEpoch> {
        let generation = self.next.checked_add(1)?;
        self.next = generation;
        self.current.insert(controller.clone(), generation);
        Some(self.epoch(controller, generation))
    }

    #[cfg(test)]
    pub(super) fn current_for(&mut self, controller: &Controller) -> Option<LoginEpoch> {
        match self.current.get(controller).copied() {
            Some(generation) => Some(self.epoch(controller, generation)),
            None => self.begin(controller),
        }
    }

    pub(super) fn is_current(&self, epoch: &LoginEpoch) -> bool {
        self.issuer == epoch.issuer
            && self.current.get(&epoch.controller) == Some(&epoch.generation)
    }

    pub(super) fn end(&mut self, epoch: &LoginEpoch) {
        if self.is_current(epoch) {
            self.current.remove(&epoch.controller);
        }
    }

    pub(super) fn retain_controllers(&mut self, keep: impl Fn(&Controller) -> bool) {
        self.current.retain(|controller, _| keep(controller));
    }
}
