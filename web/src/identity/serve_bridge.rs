use std::time::Instant;

use tokio::sync::mpsc::Sender;

use super::{
    login_epochs::LoginEpoch,
    organization::{Actor, Controller, OrganizationAuthority, Tab},
    session_grants::Grant,
};

pub(crate) struct ServeController(Controller);
pub(crate) struct ServeLogin(LoginEpoch);
pub(crate) struct ServeGrant(Grant);

pub(crate) struct ServeTab {
    name: String,
    binding: Tab,
}

impl ServeTab {
    pub(crate) fn name(&self) -> &str {
        &self.name
    }

    pub(crate) fn same_revision(&self, other: &Self) -> bool {
        self.binding.same_revision(&other.binding)
    }
}

pub(crate) struct ServeAuthority(OrganizationAuthority);

impl ServeController {
    pub(crate) fn new(organization: &str, issuer: &str, subject: &str, device: &str) -> Self {
        Self(Controller {
            actor: Actor {
                organization: organization.into(),
                issuer: issuer.into(),
                subject: subject.into(),
            },
            name: device.into(),
        })
    }
}

impl ServeAuthority {
    pub(crate) fn synthetic() -> Self {
        Self(OrganizationAuthority::activate_synthetic())
    }

    pub(crate) fn approve(&mut self, controller: &ServeController) {
        self.0.register_controller(controller.0.clone());
    }

    pub(crate) fn login(&mut self, controller: &ServeController) -> Option<ServeLogin> {
        self.0.begin_login(&controller.0).map(ServeLogin)
    }

    pub(crate) fn open_tab(&mut self, name: &str, login: &ServeLogin) -> Option<ServeTab> {
        let binding = self.0.open_tab_in_epoch(name, &login.0)?;
        Some(ServeTab {
            name: name.into(),
            binding,
        })
    }

    pub(crate) fn issue(
        &mut self,
        tab: &ServeTab,
        target: &str,
        now: Instant,
    ) -> Option<ServeGrant> {
        self.0.issue(&tab.binding, target, now).map(ServeGrant)
    }

    pub(crate) fn redeem(
        &mut self,
        grant: &ServeGrant,
        tab: &ServeTab,
        target: &str,
        now: Instant,
    ) -> Option<Sender<()>> {
        self.0.redeem(&grant.0, &tab.binding, target, now)
    }

    pub(crate) fn receive(&mut self, grant: &ServeGrant) -> Option<()> {
        self.0.receive(&grant.0)
    }

    #[cfg(unix)]
    pub(crate) fn redeem_socket(
        &mut self,
        grant: &ServeGrant,
        tab: &ServeTab,
        target: &str,
        now: Instant,
        stream: tokio::net::UnixStream,
    ) -> Option<()> {
        self.0.redeem_socket(&grant.0, &tab.binding, target, now, stream)
    }

    #[cfg(unix)]
    pub(crate) fn queue_socket_data(&self, grant: &ServeGrant, data: &'static [u8]) -> Option<()> {
        self.0.queue_socket_data(&grant.0, data)
    }

    #[cfg(unix)]
    pub(crate) fn counts(&self) -> (usize, usize) {
        self.0.counts()
    }

    pub(crate) fn revoke_role(&mut self, controller: &ServeController) {
        self.0.revoke_role(&controller.0.actor);
    }
}

#[cfg(unix)]
pub(crate) use super::socket_fixture::{assert_eof, assert_frame};
