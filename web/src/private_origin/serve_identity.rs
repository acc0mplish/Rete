use std::time::Instant;

use axum::http::Request;
use tokio::sync::mpsc::Sender;

use crate::identity::serve_bridge::{ServeAuthority, ServeGrant, ServeTab};

use super::{EntryEvidence, ServePolicy, share_link};

#[path = "serve_identity_tests.rs"]
mod tests;

#[derive(Clone, Copy)]
pub(super) struct HandoffEntry<'a> {
    pub(super) evidence: EntryEvidence<'a>,
    pub(super) tab: &'a ServeTab,
    pub(super) host_approved_tab: Option<&'a ServeTab>,
    pub(super) redirect_origin: &'a str,
}

pub(super) struct Handoff<'a> {
    pub(super) grant: ServeGrant,
    origin: &'a str,
}

impl ServePolicy<'_> {
    fn permits_handoff(&self, entry: HandoffEntry<'_>, request: &Request<()>) -> bool {
        self.permits_same_origin(entry.evidence, request)
            && entry.redirect_origin == share_link(self.origin)
            && entry.tab.name() == self.local_selection.tab
            && entry
                .host_approved_tab
                .is_some_and(|approved| approved.same_revision(entry.tab))
    }

    pub(super) fn issue_handoff(
        &self,
        authority: &mut ServeAuthority,
        entry: HandoffEntry<'_>,
        request: &Request<()>,
        now: Instant,
    ) -> Option<Handoff<'_>> {
        if !self.permits_handoff(entry, request) {
            return None;
        }
        Some(Handoff {
            grant: authority.issue(entry.tab, self.local_selection.target, now)?,
            origin: share_link(self.origin),
        })
    }

    pub(super) fn redeem_handoff(
        &self,
        authority: &mut ServeAuthority,
        handoff: &Handoff<'_>,
        entry: HandoffEntry<'_>,
        request: &Request<()>,
        now: Instant,
    ) -> Option<Sender<()>> {
        if !self.permits_redemption(handoff, entry, request) {
            return None;
        }
        authority.redeem(&handoff.grant, entry.tab, self.local_selection.target, now)
    }

    fn permits_redemption(
        &self,
        handoff: &Handoff<'_>,
        entry: HandoffEntry<'_>,
        request: &Request<()>,
    ) -> bool {
        handoff.origin == share_link(self.origin) && self.permits_handoff(entry, request)
    }

    #[cfg(unix)]
    pub(super) fn redeem_socket(
        &self,
        authority: &mut ServeAuthority,
        handoff: &Handoff<'_>,
        entry: HandoffEntry<'_>,
        request: &Request<()>,
        now: Instant,
        stream: tokio::net::UnixStream,
    ) -> Option<()> {
        if request.method() != axum::http::Method::GET
            || request.uri().path() != "/ws"
            || !self.permits_redemption(handoff, entry, request)
        {
            return None;
        }
        authority.redeem_socket(&handoff.grant, entry.tab, self.local_selection.target, now, stream)
    }
}
