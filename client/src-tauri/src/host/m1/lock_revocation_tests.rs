use super::{
    Ed25519Crypto, Ed25519Signer, LockOnEndRule, derive_key_id, fixture_host, fixture_intake,
    signed_intake,
};

#[test]
fn issuer_removal_on_malformed_receipt_hides_surviving_rule_until_fresh_acceptance() {
    let host = fixture_host();
    let device = fixture_intake(false, 1, Some(("true", "Removed reason")));
    let group = signed_intake(true, 1, Some(("false", "Group reason")), [0x43; 32]);
    assert!(host.receive_policy_bundle_intake(&device).unwrap().accepted);
    assert!(host.receive_policy_bundle_intake(&group).unwrap().accepted);
    assert_eq!(host.lock_on_end_rule(), Some(LockOnEndRule::Conflict));

    let mut malformed = fixture_intake(false, 2, None);
    malformed.payload.clear();
    let issuer = Ed25519Signer::from_seed([0x41; 32]).public_key();
    malformed.revocation.revoked_issuers = vec![*derive_key_id(&Ed25519Crypto, &issuer).as_bytes()];
    assert!(!host.receive_policy_bundle_intake(&malformed).unwrap().accepted);
    assert_eq!(host.lock_on_end_rule(), Some(LockOnEndRule::Unavailable));

    malformed.revocation.revoked_issuers.clear();
    assert!(!host.receive_policy_bundle_intake(&malformed).unwrap().accepted);
    assert_eq!(host.lock_on_end_rule(), Some(LockOnEndRule::Unavailable));

    let fresh = signed_intake(false, 2, Some(("false", "Group reason")), [0x43; 32]);
    assert!(host.receive_policy_bundle_intake(&fresh).unwrap().accepted);
    assert_eq!(
        host.lock_on_end_rule(),
        Some(LockOnEndRule::Fixed {
            on: false,
            reason: "Group reason".to_owned(),
        })
    );
}

#[test]
fn device_revocation_blocks_fallback_until_verified_omission() {
    let host = fixture_host();
    let fixed = fixture_intake(false, 1, Some(("false", "Old reason")));
    assert!(host.receive_policy_bundle_intake(&fixed).unwrap().accepted);
    let mut clear = fixture_intake(false, 2, None);
    clear.revocation.revoked_device_keys = vec![clear.device_id];
    assert!(!host.receive_policy_bundle_intake(&clear).unwrap().accepted);
    assert_eq!(host.lock_on_end_rule(), Some(LockOnEndRule::Unavailable));

    assert!(!host.receive_policy_bundle_intake(&fixed).unwrap().accepted);
    assert_eq!(host.lock_on_end_rule(), Some(LockOnEndRule::Unavailable));
    let mut stale = fixture_intake(false, 2, None);
    stale.revocation.synced_at = Some(1);
    assert!(host.receive_policy_bundle_intake(&stale).unwrap().accepted);
    assert_eq!(host.lock_on_end_rule(), Some(LockOnEndRule::Unavailable));
    let fresh = fixture_intake(false, 3, None);
    assert!(host.receive_policy_bundle_intake(&fresh).unwrap().accepted);
    assert_eq!(host.lock_on_end_rule(), None);
}

#[test]
fn malformed_rejection_without_removal_preserves_verified_rule() {
    let host = fixture_host();
    let fixed = fixture_intake(false, 1, Some(("true", "Valid reason")));
    assert!(host.receive_policy_bundle_intake(&fixed).unwrap().accepted);
    let mut malformed = fixture_intake(false, 2, None);
    malformed.payload.clear();
    assert!(!host.receive_policy_bundle_intake(&malformed).unwrap().accepted);
    assert_eq!(
        host.lock_on_end_rule(),
        Some(LockOnEndRule::Fixed {
            on: true,
            reason: "Valid reason".to_owned(),
        })
    );
}

#[test]
fn removal_without_lock_setting_does_not_create_a_rule() {
    let host = fixture_host();
    let mut empty = fixture_intake(false, 1, None);
    assert!(host.receive_policy_bundle_intake(&empty).unwrap().accepted);
    empty.revocation.revoked_device_keys = vec![empty.device_id];
    assert!(!host.receive_policy_bundle_intake(&empty).unwrap().accepted);
    assert_eq!(host.lock_on_end_rule(), None);
}
