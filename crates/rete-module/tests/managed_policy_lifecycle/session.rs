use super::*;
use common::{pk_c, signed_fixture_proof};
use rete_module::identity::DeviceId;

#[test]
fn revoked_allowlisted_peer_stops_once_and_cannot_replay_start() {
    let (mut lifecycle, mut kills) = setup();
    let peer = DeviceId::from_bytes([7; 16]);
    let other = DeviceId::from_bytes([8; 16]);
    let allow = payload(1, BundleAction::Allow, NOW + 100);
    let mut bundle = PolicyBundle::from_cbor(&allow).unwrap();
    bundle.set_peer_allowlist("terminal", vec![*peer.as_bytes(), *other.as_bytes()]);
    bundle.set_signature(fixture_sign(&pk_b(), &bundle.signing_input()));
    let bytes = bundle.to_cbor();
    let result = lifecycle.receive(1, &FixtureCrypto, &bytes, &mut kills);
    assert!(result.unwrap().is_accepted());
    assert!(lifecycle.begin_module_session(1));
    let current = RevocationInput::default();
    let mut input = request(&current);
    input.peer_id = Some(peer);
    let (_, snapshot) = lifecycle.evaluate(1, &input).unwrap();
    let first = lifecycle.module_started(1, &input, &mut kills).unwrap();

    let revoked = RevocationInput {
        synced_at: Some(NOW + 1),
        revoked_device_keys: vec![peer],
        ..RevocationInput::default()
    };
    assert!(lifecycle.tick(1, NOW + 1, revoked.clone(), &mut kills));
    assert_kills(&kills, 1);
    assert!(!lifecycle.is_current(&snapshot));
    assert!(lifecycle.module_started(1, &input, &mut kills).is_none());
    input.now += 1;
    input.revocation = &revoked;
    assert!(lifecycle.evaluate(1, &input).is_none());
    assert!(lifecycle.module_started(1, &input, &mut kills).is_none());
    input.peer_id = Some(other);
    let second = lifecycle.module_started(1, &input, &mut kills).unwrap();
    assert!(!lifecycle.module_stopped(1, input.module, &first));
    assert!(lifecycle.tick(1, NOW + 1, revoked.clone(), &mut kills));
    assert!(lifecycle.module_stopped(1, input.module, &second));
    assert_kills(&kills, 1);
}

#[test]
fn binding_rejects_wrong_pin_and_wrong_local_device() {
    let (mut lifecycle, mut kills) = setup();
    assert!(!lifecycle.replace_binding(
        2,
        &FixtureCrypto,
        signed_fixture_proof(&pk_b()),
        pin_for(org_a(), pk_c()),
        &mut kills,
    ));
    assert!(!bind(&mut lifecycle, 2, &mut kills));
    let mut other =
        ManagedPolicyLifecycle::new(DeviceId::from_bytes([0; 16]), NOW, 0, PolicyStore::new());
    assert!(!bind(&mut other, 1, &mut kills));
}

#[test]
fn trusted_revocation_and_rollback_stop_running_without_requests() {
    for next in [
        RevocationInput {
            synced_at: Some(NOW + 1),
            revoked_device_keys: vec![dev_a()],
            ..RevocationInput::default()
        },
        RevocationInput {
            synced_at: Some(NOW + 1),
            revoked_issuers: vec![org_key_id(&pk_b())],
            ..RevocationInput::default()
        },
        RevocationInput {
            synced_at: Some(NOW - 1),
            ..RevocationInput::default()
        },
    ] {
        let (mut lifecycle, mut kills) = setup();
        let current = RevocationInput {
            synced_at: Some(NOW),
            ..RevocationInput::default()
        };
        assert!(lifecycle.tick(1, NOW, current.clone(), &mut kills));
        let (_, snapshot) = lifecycle.evaluate(1, &request(&current)).unwrap();
        assert!(
            lifecycle
                .module_started(1, &request(&current), &mut kills)
                .is_some()
        );
        assert!(!lifecycle.tick(1, NOW + 1, next, &mut kills));
        assert_kills(&kills, 1);
        assert!(!lifecycle.is_current(&snapshot));
        assert!(!bind(&mut lifecycle, 1, &mut kills));
    }
}

