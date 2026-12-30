use std::sync::Arc;

use rete_link::{
    enforcement::EnforcementHub,
    host::{Pairing, PairingState, PairingStore},
    secure::Identity,
};
use rete_module::{constraints::Constraints, decision::Decision};

use super::{
    super::{HostM1, LifecycleDispatcher, OptionalRuntime, lifecycle::RecordingSink},
    managed_host_evidence::host_device,
    *,
};

pub(super) const READY: LocalEvidence = LocalEvidence {
    locked: Some(false),
    screen_allowed: Some(true),
};

pub(super) fn fixture() -> (DesktopGate, ManagedObserverEvidence) {
    struct NoPersistence;
    impl PairingStore for NoPersistence {
        fn changed(&self, _: &PairingState) {}
    }

    let enforcement = Arc::new(EnforcementHub::new());
    let lifecycle = Arc::new(LifecycleDispatcher::new(
        Vec::new(),
        Arc::new(RecordingSink::default()),
    ));
    let gate = DesktopGate {
        identity: Identity::generate(),
        pairing: Pairing::new(None, NoPersistence),
        hub: crate::status::new_hub(),
        m1: Arc::new(HostM1::with_lifecycle(
            enforcement.clone(),
            lifecycle.clone(),
        )),
        enforcement,
        optional_runtime: Arc::new(OptionalRuntime::new(None, lifecycle.clone(), None, |_| {
            true
        })),
        lifecycle,
        startup_unavailable: std::sync::OnceLock::new(),
        _test_ledger_dir: None,
    };
    let evidence = ManagedObserverEvidence {
        device: host_device(&gate),
        generation: 1,
        approval: ApprovalGrantBinding {
            request_id: [1; 16],
            org_id: [2; 16],
            session_nonce: [3; 16],
            module: OBSERVER_MODULE.into(),
            params_hash: [4; 32],
            peer_key_hash: [5; 32],
            expires_at: 30,
        },
        session_id: 7,
        policy_revision: 1,
        valid_until: 40,
    };
    gate.m1().apply_policy_decision(
        None,
        OBSERVER_MODULE,
        Decision::allow(Constraints::read_only()),
        10,
    );
    (gate, evidence)
}

#[test]
fn changed_authority_evidence_is_rejected() {
    let (gate, evidence) = fixture();
    let changes: [fn(&mut ManagedObserverEvidence); 6] = [
        |e| e.device = DeviceId::from_bytes([255; 16]),
        |e| e.generation += 1,
        |e| e.approval.request_id[0] ^= 1,
        |e| e.approval.session_nonce[0] ^= 1,
        |e| e.session_id += 1,
        |e| e.policy_revision += 1,
    ];
    for change in changes {
        let selected = gate
            .select_observer_with(|| Some(evidence.clone()), || READY, || Some(10))
            .unwrap();
        let mut changed = evidence.clone();
        change(&mut changed);
        assert_eq!(
            selected.check_with(|| Some(changed), || READY, || Some(11)),
            Err(RecheckDenied::Changed),
        );
    }
}

#[test]
fn missing_authority_and_clock_rollback_fail_closed() {
    let (gate, evidence) = fixture();
    assert_eq!(
        gate.select_observer_with(|| None, || READY, || Some(10))
            .err(),
        Some(RecheckDenied::Unknown),
    );
    let selected = gate
        .select_observer_with(|| Some(evidence.clone()), || READY, || Some(10))
        .unwrap();
    assert_eq!(
        selected.check_with(|| Some(evidence), || READY, || Some(9)),
        Err(RecheckDenied::Unknown),
    );
}
