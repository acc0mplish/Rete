//! Private Serve entry policy. Callers supply trusted server-side evidence.

use std::net::SocketAddr;

use super::PrivateOrigin;

#[cfg(all(test, unix))]
#[path = "serve_bridge_tests.rs"]
mod bridge_tests;
#[cfg(all(test, unix))]
#[path = "serve_browser.rs"]
mod browser;
#[cfg(test)]
#[path = "serve_entry_tests.rs"]
mod entry_tests;
#[path = "serve_gate.rs"]
mod gate;
#[cfg(feature = "organization-session-preview")]
#[path = "serve_organization.rs"]
mod organization;
#[path = "serve_runtime.rs"]
mod runtime;

#[cfg(test)]
#[path = "serve_identity.rs"]
mod identity;
#[cfg(all(test, unix))]
#[path = "serve_loopback.rs"]
mod loopback;
#[cfg(test)]
#[path = "serve_tests.rs"]
mod tests;

#[cfg(feature = "organization-session-preview")]
pub(crate) use organization::OrganizationRoute;
pub(crate) use runtime::{EntryError, ServeConnection};

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) struct Selection<'a> {
    pub(crate) tab: &'a str,
    pub(crate) target: &'a str,
}

#[derive(Clone, Copy)]
pub(crate) enum Ingress<'a> {
    /// Private-only HTTPS for this request, established outside HTTP.
    PrivateHttps {
        origin: &'a str,
    },
    PublicFunnel,
    Unknown,
}

#[derive(Clone, Copy)]
pub(crate) struct EntryEvidence<'a> {
    pub(crate) ingress: Ingress<'a>,
    pub(crate) backend: SocketAddr,
    pub(crate) peer: SocketAddr,
    pub(crate) approved_org_operator: bool,
    pub(crate) password_verified: bool,
    pub(crate) host_approved_selection: Option<Selection<'a>>,
}

pub(crate) struct ServePolicy<'a> {
    pub(crate) origin: &'a PrivateOrigin,
    pub(crate) backend: SocketAddr,
    pub(crate) local_selection: Selection<'a>,
}

#[cfg(test)]
impl ServePolicy<'_> {
    fn accepts_entry(&self, evidence: EntryEvidence<'_>) -> bool {
        self.check_entry(
            evidence,
            ServeConnection {
                local: evidence.backend,
                peer: evidence.peer,
            },
        )
        .is_ok()
    }
}

#[cfg(test)]
fn share_link(origin: &PrivateOrigin) -> &str {
    // Only a canonical HTTPS origin can reach this serializer.
    &origin.origin
}
