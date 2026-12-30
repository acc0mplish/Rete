use std::collections::HashMap;

use axum::{
    http::{
        HeaderMap, HeaderValue, StatusCode,
        header::{CACHE_CONTROL, COOKIE, SET_COOKIE},
    },
    response::{IntoResponse, Response},
};

use super::{
    login_epochs::LoginEpoch,
    organization::{Actor, Controller, OrganizationAuthority, Tab},
};

const COOKIE_NAME: &str = "__Host-rete_org";
const SESSION_BYTES: usize = 32;

struct Session {
    epoch: LoginEpoch,
    anchor: Tab,
}

pub(super) struct BrowserSessions {
    pub(super) authority: OrganizationAuthority,
    #[cfg(test)]
    provider: HashMap<&'static str, Controller>,
    sessions: HashMap<String, Session>,
    history: HashMap<Actor, Vec<String>>,
}

impl BrowserSessions {
    pub(super) fn new(authority: OrganizationAuthority) -> Self {
        Self {
            authority,
            #[cfg(test)]
            provider: HashMap::new(),
            sessions: HashMap::new(),
            history: HashMap::new(),
        }
    }

    #[cfg(test)]
    pub(super) fn synthetic(provider: impl IntoIterator<Item = (&'static str, Controller)>) -> Self {
        let mut browser = Self::new(OrganizationAuthority::activate_synthetic());
        browser.provider = provider.into_iter().collect();
        browser
    }

    #[cfg(test)]
    pub(super) fn login(&mut self, headers: &HeaderMap, assertion: Option<&str>) -> Response {
        let controller = assertion.and_then(|value| self.provider.get(value)).cloned();
        self.login_verified(headers, controller.as_ref())
    }

    pub(super) fn login_verified(
        &mut self, headers: &HeaderMap, controller: Option<&Controller>,
    ) -> Response {
        self.login_with_random(headers, controller, random_session_id)
    }

    #[cfg(test)]
    pub(super) fn login_with_test_random(
        &mut self, headers: &HeaderMap, controller: &Controller, id: Option<String>,
    ) -> Response {
        self.login_with_random(headers, Some(controller), || id)
    }

    fn login_with_random(
        &mut self, headers: &HeaderMap, controller: Option<&Controller>,
        random_id: impl FnOnce() -> Option<String>,
    ) -> Response {
        let Ok(previous_id) = cookie(headers) else {
            return response(StatusCode::UNAUTHORIZED, None);
        };
        // Exclusive access covers validation, epoch rotation and consumption.
        if previous_id.is_some() && self.session(headers).is_none() {
            return response(StatusCode::UNAUTHORIZED, None);
        }
        let Some(controller) = controller else {
            return response(StatusCode::UNAUTHORIZED, None);
        };
        let Some(id) = random_id().filter(|id| !self.sessions.contains_key(id)) else {
            return response(StatusCode::SERVICE_UNAVAILABLE, None);
        };
        let Some(epoch) = self.authority.begin_login(controller) else {
            return response(StatusCode::FORBIDDEN, None);
        };
        if let Some(previous) = previous_id.and_then(|id| self.sessions.remove(id)) {
            self.authority.logout_epoch(&previous.epoch);
        }
        self.prune();

        let anchor = self
            .authority
            .open_tab_in_epoch(&id, &epoch)
            .expect("new login epoch is current");
        self.sessions.insert(id.clone(), Session { epoch, anchor });

        let recent = self.history.entry(controller.actor.clone()).or_default();
        recent.retain(|device| device != &controller.name);
        recent.insert(0, controller.name.clone());
        recent.truncate(20);

        response(StatusCode::NO_CONTENT, Some((&id, false)))
    }

    pub(super) fn logout(&mut self, headers: &HeaderMap) -> Response {
        let Ok(Some(id)) = cookie(headers) else {
            return response(StatusCode::UNAUTHORIZED, None);
        };
        let Some(session) = self.sessions.remove(id) else {
            return response(StatusCode::UNAUTHORIZED, None);
        };
        self.authority.logout_epoch(&session.epoch);
        response(StatusCode::NO_CONTENT, Some(("", true)))
    }

    pub(super) fn revoke(&mut self, actor: &Actor) {
        self.authority.revoke_role(actor);
        self.history.remove(actor);
        self.prune();
    }

    pub(super) fn open_tab(&mut self, headers: &HeaderMap, name: &str) -> Option<Tab> {
        let id = cookie(headers).ok()??;
        let epoch = self.session(headers)?.epoch.clone();
        self.authority
            .open_tab_in_epoch(&format!("{id}/{name}"), &epoch)
    }

    pub(super) fn account(&self, headers: &HeaderMap) -> Option<(&Actor, &[u8; 32], &[String])> {
        let session = self.session(headers)?;
        let actor = session.epoch.actor();
        let identity = self.authority.identity(&session.anchor)?;
        Some((actor, identity.public(), self.history.get(actor)?.as_slice()))
    }

    // Fixture routes bind tab handles to a validated session, including its epoch.
    #[cfg(all(test, unix))]
    pub(super) fn session_id<'a>(&self, headers: &'a HeaderMap) -> Option<&'a str> {
        self.session(headers)?;
        cookie(headers).ok()?
    }

    fn session(&self, headers: &HeaderMap) -> Option<&Session> {
        let session = self.sessions.get(cookie(headers).ok()??)?;
        self.authority.identity(&session.anchor)?;
        Some(session)
    }

    fn prune(&mut self) {
        self.sessions
            .retain(|_, session| self.authority.identity(&session.anchor).is_some());
    }
}

fn random_session_id() -> Option<String> {
    let mut bytes = [0; SESSION_BYTES];
    rustls::crypto::ring::default_provider().secure_random.fill(&mut bytes).ok()?;
    Some(rete_link::secure::hex(&bytes))
}

fn cookie(headers: &HeaderMap) -> Result<Option<&str>, ()> {
    let mut found = None;
    for header in headers.get_all(COOKIE).iter() {
        for pair in header.to_str().map_err(|_| ())?.split(';') {
            let pair = pair.trim();
            let (name, value) = pair.split_once('=').unwrap_or((pair, ""));
            if name.trim() != COOKIE_NAME {
                continue;
            }
            if name != COOKIE_NAME
                || value.len() != SESSION_BYTES * 2
                || !value.bytes().all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
                || found.replace(value).is_some()
            {
                return Err(());
            }
        }
    }
    Ok(found)
}

fn response(status: StatusCode, cookie: Option<(&str, bool)>) -> Response {
    let mut response = status.into_response();
    response
        .headers_mut()
        .insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    if let Some((value, clear)) = cookie {
        let expiry = if clear { "; Max-Age=0" } else { "" };
        let value =
            format!("{COOKIE_NAME}={value}; Path=/; Secure; HttpOnly; SameSite=Strict{expiry}");
        response
            .headers_mut()
            .append(SET_COOKIE, value.parse().expect("valid session cookie"));
    }
    response
}
