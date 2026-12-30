use std::net::SocketAddr;

use axum::http::Request;

use super::{EntryEvidence, Ingress, ServePolicy};

/// Addresses observed by the server for the connection carrying this request.
#[derive(Clone, Copy)]
pub(crate) struct ServeConnection {
    pub(crate) local: SocketAddr,
    pub(crate) peer: SocketAddr,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum EntryError {
    MissingPolicy,
    MissingEvidence,
    MissingConnection,
    Ingress,
    Socket,
    Operator,
    Password,
    Selection,
    RequestTarget,
    HostOrOrigin,
}

impl ServePolicy<'_> {
    /// Evaluate explicit Serve opt-in. The caller must source evidence and socket
    /// addresses outside HTTP and deny on error before dispatch or upgrade.
    pub(crate) fn check<B>(
        policy: Option<&Self>,
        evidence: Option<EntryEvidence<'_>>,
        connection: Option<ServeConnection>,
        request: &Request<B>,
    ) -> Result<(), EntryError> {
        let policy = policy.ok_or(EntryError::MissingPolicy)?;
        let evidence = evidence.ok_or(EntryError::MissingEvidence)?;
        let connection = connection.ok_or(EntryError::MissingConnection)?;
        policy.check_entry(evidence, connection)?;
        policy.check_request(request)
    }

    pub(super) fn check_entry(
        &self,
        evidence: EntryEvidence<'_>,
        connection: ServeConnection,
    ) -> Result<(), EntryError> {
        if !matches!(evidence.ingress, Ingress::PrivateHttps { origin } if origin == self.origin.origin)
        {
            return Err(EntryError::Ingress);
        }
        if connection.local.port() == 0
            || !connection.local.ip().is_loopback()
            || !connection.peer.ip().is_loopback()
            || connection.local != self.backend
            || connection.local != evidence.backend
            || connection.peer != evidence.peer
        {
            return Err(EntryError::Socket);
        }
        if !evidence.approved_org_operator {
            return Err(EntryError::Operator);
        }
        if !evidence.password_verified {
            return Err(EntryError::Password);
        }
        if self.local_selection.tab.is_empty()
            || self.local_selection.target.is_empty()
            || evidence.host_approved_selection != Some(self.local_selection)
        {
            return Err(EntryError::Selection);
        }
        Ok(())
    }
}

#[cfg(test)]
#[path = "serve_runtime_tests.rs"]
mod tests;
