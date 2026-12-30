use super::*;

#[test]
fn signed_time_limit_expires_once_at_original_deadline() {
    for (activate_before_start, replace_policy) in [(true, false), (true, true), (false, true)] {
        let (mut lifecycle, mut kills) = setup();
        let revocation = RevocationInput::default();
        let mut input = request(&revocation);
        // The bundle enters stale retention before the execution reaches its limit.
        receive_signed(&mut lifecycle, &mut kills, time_limited(1, NOW + 10));
        if activate_before_start {
            assert!(lifecycle.begin_module_session(1));
        }
        let first = lifecycle.module_started(1, &input, &mut kills).unwrap();
        let clipboard = PolicyEvaluationRequest {
            module: "clipboard.text-image",
            ..input
        };
        let unrelated = lifecycle.module_started(1, &clipboard, &mut kills).unwrap();

        for offset in [1, 10, 11, 20] {
            assert!(lifecycle.tick(1, NOW + offset, revocation.clone(), &mut kills));
            assert_kills(&kills, 0);
        }
        // A replacement with only an unrelated rule removes the original rule
        // from current evaluation, but must leave the captured deadline intact.
        if replace_policy {
            let mut replacement = PolicyBundle::new(
                org_a(),
                *group_a_eng().as_bytes(),
                2,
                NOW,
                NOW + 100,
                org_key_id(&pk_b()),
                ApplyPhase::NextSession,
            );
            replacement.set_module_action(clipboard.module, BundleAction::Allow);
            receive_signed(&mut lifecycle, &mut kills, replacement);
        }

        assert!(lifecycle.tick(1, NOW + 29, revocation.clone(), &mut kills));
        assert_kills(&kills, 0);
        assert!(lifecycle.tick(1, NOW + 30, revocation.clone(), &mut kills));
        assert_kills(&kills, 1);
        assert!(!lifecycle.module_stopped(1, input.module, &first));
        assert!(lifecycle.tick(1, NOW + 30, revocation.clone(), &mut kills));
        assert_kills(&kills, 1);
        assert!(lifecycle.module_stopped(1, clipboard.module, &unrelated));

        receive_signed(&mut lifecycle, &mut kills, time_limited(3, NOW + 100));
        assert!(lifecycle.begin_module_session(1));
        input.now = NOW + 30;
        let second = lifecycle.module_started(1, &input, &mut kills).unwrap();
        assert!(!lifecycle.module_stopped(1, input.module, &first));
        assert!(lifecycle.tick(1, NOW + 59, revocation.clone(), &mut kills));
        assert_kills(&kills, 1);
        assert!(lifecycle.tick(1, NOW + 61, revocation.clone(), &mut kills));
        assert_kills(&kills, 2);
        assert!(!lifecycle.module_stopped(1, input.module, &second));
    }
}

fn time_limited(version: u64, expires: u64) -> PolicyBundle {
    let mut bundle = PolicyBundle::new(
        org_a(),
        *group_a_eng().as_bytes(),
        version,
        NOW,
        expires,
        org_key_id(&pk_b()),
        ApplyPhase::NextSession,
    );
    bundle.set_module_action("terminal", BundleAction::TimeLimited);
    bundle.set_time_limited_secs("terminal", 30);
    bundle
}

fn receive_signed(
    lifecycle: &mut ManagedPolicyLifecycle,
    kills: &mut Kills,
    mut bundle: PolicyBundle,
) {
    bundle.set_signature(fixture_sign(&pk_b(), &bundle.signing_input()));
    assert!(
        lifecycle
            .receive(1, &FixtureCrypto, &bundle.to_cbor(), kills)
            .unwrap()
            .is_accepted()
    );
}
