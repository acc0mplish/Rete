//! In-process organization service for a trusted host.
use std::time::Instant;

use axum::{http::HeaderMap, response::Response};
use rete_link::secure::Identity;
use tokio::sync::mpsc;

use super::{browser_session::BrowserSessions, organization::OrganizationAuthority};

pub(crate) use super::{
    organization::{Actor, Controller, Tab},
    session_grants::Grant,
};

/// One authentication result supplied by the host outside the HTTP request.
pub(crate) struct PreverifiedLogin(Controller);

impl PreverifiedLogin {
    /// The host calls this only after authenticating the exact registered controller.
    pub(crate) fn from_authenticated_controller(controller: Controller) -> Self {
        Self(controller)
    }
}

pub(crate) struct OrganizationRuntime {
    controller: Controller,
    browser: BrowserSessions,
}

impl OrganizationRuntime {
    /// The host supplies its fixed registration and the existing controller identity.
    pub(crate) fn new(controller: Controller, identity: Identity) -> Option<Self> {
        let actor = &controller.actor;
        if [&actor.organization, &actor.issuer, &actor.subject, &controller.name]
            .iter()
            .any(|field| field.trim().is_empty())
        {
            return None;
        }
        let authority = OrganizationAuthority::with_registered(controller.clone(), identity);
        Some(Self {
            controller,
            browser: BrowserSessions::new(authority),
        })
    }

    pub(crate) fn login(
        &mut self,
        headers: &HeaderMap,
        evidence: Option<PreverifiedLogin>,
    ) -> Response {
        let verified = evidence.filter(|evidence| evidence.0 == self.controller);
        self.browser.login_verified(headers, verified.as_ref().map(|evidence| &evidence.0))
    }

    pub(crate) fn logout(&mut self, headers: &HeaderMap) -> Response {
        self.browser.logout(headers)
    }

    /// A disabled registration requires fresh provisioning before another login.
    pub(crate) fn disable(&mut self) {
        self.revoke_role();
    }

    pub(crate) fn revoke_role(&mut self) {
        self.browser.revoke(&self.controller.actor);
    }

    pub(crate) fn account(&self, headers: &HeaderMap) -> Option<(&Actor, &[u8; 32], &[String])> {
        self.browser.account(headers)
    }

    pub(crate) fn open_tab(&mut self, headers: &HeaderMap, name: &str) -> Option<Tab> {
        self.browser.open_tab(headers, name)
    }

    pub(crate) fn issue(&mut self, tab: &Tab, target: &str, now: Instant) -> Option<Grant> {
        self.browser.authority.issue(tab, target, now)
    }

    pub(crate) fn redeem(
        &mut self,
        grant: &Grant,
        tab: &Tab,
        target: &str,
        now: Instant,
    ) -> Option<mpsc::Sender<()>> {
        self.browser.authority.redeem(grant, tab, target, now)
    }

    /// The host resolves tab proof separately from the browser session cookie.
    pub(crate) fn approved_account(
        &self,
        headers: &HeaderMap,
        tab: &Tab,
        approved_tab: &Tab,
    ) -> bool {
        tab.same_revision(approved_tab)
            && self.account(headers).is_some()
            && self.browser.authority.identity(tab).is_some()
    }

    pub(crate) fn receive(&mut self, grant: &Grant) -> Option<()> {
        self.browser.authority.receive(grant)
    }
}
