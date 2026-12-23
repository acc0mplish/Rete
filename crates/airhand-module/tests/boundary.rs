//! Compile-check that the adapter ports can be implemented outside the core
//! without pulling IO or cryptography into this crate.

use airhand_module::adapter::{CapabilityAdapter, EntitlementAdapter, PolicyAdapter};

struct Adapter;

impl PolicyAdapter for Adapter {
    type VerifiedPolicy = ();

    fn verified_policy(&self) -> Option<Self::VerifiedPolicy> {
        None
    }
}

impl EntitlementAdapter for Adapter {
    type EntitlementState = u8;

    fn entitlement_state(&self) -> Self::EntitlementState {
        0
    }
}

impl CapabilityAdapter for Adapter {
    type PeerCapabilities = Vec<u8>;

    fn peer_capabilities(&self) -> Option<Self::PeerCapabilities> {
        None
    }
}

#[test]
fn adapter_ports_are_implementable_without_core_dependencies() {
    let adapter = Adapter;
    assert!(adapter.verified_policy().is_none());
    assert_eq!(adapter.entitlement_state(), 0);
    assert!(adapter.peer_capabilities().is_none());
}
