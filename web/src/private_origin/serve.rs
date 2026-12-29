//! Test-only Serve policy. Ingress evidence is supplied by fixtures.

use std::net::SocketAddr;

use super::PrivateOrigin;

#[cfg(unix)]
#[path = "serve_browser.rs"]
mod browser;
#[cfg(unix)]
#[path = "serve_bridge_tests.rs"]
mod bridge_tests;
#[path = "serve_entry_tests.rs"]
mod entry_tests;
#[path = "serve_gate.rs"]
mod gate;
#[path = "serve_identity.rs"]
mod identity;
#[cfg(unix)]
#[path = "serve_loopback.rs"]
mod loopback;
#[path = "serve_tests.rs"]
mod tests;

#[derive(Clone, Copy, PartialEq, Eq)]
struct Selection<'a> {
    tab: &'a str,
    target: &'a str,
}

#[derive(Clone, Copy)]
enum Ingress<'a> {
    /// Private-only HTTPS for this request, established outside HTTP.
    PrivateHttps {
        origin: &'a str,
    },
    PublicFunnel,
    Unknown,
}

#[derive(Clone, Copy)]
struct EntryEvidence<'a> {
    ingress: Ingress<'a>,
    backend: SocketAddr,
    peer: SocketAddr,
    approved_org_operator: bool,
    password_verified: bool,
    host_approved_selection: Option<Selection<'a>>,
}

struct ServePolicy<'a> {
    origin: &'a PrivateOrigin,
    backend: SocketAddr,
    local_selection: Selection<'a>,
}

impl ServePolicy<'_> {
    fn accepts_entry(&self, evidence: EntryEvidence<'_>) -> bool {
        matches!(evidence.ingress, Ingress::PrivateHttps { origin } if origin == self.origin.origin)
            && self.backend.port() != 0
            && evidence.backend == self.backend
            && evidence.backend.ip().is_loopback()
            && evidence.peer.ip().is_loopback()
            && evidence.approved_org_operator
            && evidence.password_verified
            && !self.local_selection.tab.is_empty()
            && !self.local_selection.target.is_empty()
            && evidence.host_approved_selection == Some(self.local_selection)
    }
}

fn share_link(origin: &PrivateOrigin) -> &str {
    // Only a canonical HTTPS origin can reach this serializer.
    &origin.origin
}
