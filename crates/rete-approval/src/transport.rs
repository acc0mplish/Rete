//! Pluggable approval transport boundary and configurable endpoint.
//!
//! PRD-rest-categories.md chapter 20 leaves the organization server entity
//! for registration and polling unresolved before M1. This module therefore
//! defines only the transport port and an opaque endpoint value; it does not
//! implement a production server or a concrete network binding.

use core::fmt;

use crate::error::TransportError;

/// Configurable organization endpoint passed to every transport call.
///
/// The value is opaque to this crate. A future HTTP/RPC adapter decides how to
/// interpret it (base URL, Unix socket, local test double, and so on).
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct Endpoint(String);

impl Endpoint {
    /// Creates an endpoint from its configured string form.
    pub fn new(endpoint: impl Into<String>) -> Self {
        Self(endpoint.into())
    }

    /// Returns the configured endpoint string.
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl fmt::Display for Endpoint {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl From<&str> for Endpoint {
    fn from(value: &str) -> Self {
        Self::new(value)
    }
}

impl From<String> for Endpoint {
    fn from(value: String) -> Self {
        Self::new(value)
    }
}

/// Pluggable client boundary for the unresolved organization server.
///
/// The channel calls [`ApprovalTransport::register`] once with the signed
/// registration payload, then [`ApprovalTransport::poll`] with a freshly
/// signed polling authentication payload on the 2-second cadence until the
/// decision or deadline. Implementations map their network and server errors
/// to [`TransportError`].
///
/// Registration response bytes are not frozen by PRD-1 section 6, so
/// `register` returns transport-level acceptance only.
pub trait ApprovalTransport {
    /// Delivers a signed registration payload to `endpoint`.
    fn register(
        &mut self,
        endpoint: &Endpoint,
        registration_payload: &[u8],
    ) -> Result<(), TransportError>;

    /// Sends a signed polling authentication payload to `endpoint` and
    /// returns the frozen canonical CBOR polling response bytes.
    fn poll(
        &mut self,
        endpoint: &Endpoint,
        poll_auth_payload: &[u8],
    ) -> Result<Vec<u8>, TransportError>;
}
