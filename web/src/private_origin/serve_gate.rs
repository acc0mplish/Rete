use axum::http::{Method, Request, header};

use super::{EntryError, ServePolicy};

#[cfg(test)]
use super::{EntryEvidence, ServeConnection};

#[cfg(test)]
#[path = "serve_gate_tests.rs"]
mod tests;

impl ServePolicy<'_> {
    pub(super) fn check_request<B>(&self, request: &Request<B>) -> Result<(), EntryError> {
        let uri = request.uri();
        let path = uri.path();
        let headers = request.headers();

        if uri.scheme().is_some()
            || uri.authority().is_some()
            || !path.starts_with('/')
            || path.starts_with("//")
        {
            return Err(EntryError::RequestTarget);
        }

        // The entry check establishes HTTPS at the private ingress.
        let origin_required =
            request.method() != Method::GET || headers.contains_key(header::UPGRADE);
        if (origin_required && !headers.contains_key(header::ORIGIN))
            || !self.origin.permits(true, path, headers)
        {
            return Err(EntryError::HostOrOrigin);
        }
        Ok(())
    }

    #[cfg(test)]
    pub(super) fn permits_same_origin(
        &self,
        evidence: EntryEvidence<'_>,
        request: &Request<()>,
    ) -> bool {
        request.headers().contains_key(header::ORIGIN)
            && Self::permits(Some(self), Some(evidence), request)
    }

    #[cfg(test)]
    fn permits(
        policy: Option<&Self>,
        evidence: Option<EntryEvidence<'_>>,
        request: &Request<()>,
    ) -> bool {
        let connection = evidence.map(|evidence| ServeConnection {
            local: evidence.backend,
            peer: evidence.peer,
        });
        Self::check(policy, evidence, connection, request).is_ok()
    }
}
