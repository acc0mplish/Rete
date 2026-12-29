use axum::http::{Method, Request, header};

use super::{EntryEvidence, ServePolicy};

#[path = "serve_gate_tests.rs"]
mod tests;

impl ServePolicy<'_> {
    pub(super) fn permits_same_origin(
        &self,
        evidence: EntryEvidence<'_>,
        request: &Request<()>,
    ) -> bool {
        request.headers().contains_key(header::ORIGIN)
            && Self::permits(Some(self), Some(evidence), request)
    }

    fn permits(
        policy: Option<&Self>,
        evidence: Option<EntryEvidence<'_>>,
        request: &Request<()>,
    ) -> bool {
        let (Some(policy), Some(evidence)) = (policy, evidence) else {
            return false;
        };
        let uri = request.uri();
        let path = uri.path();
        let headers = request.headers();

        if !policy.accepts_entry(evidence)
            || uri.scheme().is_some()
            || uri.authority().is_some()
            || !path.starts_with('/')
            || path.starts_with("//")
            || (request.method() != Method::GET && !headers.contains_key(header::ORIGIN))
        {
            return false;
        }

        // Entry evidence already established HTTPS at the private ingress.
        policy.origin.permits(true, path, headers)
    }
}
