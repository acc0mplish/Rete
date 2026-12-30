use std::sync::Arc;

use rete_approval::{Ed25519Crypto, Ed25519Signer};
use rete_link::enforcement::EnforcementHub;
use rete_module::identity::{OrgId, derive_device_id, derive_key_id};
use rete_module::policy::{ApplyPhase, PolicyBundle};

use super::{HostM1, KEY, LockOnEndRule};
use crate::host::lifecycle::{LifecycleDispatcher, RecordingSink};
use crate::host::m1::{
    EntitlementIntake, LocalPolicyIntake, PolicyBundleIntake, RevocationIntake,
};

const GROUP: [u8; 16] = [0x81; 16];

#[path = "lock_revocation_tests.rs"]
mod lock_revocation_tests;

fn fixture_host() -> HostM1 {
    HostM1::with_lifecycle(
        Arc::new(EnforcementHub::new()),
        Arc::new(LifecycleDispatcher::new(
            Vec::new(),
            Arc::new(RecordingSink::default()),
        )),
    )
}

fn fixture_intake(
    for_group: bool,
    version: u64,
    fixed: Option<(&str, &str)>,
) -> PolicyBundleIntake {
    signed_intake(for_group, version, fixed, [0x41; 32])
}

fn signed_intake(
    for_group: bool,
    version: u64,
    fixed: Option<(&str, &str)>,
    seed: [u8; 32],
) -> PolicyBundleIntake {
    let now = 300_000;
    let signer = Ed25519Signer::from_seed(seed);
    let public_key = signer.public_key();
    let org_id = OrgId::from_bytes([0xB1; 16]);
    let device_signer = Ed25519Signer::from_seed([0x42; 32]);
    let device_id = *derive_device_id(&Ed25519Crypto, &device_signer.public_key()).as_bytes();
    let audience = if for_group { GROUP } else { device_id };
    let mut bundle = PolicyBundle::new(
        org_id,
        audience,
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
        groups: vec![GROUP],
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

#[test]
fn verified_rule_survives_rejected_intake_and_clears_on_verified_omission() {
    let host = fixture_host();
    assert_eq!(host.lock_on_end_rule(), None);

    let reason = "é".repeat(80) + &"a".repeat(80);
    let fixed = fixture_intake(false, 1, Some(("true", &reason)));
    assert!(host.receive_policy_bundle_intake(&fixed).unwrap().accepted);
    let expected = Some(LockOnEndRule::Fixed { on: true, reason });
    assert_eq!(host.lock_on_end_rule(), expected);

    let clear = fixture_intake(false, 2, None);
    let mut rejected = fixture_intake(false, 2, None);
    *rejected.payload.last_mut().unwrap() ^= 1;
    assert!(!host.receive_policy_bundle_intake(&rejected).unwrap().accepted);
    assert_eq!(host.lock_on_end_rule(), expected);

    assert!(host.receive_policy_bundle_intake(&clear).unwrap().accepted);
    assert_eq!(host.lock_on_end_rule(), None);
}

#[test]
fn verified_invalid_reasons_project_as_unavailable() {
    let host = fixture_host();
    let too_long = "a".repeat(161);
    for (index, reason) in [
        "",
        " \u{00a0}",
        "first\nsecond",
        "first\u{2028}second",
        "first\u{2029}second",
        "left\u{007f}right",
        "left\u{0085}right",
        "left\u{061c}right",
        "left\u{200f}right",
        "left\u{202e}right",
        "left\u{2067}right",
        &too_long,
    ]
    .into_iter()
    .enumerate()
    {
        let intake = fixture_intake(false, index as u64 + 1, Some(("false", reason)));
        assert!(host.receive_policy_bundle_intake(&intake).unwrap().accepted);
        assert_eq!(host.lock_on_end_rule(), Some(LockOnEndRule::Unavailable));
    }
}

#[test]
fn verified_value_and_reason_conflicts_project_as_conflict() {
    let host = fixture_host();
    let device = fixture_intake(false, 1, Some(("false", "Device rule")));
    assert!(host.receive_policy_bundle_intake(&device).unwrap().accepted);

    for (version, value, reason) in [(1, "true", "Device rule"), (2, "false", "Group rule")] {
        let group = fixture_intake(true, version, Some((value, reason)));
        assert!(host.receive_policy_bundle_intake(&group).unwrap().accepted);
        assert_eq!(host.lock_on_end_rule(), Some(LockOnEndRule::Conflict));
    }

    let group = fixture_intake(true, 3, Some(("false", "Device rule")));
    assert!(host.receive_policy_bundle_intake(&group).unwrap().accepted);
    assert_eq!(
        host.lock_on_end_rule(),
        Some(LockOnEndRule::Fixed {
            on: false,
            reason: "Device rule".to_owned(),
        }),
    );
}

#[test]
fn poisoned_policy_state_projects_as_unavailable() {
    let host = fixture_host();
    let poisoned = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let _guard = host.state.lock().unwrap();
        panic!("synthetic policy state poison");
    }));
    assert!(poisoned.is_err());
    assert_eq!(host.lock_on_end_rule(), Some(LockOnEndRule::Unavailable));
}
