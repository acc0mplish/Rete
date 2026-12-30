use super::*;
use common::signed_fixture_proof;
use rete_module::identity::DeviceId;

#[test]
fn invalid_revocation_sync_invalidates_current_binding_once() {
    let current = RevocationInput {
        synced_at: Some(NOW),
        ..RevocationInput::default()
    };
    for (case, rejected) in [
        (
            "same timestamp with different revocations",
            RevocationInput {
                revoked_device_keys: vec![DeviceId::from_bytes([7; 16])],
                ..current.clone()
            },
        ),
        (
            "future synchronization",
            RevocationInput {
                synced_at: Some(NOW + 2),
                ..current.clone()
            },
        ),
        (
            "regressed synchronization",
            RevocationInput {
                synced_at: Some(NOW - 1),
                ..current.clone()
            },
        ),
    ] {
        let (mut lifecycle, mut kills) = setup();
        assert!(lifecycle.tick(1, NOW, current.clone(), &mut kills));
        let input = request(&current);
        let (_, snapshot) = lifecycle.evaluate(1, &input).unwrap();
        let running = lifecycle.module_started(1, &input, &mut kills).unwrap();
        assert!(lifecycle.is_current(&snapshot));
        assert_kills(&kills, 0);

        assert!(
            !lifecycle.tick(1, NOW + 1, rejected.clone(), &mut kills),
            "{case}"
        );
        assert!(!lifecycle.is_current(&snapshot), "{case}");
        assert!(lifecycle.evaluate(1, &input).is_none(), "{case}");
        assert!(
            !lifecycle.module_stopped(1, input.module, &running),
            "{case}"
        );
        assert_kills(&kills, 1);

        assert!(!lifecycle.tick(1, NOW + 1, rejected, &mut kills), "{case}");
        assert!(
            !lifecycle.tick(1, NOW + 1, current.clone(), &mut kills),
            "{case}"
        );
        assert_kills(&kills, 1);
    }
}

#[test]
fn registration_proof_expires_one_second_after_exact_boundary() {
    let proof = signed_fixture_proof(&pk_b());
    let expires_at = proof.expires_at();
    assert!(expires_at > NOW);
    let mut lifecycle = ManagedPolicyLifecycle::new(dev_a(), NOW, 0, PolicyStore::new());
    let mut kills = Kills::default();
    assert!(lifecycle.replace_binding(
        1,
        &FixtureCrypto,
        proof,
        pin_for(org_a(), pk_b()),
        &mut kills,
    ));
    let revocation = RevocationInput::default();
    let input = request(&revocation);
    let running = lifecycle.module_started(1, &input, &mut kills).unwrap();

    assert!(lifecycle.tick(1, expires_at, revocation.clone(), &mut kills));
    assert_kills(&kills, 0);
    let boundary = PolicyEvaluationRequest {
        now: expires_at,
        ..input
    };
    let (_, snapshot) = lifecycle.evaluate(1, &boundary).unwrap();
    assert!(lifecycle.is_current(&snapshot));

    assert!(!lifecycle.tick(1, expires_at + 1, revocation.clone(), &mut kills));
    assert!(!lifecycle.is_current(&snapshot));
    let expired = PolicyEvaluationRequest {
        now: expires_at + 1,
        ..boundary
    };
    assert!(lifecycle.evaluate(1, &expired).is_none());
    assert!(lifecycle.module_started(1, &expired, &mut kills).is_none());
    assert!(!lifecycle.module_stopped(1, input.module, &running));
    assert_kills(&kills, 1);
    assert!(!lifecycle.tick(1, expires_at + 1, revocation, &mut kills));
    assert_kills(&kills, 1);
}

#[test]
fn peer_revocation_tick_rejects_stale_inputs_and_preserves_other_peer() {
    let (mut lifecycle, mut kills) = setup();
    let current = RevocationInput {
        synced_at: Some(NOW - 1),
        ..RevocationInput::default()
    };
    assert!(lifecycle.tick(1, NOW, current.clone(), &mut kills));
    let peer = DeviceId::from_bytes([7; 16]);
    let input = PolicyEvaluationRequest {
        peer_id: Some(peer),
        ..request(&current)
    };
    let other = PolicyEvaluationRequest {
        module: "clipboard",
        peer_id: Some(DeviceId::from_bytes([8; 16])),
        ..input
    };
    let first = lifecycle.module_started(1, &input, &mut kills).unwrap();
    let second = lifecycle.module_started(1, &other, &mut kills).unwrap();
    let (_, snapshot) = lifecycle.evaluate(1, &other).unwrap();
    let revoked = RevocationInput {
        synced_at: Some(NOW),
        revoked_device_keys: vec![peer],
        ..RevocationInput::default()
    };

    assert!(!lifecycle.tick(0, NOW, revoked.clone(), &mut kills));
    assert!(lifecycle.is_current(&snapshot));
    assert_kills(&kills, 0);

    assert!(lifecycle.tick(1, NOW, revoked.clone(), &mut kills));
    assert!(!lifecycle.is_current(&snapshot));
    assert!(lifecycle.evaluate(1, &other).is_none());
    assert!(lifecycle.module_started(1, &input, &mut kills).is_none());
    let revoked_peer = PolicyEvaluationRequest {
        revocation: &revoked,
        ..input
    };
    assert!(lifecycle.evaluate(1, &revoked_peer).is_none());
    assert!(
        lifecycle
            .module_started(1, &revoked_peer, &mut kills)
            .is_none()
    );
    let unaffected = PolicyEvaluationRequest {
        revocation: &revoked,
        ..other
    };
    assert!(lifecycle.evaluate(0, &unaffected).is_none());
    assert!(
        lifecycle
            .module_started(0, &unaffected, &mut kills)
            .is_none()
    );
    let (evaluation, current_snapshot) = lifecycle.evaluate(1, &unaffected).unwrap();
    assert!(evaluation.evaluation.decision.is_allow());
    assert!(lifecycle.is_current(&current_snapshot));
    assert!(!lifecycle.module_stopped(1, input.module, &first));
    assert_kills(&kills, 1);

    assert!(lifecycle.tick(1, NOW, revoked, &mut kills));
    assert!(lifecycle.module_stopped(1, other.module, &second));
    assert_kills(&kills, 1);
}
