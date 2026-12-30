use std::{collections::HashMap, sync::Arc, time::Instant};

use rete_link::secure::Identity;
use tokio::sync::mpsc;

use super::{
    login_epochs::{LoginEpoch, LoginEpochs},
    session_grants::{Grant, PendingGrants},
    session_registry::SessionRegistry,
};

#[derive(Clone, Eq, Hash, PartialEq)]
pub(crate) struct Actor {
    pub(crate) organization: String,
    pub(crate) issuer: String,
    pub(crate) subject: String,
}

#[derive(Clone, Eq, Hash, PartialEq)]
pub(crate) struct Controller {
    pub(crate) actor: Actor,
    pub(crate) name: String,
}

struct Binding {
    tab: String,
    controller: Controller,
    epoch: LoginEpoch,
}

#[derive(Clone)]
pub(crate) struct Tab(Arc<Binding>);

impl Tab {
    pub(super) fn same_revision(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.0, &other.0)
    }
}

pub(super) struct OrganizationAuthority {
    controllers: HashMap<Controller, Identity>,
    epochs: LoginEpochs,
    tabs: HashMap<String, Tab>,
    pending: PendingGrants,
    sessions: SessionRegistry,
}

impl OrganizationAuthority {
    fn new(controllers: HashMap<Controller, Identity>) -> Self {
        Self {
            controllers,
            epochs: LoginEpochs::default(),
            tabs: HashMap::new(),
            pending: PendingGrants::default(),
            sessions: SessionRegistry::default(),
        }
    }

    #[cfg(test)]
    pub(super) fn activate_synthetic() -> Self {
        Self::new(HashMap::new())
    }
    #[cfg(feature = "organization-session-preview")]
    pub(super) fn with_registered(controller: Controller, identity: Identity) -> Self {
        Self::new(HashMap::from([(controller, identity)]))
    }
    #[cfg(test)]
    pub(super) fn register_controller(&mut self, controller: Controller) {
        self.controllers
            .entry(controller)
            .or_insert_with(Identity::generate);
    }

    pub(super) fn begin_login(&mut self, controller: &Controller) -> Option<LoginEpoch> {
        if !self.controllers.contains_key(controller) {
            return None;
        }
        let epoch = self.epochs.begin(controller)?;
        self.invalidate_controller(controller);
        Some(epoch)
    }

    #[cfg(test)]
    pub(super) fn start_login(&mut self, controller: &Controller) -> Option<LoginEpoch> {
        self.begin_login(controller)
    }

    #[cfg(test)]
    pub(super) fn open_tab(&mut self, tab: &str, controller: &Controller) -> Option<Tab> {
        if !self.controllers.contains_key(controller) {
            return None;
        }
        let epoch = self.epochs.current_for(controller)?;
        self.open_tab_in_epoch(tab, &epoch)
    }

    pub(super) fn open_tab_in_epoch(&mut self, tab: &str, epoch: &LoginEpoch) -> Option<Tab> {
        if !self.controllers.contains_key(epoch.controller()) || !self.epochs.is_current(epoch) {
            return None;
        }

        let binding = Tab(Arc::new(Binding {
            tab: tab.to_owned(),
            controller: epoch.controller().clone(),
            epoch: epoch.clone(),
        }));
        if let Some(previous) = self.tabs.insert(tab.to_owned(), binding.clone()) {
            self.invalidate(&previous);
        }
        Some(binding)
    }

    #[cfg(test)]
    pub(super) fn open_epoch_tab(&mut self, tab: &str, epoch: &LoginEpoch) -> Option<Tab> {
        self.open_tab_in_epoch(tab, epoch)
    }

    pub(super) fn identity(&self, tab: &Tab) -> Option<&Identity> {
        if !self.is_current(tab) || !self.epochs.is_current(&tab.0.epoch) {
            return None;
        }
        self.controllers.get(&tab.0.controller)
    }

    pub(super) fn issue(&mut self, tab: &Tab, target: &str, now: Instant) -> Option<Grant> {
        self.cleanup(now);
        self.identity(tab)?;
        if target.is_empty() {
            return None;
        }
        self.pending.issue(tab, target, now)
    }

    pub(super) fn redeem(
        &mut self,
        grant: &Grant,
        tab: &Tab,
        target: &str,
        now: Instant,
    ) -> Option<mpsc::Sender<()>> {
        self.consume_handoff(grant, tab, target, now)?;
        Some(self.sessions.open(grant, tab))
    }

    #[cfg(all(test, unix))]
    pub(super) fn redeem_socket(
        &mut self,
        grant: &Grant,
        tab: &Tab,
        target: &str,
        now: Instant,
        stream: tokio::net::UnixStream,
    ) -> Option<()> {
        self.consume_handoff(grant, tab, target, now)?;
        self.sessions.open_socket(grant, tab, stream);
        Some(())
    }

    #[cfg(all(test, unix))]
    pub(super) fn queue_socket_data(&self, grant: &Grant, data: &'static [u8]) -> Option<()> {
        self.sessions.queue_socket_data(grant, data)
    }

    fn consume_handoff(&mut self, grant: &Grant, tab: &Tab, target: &str, now: Instant) -> Option<()> {
        self.cleanup(now);
        self.identity(tab)?;
        self.pending.consume(grant, tab, target)
    }

    pub(super) fn receive(&mut self, grant: &Grant) -> Option<()> {
        self.sessions.receive(grant)
    }

    #[cfg(test)]
    pub(super) fn logout(&mut self, tab: &Tab) {
        if self.is_current(tab) {
            self.logout_epoch(&tab.0.epoch);
        }
    }

    pub(super) fn logout_epoch(&mut self, epoch: &LoginEpoch) {
        if !self.epochs.is_current(epoch) {
            return;
        }
        self.epochs.end(epoch);
        self.tabs.retain(|_, tab| &tab.0.epoch != epoch);
        self.pending.retain_tabs(|tab| &tab.0.epoch != epoch);
        self.sessions.retain_tabs(|tab| &tab.0.epoch != epoch);
    }

    #[cfg(test)]
    pub(super) fn end_login(&mut self, epoch: &LoginEpoch) {
        self.logout_epoch(epoch);
    }

    pub(super) fn revoke_role(&mut self, actor: &Actor) {
        self.epochs.retain_controllers(|controller| &controller.actor != actor);
        self.controllers.retain(|controller, _| &controller.actor != actor);
        self.tabs.retain(|_, tab| &tab.0.controller.actor != actor);
        self.pending.retain_tabs(|tab| &tab.0.controller.actor != actor);
        self.sessions.retain_tabs(|tab| &tab.0.controller.actor != actor);
    }

    pub(super) fn cleanup(&mut self, now: Instant) {
        self.pending.expire(now);
        self.sessions.remove_disconnected();
    }

    #[cfg(test)]
    pub(super) fn counts(&self) -> (usize, usize) {
        (self.pending.len(), self.sessions.len())
    }

    fn is_current(&self, tab: &Tab) -> bool {
        self.tabs.get(&tab.0.tab).is_some_and(|current| current.same_revision(tab))
    }

    fn invalidate(&mut self, previous: &Tab) {
        self.pending.retain_tabs(|tab| !tab.same_revision(previous));
        self.sessions.retain_tabs(|tab| !tab.same_revision(previous));
    }

    fn invalidate_controller(&mut self, controller: &Controller) {
        self.tabs.retain(|_, tab| &tab.0.controller != controller);
        self.pending.retain_tabs(|tab| &tab.0.controller != controller);
        self.sessions.retain_tabs(|tab| &tab.0.controller != controller);
    }
}