#[test]
fn clock_rollback_stops_current_generation_and_preserves_time_floor() {
    let (mut lifecycle, mut kills) = setup();
    let revocation = RevocationInput::default();
    assert!(
        lifecycle
            .module_started(1, &request(&revocation), &mut kills)
            .is_some()
    );
    assert!(!lifecycle.tick(0, NOW - 1, revocation.clone(), &mut kills));
    assert_kills(&kills, 0);
    assert!(!lifecycle.tick(1, NOW - 1, revocation.clone(), &mut kills));
    assert_kills(&kills, 1);
    assert!(!lifecycle.tick(1, NOW, revocation, &mut kills));
    assert!(!bind(&mut lifecycle, 1, &mut kills));
}

#[test]
fn next_session_deny_stops_running_module_at_receipt() {
    let (mut lifecycle, mut kills) = setup();
    let revocation = RevocationInput::default();
    let input = request(&revocation);
    let (_, snapshot) = lifecycle.evaluate(1, &input).unwrap();
    assert!(lifecycle.module_started(1, &input, &mut kills).is_some());
    let deny = payload(1, BundleAction::Deny, NOW + 10);
    assert!(
        lifecycle
            .receive(1, &FixtureCrypto, &deny, &mut kills)
            .unwrap()
            .is_accepted()
    );
    assert_kills(&kills, 1);
    assert!(!lifecycle.is_current(&snapshot));
    assert!(lifecycle.tick(1, NOW + 1, revocation, &mut kills));
    assert_kills(&kills, 1);
}

#[test]
fn stale_stop_cannot_remove_restarted_module_in_same_generation() {
    let (mut lifecycle, mut kills) = setup();
    let revocation = RevocationInput::default();
    let mut input = request(&revocation);
    let first = lifecycle.module_started(1, &input, &mut kills).unwrap();
    assert!(lifecycle.module_stopped(1, input.module, &first));

    input.peer_id = Some(DeviceId::from_bytes([7; 16]));
    let second = lifecycle.module_started(1, &input, &mut kills).unwrap();
    assert!(!lifecycle.module_stopped(1, input.module, &first));
    assert!(!lifecycle.module_stopped(0, input.module, &second));
    assert!(!lifecycle.module_stopped(1, "clipboard", &second));
    assert!(!lifecycle.begin_module_session(1));

    let deny = payload(1, BundleAction::Deny, NOW + 10);
    assert!(
        lifecycle
            .receive(1, &FixtureCrypto, &deny, &mut kills)
            .unwrap()
            .is_accepted()
    );
    assert_kills(&kills, 1);
    assert!(!lifecycle.module_stopped(1, input.module, &second));
}

#[test]
fn duplicate_live_start_cannot_replace_or_terminate_original_execution() {
    let (mut lifecycle, mut kills) = setup();
    let revocation = RevocationInput::default();
    let mut input = request(&revocation);
    let first = lifecycle.module_started(1, &input, &mut kills).unwrap();

    input.peer_id = Some(DeviceId::from_bytes([7; 16]));
    assert!(lifecycle.module_started(1, &input, &mut kills).is_none());
    input.local_policy = LocalPolicyAction::Deny;
    assert!(lifecycle.module_started(1, &input, &mut kills).is_none());
    assert_kills(&kills, 0);
    assert!(lifecycle.module_stopped(1, input.module, &first));
    assert!(lifecycle.begin_module_session(1));

    assert!(lifecycle.module_started(1, &input, &mut kills).is_none());
    assert_kills(&kills, 1);
    assert!(lifecycle.begin_module_session(1));
}

#[test]
fn pending_policy_blocks_start_before_and_after_session_activation() {
    let (mut lifecycle, mut kills) = setup();
    let revocation = RevocationInput::default();
    let input = request(&revocation);
    let pending = payload(1, BundleAction::ApprovalRequired, NOW + 100);
    assert!(
        lifecycle
            .receive(1, &FixtureCrypto, &pending, &mut kills)
            .unwrap()
            .is_accepted()
    );

    assert!(lifecycle.module_started(1, &input, &mut kills).is_none());
    assert_kills(&kills, 1);
    assert!(lifecycle.begin_module_session(1));
    assert!(lifecycle.module_started(1, &input, &mut kills).is_none());
    assert_kills(&kills, 2);
    assert!(lifecycle.begin_module_session(1));
}
