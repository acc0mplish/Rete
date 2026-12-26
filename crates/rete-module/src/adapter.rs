//! Adapter boundary for the pure decision core.
//!
//! IO and cryptography never enter this crate. Adapters outside the core do the
//! impure work and hand the core verified results through these ports:
//!
//! * [`PolicyAdapter`]: loads and signature-verifies a signed policy bundle
//!   (IO + Ed25519).
//! * [`EntitlementAdapter`]: verifies the `ui.branding` product token offline
//!   (cryptography).
//! * [`CapabilityAdapter`]: parses the peer's end-to-end capability
//!   advertisement from the handshake.
//!
//! Concrete input types and their classification tables are owned by M0-02, so
//! each port leaves its verified result as an associated type.

/// Port for the policy layer: a verified policy bundle produced outside the core.
pub trait PolicyAdapter {
    /// Verified policy bundle handed to the pure core.
    type VerifiedPolicy;

    /// Returns the current verified policy bundle, or `None` when the device is
    /// not bound to an organization policy.
    fn verified_policy(&self) -> Option<Self::VerifiedPolicy>;
}

/// Port for the entitlement layer: the offline result of verifying the
/// `ui.branding` product token.
pub trait EntitlementAdapter {
    /// Product token verdict (valid, absent or expired) for `ui.branding`.
    type EntitlementState;

    /// Returns the verified product token state.
    fn entitlement_state(&self) -> Self::EntitlementState;
}

/// Port for the capability layer: the peer's parsed capability advertisement.
pub trait CapabilityAdapter {
    /// Parsed capability advertisement for the peer.
    type PeerCapabilities;

    /// Returns the parsed advertisement of the peer, or `None` before the
    /// end-to-end handshake supplies one.
    fn peer_capabilities(&self) -> Option<Self::PeerCapabilities>;
}
