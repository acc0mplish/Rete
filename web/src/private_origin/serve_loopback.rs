use std::time::Instant;

use axum::{
    Router,
    body::Body,
    http::{Request, StatusCode},
    routing::get,
};
use tokio::net::UnixStream;
use tower::ServiceExt;

use crate::{http::Conn, identity::serve_bridge::ServeAuthority};

use super::{
    EntryEvidence, PrivateOrigin, ServeConnection, ServePolicy,
    identity::{Handoff, HandoffEntry},
    share_link,
};

#[path = "serve_loopback_tests.rs"]
mod tests;

pub(super) struct Loopback<'a> {
    policy: ServePolicy<'a>,
    ingress: Router,
}

impl<'a> Loopback<'a> {
    pub(super) fn new(policy: ServePolicy<'a>) -> Self {
        let origin = PrivateOrigin::parse(share_link(policy.origin)).unwrap();
        let ingress = origin.protect(
            Router::new()
                .route("/", get(|| async { StatusCode::NO_CONTENT }))
                .route("/ws", get(|| async { StatusCode::NO_CONTENT })),
        );
        Self { policy, ingress }
    }

    pub(super) async fn admit(&self, evidence: EntryEvidence<'_>, request: &Request<()>) -> bool {
        let connection = ServeConnection {
            local: self.policy.backend,
            peer: evidence.peer,
        };
        if ServePolicy::check(
            Some(&self.policy),
            Some(evidence),
            Some(connection),
            request,
        )
        .is_err()
        {
            return false;
        }

        // The fixture supplies trusted ingress metadata outside the request headers.
        let mut forwarded = Request::new(Body::empty());
        *forwarded.method_mut() = request.method().clone();
        *forwarded.uri_mut() = request.uri().clone();
        *forwarded.headers_mut() = request.headers().clone();
        forwarded.extensions_mut().insert(Conn { tls: true });
        self.ingress
            .clone()
            .oneshot(forwarded)
            .await
            .unwrap()
            .status()
            == StatusCode::NO_CONTENT
    }

    pub(super) async fn issue(
        &self,
        authority: &mut ServeAuthority,
        entry: HandoffEntry<'_>,
        request: &Request<()>,
        now: Instant,
    ) -> Option<Handoff<'_>> {
        if !self.admit(entry.evidence, request).await {
            return None;
        }
        self.policy.issue_handoff(authority, entry, request, now)
    }

    pub(super) async fn connect(
        &self,
        authority: &mut ServeAuthority,
        handoff: &Handoff<'_>,
        entry: HandoffEntry<'_>,
        request: &Request<()>,
        now: Instant,
    ) -> (Option<()>, UnixStream) {
        let (stream, peer) = UnixStream::pair().unwrap();
        if !self.admit(entry.evidence, request).await {
            return (None, peer);
        }
        let opened = self
            .policy
            .redeem_socket(authority, handoff, entry, request, now, stream);
        (opened, peer)
    }
}
