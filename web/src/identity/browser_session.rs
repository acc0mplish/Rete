use std::{
    collections::HashMap,
    sync::atomic::{AtomicU64, Ordering},
};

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
static NEXT_SESSION: AtomicU64 = AtomicU64::new(0);

struct Session {
    epoch: LoginEpoch,
    anchor: Tab,
}

pub(super) struct BrowserSessions {
    pub(super) authority: OrganizationAuthority,
    provider: HashMap<&'static str, Controller>,
    sessions: HashMap<String, Session>,
    history: HashMap<Actor, Vec<String>>,
}

impl BrowserSessions {
    pub(super) fn synthetic(
        provider: impl IntoIterator<Item = (&'static str, Controller)>,
    ) -> Self {
        Self {
            authority: OrganizationAuthority::activate_synthetic(),
            provider: provider.into_iter().collect(),
            sessions: HashMap::new(),
            history: HashMap::new(),
        }
    }

    // The fixture supplies the trusted provider result out of band. HTTP
    // headers can select only an existing browser session.
    pub(super) fn login(&mut self, headers: &HeaderMap, assertion: Option<&str>) -> Response {
        let Ok(previous_id) = cookie(headers) else {
            return response(StatusCode::UNAUTHORIZED, None);
        };
        // Exclusive access covers validation, epoch rotation and consumption.
        if previous_id.is_some() && self.session(headers).is_none() {
            return response(StatusCode::UNAUTHORIZED, None);
        }
        let Some(controller) = assertion
            .and_then(|value| self.provider.get(value))
            .cloned()
        else {
            return response(StatusCode::UNAUTHORIZED, None);
        };
        let Ok(sequence) =
            NEXT_SESSION.fetch_update(Ordering::Relaxed, Ordering::Relaxed, |n| n.checked_add(1))
        else {
            return response(StatusCode::SERVICE_UNAVAILABLE, None);
        };
        let Some(epoch) = self.authority.begin_login(&controller) else {
            return response(StatusCode::FORBIDDEN, None);
        };
        if let Some(previous) = previous_id.and_then(|id| self.sessions.remove(id)) {
            self.authority.logout_epoch(&previous.epoch);
        }
        self.prune();

        let id = format!("synthetic-{sequence}");
        let anchor = self
            .authority
            .open_tab_in_epoch(&id, &epoch)
            .expect("new login epoch is current");
        self.sessions.insert(id.clone(), Session { epoch, anchor });

        let recent = self.history.entry(controller.actor).or_default();
        recent.retain(|device| device != &controller.name);
        recent.insert(0, controller.name);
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
        Some((
            actor,
            identity.public(),
            self.history.get(actor)?.as_slice(),
        ))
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

fn cookie(headers: &HeaderMap) -> Result<Option<&str>, ()> {
    let mut found = None;
    for header in headers.get_all(COOKIE).iter() {
        for pair in header.to_str().map_err(|_| ())?.split(';') {
            let pair = pair.trim();
            let (name, value) = pair.split_once('=').unwrap_or((pair, ""));
            if name.trim() != COOKIE_NAME {
                continue;
            }
            let digits = value.strip_prefix("synthetic-").ok_or(())?;
            if name != COOKIE_NAME
                || digits.is_empty()
                || !digits.bytes().all(|byte| byte.is_ascii_digit())
                || digits.parse::<u64>().is_err()
                || (digits.len() > 1 && digits.starts_with('0'))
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
            .append(SET_COOKIE, value.parse().expect("valid fixture cookie"));
    }
    response
}

// Fixture routes bind tab handles to a validated session, including its epoch.
impl BrowserSessions {
    #[cfg(unix)]
    pub(super) fn session_id<'a>(&self, headers: &'a HeaderMap) -> Option<&'a str> {
        self.session(headers)?;
        cookie(headers).ok()?
    }
}
