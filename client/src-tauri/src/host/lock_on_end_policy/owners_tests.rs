use std::sync::Arc;

use rete_approval::{Ed25519Crypto, Ed25519Signer};
use rete_link::enforcement::EnforcementHub;
use rete_module::identity::{OrgId, derive_device_id, derive_key_id};
use rete_module::policy::{ApplyPhase, PolicyBundle};

use super::*;
use crate::status::new_hub;

use crate::host::lifecycle::{LifecycleDispatcher, RecordingSink};
use crate::host::m1::{EntitlementIntake, LocalPolicyIntake, PolicyBundleIntake, RevocationIntake};

const KEY: &str = "lock_on_end";

pub(in crate::host) fn source() -> Arc<HostM1> {
    Arc::new(HostM1::with_lifecycle(
        Arc::new(EnforcementHub::new()),
        Arc::new(LifecycleDispatcher::new(
            Vec::new(),
            Arc::new(RecordingSink::default()),
        )),
    ))
}

fn fixture_intake(version: u64, fixed: Option<(&str, &str)>) -> PolicyBundleIntake {
    let now = 300_000;
    let signer = Ed25519Signer::from_seed([0x41; 32]);
    let public_key = signer.public_key();
    let org_id = OrgId::from_bytes([0xB1; 16]);
    let device_signer = Ed25519Signer::from_seed([0x42; 32]);
    let device_id = *derive_device_id(&Ed25519Crypto, &device_signer.public_key()).as_bytes();
    let mut bundle = PolicyBundle::new(
        org_id,
        device_id,
        version,
        now - 10,
        now + 1_000,
        derive_key_id(&Ed25519Crypto, &public_key),
        ApplyPhase::NextSession,
    );
    if let Some((value, reason)) = fixed {
        bundle.set_fixed_setting(KEY, value, reason);
    }
    bundle.set_signature(signer.sign_message(&bundle.signing_input()));
    PolicyBundleIntake {
        now,
        session_id: None,
        org_id: *org_id.as_bytes(),
        device_id,
        groups: Vec::new(),
        pin_org_id: *org_id.as_bytes(),
        pin_public_key: *public_key.as_bytes(),
        payload: bundle.to_cbor(),
        running_modules: Vec::new(),
        local_policy: LocalPolicyIntake::Allow,
        peer_id: None,
        revocation: RevocationIntake::default(),
        audit_available: true,
        entitlement: EntitlementIntake::Valid,
    }
}

fn receive(
    policy: &LockOnEndPolicy,
    host: &Arc<HostM1>,
    hub: &StatusHub,
    intake: PolicyBundleIntake,
) -> bool {
    policy.receive(
        host,
        hub,
        || host.receive_policy_bundle_intake(&intake).unwrap().accepted,
        || host.lock_on_end_rule(),
    )
}

#[test]
fn unrelated_verified_omission_cannot_release_another_live_source() {
    let policy = LockOnEndPolicy::new();
    let (a, b) = (source(), source());
    let (first, second) = (new_hub(), new_hub());
    let both = |expected: Option<LockOnEndRule>| {
        policy.wait_views();
        for hub in [&first, &second] {
            assert_eq!(hub.borrow().host.lock_on_end_rule, expected);
        }
    };
    let fixed = LockOnEndRule::Fixed {
        on: true,
        reason: "A".into(),
    };
    policy.register_with(&first, || false);
    let rule = fixture_intake(1, Some(("true", "A")));
    assert!(receive(&policy, &a, &first, rule));
    policy.register_with(&second, || false);
    both(Some(fixed.clone()));

    assert!(receive(&policy, &b, &second, fixture_intake(1, None)));
    both(Some(fixed.clone()));
    let mut invalid = fixture_intake(2, None);
    *invalid.payload.last_mut().unwrap() ^= 1;
    assert!(!receive(&policy, &a, &first, invalid));
    both(Some(fixed.clone()));
    policy.set(&second, || false, || panic!("denied"));
    both(Some(fixed.clone()));

    let other = fixture_intake(2, Some(("true", "B")));
    assert!(receive(&policy, &b, &second, other));
    both(Some(LockOnEndRule::Conflict));
    policy.set(&first, || false, || panic!("conflicting reasons"));
    assert!(receive(&policy, &b, &second, fixture_intake(3, None)));
    both(Some(fixed));
    assert!(receive(&policy, &a, &first, fixture_intake(2, None)));
    both(None);
    let actual = std::cell::Cell::new(false);
    policy.set(&second, || actual.get(), || actual.set(true));
    policy.wait_views();
    for hub in [&first, &second] {
        assert_eq!(hub.borrow().host.lock_on_end, Some(true));
    }
}

#[test]
fn rejected_projection_can_withdraw_reason_and_dead_owner_is_pruned() {
    let policy = LockOnEndPolicy::new();
    let a = source();
    let hub = new_hub();
    let rule = fixture_intake(1, Some(("true", "A")));
    assert!(receive(&policy, &a, &hub, rule));
    let mut revoked = fixture_intake(2, None);
    revoked.revocation.revoked_device_keys = vec![revoked.device_id];
    assert!(!receive(&policy, &a, &hub, revoked));
    policy.set(&hub, || true, || panic!("revoked"));
    policy.wait_views();
    assert_eq!(
        hub.borrow().host.lock_on_end_rule,
        Some(LockOnEndRule::Unavailable)
    );
    drop(a);
    policy.register_with(&hub, || true);
    policy.wait_views();
    assert_eq!(hub.borrow().host.lock_on_end_rule, None);
}

#[test]
fn retirement_inside_receipt_does_not_reenter_guard_or_keep_source_alive() {
    static POLICY: LockOnEndPolicy = LockOnEndPolicy::new();
    let (a, b) = (source(), source());
    let (first, second) = (new_hub(), new_hub());
    POLICY.receive(&a, &first, || (), || Some(LockOnEndRule::Conflict));
    POLICY.wait_views();
    let read = first.borrow();
    let weak = Arc::downgrade(&a);
    POLICY.receive(
        &b,
        &second,
        || {
            POLICY.release(&a);
            drop(a);
        },
        || None,
    );
    drop(read);
    POLICY.set(&second, || true, || ());
    POLICY.wait_views();
    assert_eq!(first.borrow().host.lock_on_end_rule, None);
    assert_eq!(second.borrow().host.lock_on_end_rule, None);
    assert_eq!(weak.strong_count(), 0);
}
