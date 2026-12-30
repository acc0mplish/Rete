use std::time::Instant;

use axum::http::{Method, Request, header};
use tokio::sync::mpsc;

use crate::identity::organization_runtime::{Grant, OrganizationRuntime, Tab};
use crate::private_origin::gate::VerifiedOrigin;

use super::{EntryEvidence, PrivateOrigin, Selection, ServeConnection, ServePolicy};

/// Chosen by the host, never inferred from absent Serve evidence.
pub(crate) enum OrganizationRoute<'a> {
    Direct {
        origin: &'a PrivateOrigin,
        selection: Selection<'a>,
        approved: Option<Selection<'a>>,
    },
    Serve {
        policy: ServePolicy<'a>,
        entry: EntryEvidence<'a>,
        connection: ServeConnection,
    },
}

impl<'a> OrganizationRoute<'a> {
    pub(crate) fn authorize<B>(
        &self,
        runtime: &OrganizationRuntime,
        tab: &Tab,
        approved_tab: &Tab,
        request: &Request<B>,
    ) -> Option<Selection<'a>> {
        if !runtime.approved_account(request.headers(), tab, approved_tab)
            || !request.headers().contains_key(header::ORIGIN)
        {
            return None;
        }
        match self {
            Self::Direct { origin, selection, approved } => {
                // Only PrivateOrigin::protect can issue this TLS and Host/Origin proof.
                let verified = request.extensions().get::<VerifiedOrigin>()?;
                (verified.as_str() == origin.origin.as_str()
                    && !selection.tab.is_empty()
                    && !selection.target.is_empty()
                    && *approved == Some(*selection))
                    .then_some(*selection)
            }
            Self::Serve { policy, entry, connection } => {
                ServePolicy::check(Some(policy), Some(*entry), Some(*connection), request).ok()?;
                Some(policy.local_selection)
            }
        }
    }

    /// Stop socket traffic when the returned sender closes.
    pub(crate) fn upgrade<B>(
        &self,
        runtime: &mut OrganizationRuntime,
        grant: &Grant,
        tab: &Tab,
        approved_tab: &Tab,
        request: &Request<B>,
        now: Instant,
    ) -> Option<mpsc::Sender<()>> {
        if request.method() != Method::GET || request.uri().path() != "/ws" {
            return None;
        }
        let selection = self.authorize(runtime, tab, approved_tab, request)?;
        runtime.redeem(grant, tab, selection.target, now)
    }
}
