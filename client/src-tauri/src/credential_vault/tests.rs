use std::sync::{Arc, Mutex};

use rete_module::decision::{
    Approver, EntitlementState, LayerStatus, PolicyAction, PolicyInput,
};
use rete_module::manifest::{catalog, Role};
use rete_module::reason::ReasonCode;

use super::*;

fn reference(provider: Provider, id: &str) -> VaultReference {
    VaultReference::new(provider, id).expect("valid synthetic reference")
}

fn consumer(id: &str) -> Consumer {
    Consumer::new(id).expect("valid synthetic consumer")
}

fn ready_vault(
    gate: VaultGate,
    provider: &SyntheticProvider,
    consumer: &Consumer,
    reference: &VaultReference,
) -> Vault {
    let mut vault = Vault::new(gate);
    vault.register_provider(Box::new(provider.clone()));
    vault.grant(consumer, reference.clone(), Privileges::READ);
    vault
}

#[test]
fn both_providers_rotate_fresh_secrets_and_audit_never_contains_plaintext() {
    let op_reference = reference(Provider::OnePassword, "op-item-7");
    let bao_reference = reference(Provider::OpenBao, "bao-secret-9");
    let one_password = SyntheticProvider::one_password([op_reference.clone()]);
    let open_bao = SyntheticProvider::open_bao([bao_reference.clone()]);
    let mut vault = Vault::new(VaultGate::local_proof());
    vault.register_provider(Box::new(one_password.clone()));
    vault.register_provider(Box::new(open_bao.clone()));
    let authorized = consumer("consumer-session-1");
    vault.grant(&authorized, op_reference.clone(), Privileges::READ);
    vault.grant(&authorized, bao_reference.clone(), Privileges::READ);

    let mut secrets = Vec::new();
    for (provider, entry, handle) in [
        (Provider::OnePassword, &op_reference, &one_password),
        (Provider::OpenBao, &bao_reference, &open_bao),
    ] {
        let mut previous: Option<Vec<u8>> = None;
        for generation in 1..=2u64 {
            let mut lease = vault
                .request(&authorized, entry)
                .expect("authorized request succeeds");
            assert_eq!(lease.provider(), provider);
            assert_eq!(lease.reference(), entry);
            assert_eq!(lease.generation(), generation);
            let expected = super::provider::synthetic_secret(provider, entry, generation)
                .as_slice()
                .to_vec();
            assert!(
                lease
                    .use_with(&authorized, |bytes| bytes == expected.as_slice())
                    .unwrap()
            );
            let expected_text = String::from_utf8(expected.clone()).unwrap();
            let debug = format!("{lease:?}");
            assert!(!debug.contains("rete-synthetic-secret"));
            assert!(!debug.contains(expected_text.as_str()));
            if let Some(previous) = &previous {
                assert_ne!(previous, &expected, "each request must rotate");
            }
            previous = Some(expected);
            secrets.push(expected_text);
        }
        assert_eq!(handle.rotations(), 2);
    }

    let stranger = consumer("consumer-stranger");
    let error = vault.request(&stranger, &op_reference).unwrap_err();
    assert_eq!(error, VaultError::PrivilegeRequired);
    for secret in &secrets {
        assert!(!format!("{error:?}").contains(secret.as_str()));
        assert!(!error.to_string().contains(secret.as_str()));
        assert!(!error.code().contains(secret.as_str()));
    }

    let audit_json = serde_json::to_string(vault.audit()).unwrap();
    let reference_json = serde_json::to_string(&op_reference).unwrap();
    assert!(!reference_json.contains("rete-synthetic-secret"));
    assert_eq!(serde_json::to_string(&Provider::OpenBao).unwrap(), "\"open_bao\"");
    assert!(!audit_json.contains("rete-synthetic-secret"));
    for record in vault.audit() {
        let debug = format!("{record:?}");
        let line = record.log_line();
        assert!(!debug.contains("rete-synthetic-secret"));
        assert!(!line.contains("rete-synthetic-secret"));
        for secret in &secrets {
            assert!(!debug.contains(secret.as_str()));
            assert!(!line.contains(secret.as_str()));
            assert!(!audit_json.contains(secret.as_str()));
        }
    }

    let mut standalone = SyntheticProvider::one_password([op_reference.clone()]);
    let fetched = standalone.fetch(&op_reference).unwrap();
    let fetched_debug = format!("{fetched:?}");
    assert!(!fetched_debug.contains("rete-synthetic-secret"));
    drop(fetched);
}

#[test]
fn missing_privilege_and_provider_unavailability_refuse_without_plaintext_fallback() {
    let op_reference = reference(Provider::OnePassword, "op-rotation-item");
    let one_password = SyntheticProvider::one_password([op_reference.clone()]);
    let authorized = consumer("consumer-rotate");
    let mut vault = Vault::new(VaultGate::local_proof());
    vault.register_provider(Box::new(one_password.clone()));
    vault.grant(&authorized, op_reference.clone(), Privileges::READ);

    let stranger = consumer("consumer-no-grant");
    assert_eq!(
        vault.request(&stranger, &op_reference).err(),
        Some(VaultError::PrivilegeRequired)
    );
    let no_privileges = consumer("consumer-none");
    vault.grant(&no_privileges, op_reference.clone(), Privileges::NONE);
    assert_eq!(
        vault.request(&no_privileges, &op_reference).err(),
        Some(VaultError::PrivilegeRequired)
    );
    assert_eq!(one_password.rotations(), 0);

    let mut first = vault
        .request(&authorized, &op_reference)
        .expect("authorized request succeeds");
    assert_eq!(first.generation(), 1);
    let first_secret = super::provider::synthetic_secret(
        Provider::OnePassword,
        &op_reference,
        1,
    )
    .as_slice()
    .to_vec();
    assert!(
        first
            .use_with(&authorized, |bytes| bytes == first_secret.as_slice())
            .unwrap()
    );
    drop(first);

    one_password.offline();
    assert_eq!(
        vault.request(&authorized, &op_reference).err(),
        Some(VaultError::ProviderUnavailable(Provider::OnePassword))
    );
    assert_eq!(one_password.rotations(), 1);

    one_password.online();
    let mut second = vault
        .request(&authorized, &op_reference)
        .expect("authorized request succeeds after availability returns");
    assert_eq!(second.generation(), 2);
    let second_secret = super::provider::synthetic_secret(
        Provider::OnePassword,
        &op_reference,
        2,
    )
    .as_slice()
    .to_vec();
    assert_ne!(first_secret, second_secret);
    assert!(
        second
            .use_with(&authorized, |bytes| bytes == second_secret.as_slice())
            .unwrap()
    );
    drop(second);

    let unregistered = reference(Provider::OpenBao, "bao-without-provider");
    vault.grant(&authorized, unregistered.clone(), Privileges::READ);
    assert_eq!(
        vault.request(&authorized, &unregistered).err(),
        Some(VaultError::ProviderUnavailable(Provider::OpenBao))
    );
    assert_eq!(one_password.rotations(), 2);

    let unknown = reference(Provider::OnePassword, "op-not-present");
    vault.grant(&authorized, unknown.clone(), Privileges::READ);
    assert_eq!(
        vault.request(&authorized, &unknown).err(),
        Some(VaultError::CredentialNotFound)
    );
    assert_eq!(one_password.rotations(), 2);

    vault.revoke(&authorized, &op_reference);
    assert_eq!(
        vault.request(&authorized, &op_reference).err(),
        Some(VaultError::PrivilegeRequired)
    );
    assert_eq!(one_password.rotations(), 2);

    let mut direct = one_password.clone();
    let other_reference = reference(Provider::OpenBao, "bao-wrong-provider");
    assert_eq!(
        direct.fetch(&other_reference).unwrap_err(),
        ProviderFailure::WrongProvider
    );
    assert_eq!(one_password.rotations(), 2);

    let audit_json = serde_json::to_string(vault.audit()).unwrap();
    let first_text = String::from_utf8(first_secret).unwrap();
    let second_text = String::from_utf8(second_secret).unwrap();
    assert!(!audit_json.contains(first_text.as_str()));
    assert!(!audit_json.contains(second_text.as_str()));
    assert!(!audit_json.contains("rete-synthetic-secret"));
    for record in vault.audit() {
        let line = record.log_line();
        assert!(!line.contains(first_text.as_str()));
        assert!(!line.contains(second_text.as_str()));
        assert!(!line.contains("rete-synthetic-secret"));
    }
}

#[test]
fn typed_references_and_consumers_are_validated_and_secret_free() {
    assert_eq!(
        VaultReference::new(Provider::OnePassword, "").unwrap_err(),
        IdentifierError::Empty
    );
    let longest = "a".repeat(MAX_IDENTIFIER_BYTES);
    assert!(VaultReference::new(Provider::OpenBao, longest.as_str()).is_ok());
    let too_long = "a".repeat(MAX_IDENTIFIER_BYTES + 1);
    assert_eq!(
        VaultReference::new(Provider::OpenBao, too_long.as_str()).unwrap_err(),
        IdentifierError::TooLong
    );
    assert_eq!(
        VaultReference::new(Provider::OpenBao, "-leading").unwrap_err(),
        IdentifierError::InvalidStart
    );
    assert_eq!(
        VaultReference::new(Provider::OnePassword, "has space").unwrap_err(),
        IdentifierError::InvalidCharacter
    );
    assert_eq!(
        VaultReference::new(Provider::OnePassword, "line\nbreak").unwrap_err(),
        IdentifierError::InvalidCharacter
    );
    assert_eq!(
        VaultReference::new(Provider::OpenBao, "path/traversal").unwrap_err(),
        IdentifierError::InvalidCharacter
    );
    assert!(VaultReference::new(Provider::OnePassword, "item_1.a-b").is_ok());
    assert_eq!(
        Consumer::new("bad consumer").unwrap_err(),
        IdentifierError::InvalidCharacter
    );

    let entry = reference(Provider::OnePassword, "item_1.a-b");
    assert_eq!(entry.provider(), Provider::OnePassword);
    assert_eq!(entry.id(), "item_1.a-b");
    let serialized = serde_json::to_string(&entry).unwrap();
    assert!(serialized.contains("one_password"));
    assert!(serialized.contains("item_1.a-b"));
    assert!(!serialized.contains("secret"));
}

#[test]
fn five_layer_gate_uses_core_identity_and_defaults_off() {
    let specs = catalog::module_specs();
    assert_eq!(specs.len(), 61);
    assert!(specs.iter().all(|spec| !spec.id.contains("vault")));
    let identity = catalog::module_spec("core.identity").expect("core.identity catalog entry");
    assert!(identity.roles.contains(&Role::Host));
    assert!(identity.roles.contains(&Role::Controller));
    assert!(identity.roles.contains(&Role::Agent));
    assert_eq!(catalog::default_enabled("core.identity"), Some(true));
    assert_eq!(catalog::entitlement("core.identity"), None);
    assert_eq!(catalog::module_spec("credential.vault"), None);

    let entry = reference(Provider::OnePassword, "identity-item");
    let one_password = SyntheticProvider::one_password([entry.clone()]);
    let authorized = consumer("consumer-gate");

    let mut default_vault =
        ready_vault(VaultGate::default(), &one_password, &authorized, &entry);
    assert_eq!(
        default_vault.request(&authorized, &entry).err(),
        Some(VaultError::ModuleDenied(ReasonCode::DisabledLocal))
    );
    let mut compile_out =
        ready_vault(VaultGate::compile_out(), &one_password, &authorized, &entry);
    assert_eq!(
        compile_out.request(&authorized, &entry).err(),
        Some(VaultError::ModuleDenied(ReasonCode::NotIncluded))
    );
    let denied_gate = VaultGate {
        policy: PolicyInput {
            local: PolicyAction::Deny,
            ..PolicyInput::default()
        },
        ..VaultGate::local_proof()
    };
    let mut policy_denied =
        ready_vault(denied_gate, &one_password, &authorized, &entry);
    assert_eq!(
        policy_denied.request(&authorized, &entry).err(),
        Some(VaultError::ModuleDenied(ReasonCode::PolicyDenied))
    );
    let pending_gate = VaultGate {
        policy: PolicyInput {
            local: PolicyAction::ApprovalRequired {
                approver: Approver::HostUser,
                expires_at: 1_030,
            },
            ..PolicyInput::default()
        },
        ..VaultGate::local_proof()
    };
    let mut pending = ready_vault(pending_gate, &one_password, &authorized, &entry);
    assert_eq!(
        pending.request(&authorized, &entry).err(),
        Some(VaultError::ApprovalPending)
    );
    let peer_gate = VaultGate {
        peer_supported: false,
        ..VaultGate::local_proof()
    };
    let mut peer_denied = ready_vault(peer_gate, &one_password, &authorized, &entry);
    assert_eq!(
        peer_denied.request(&authorized, &entry).err(),
        Some(VaultError::ModuleDenied(ReasonCode::PeerUnsupported))
    );
    let invalid_gate = VaultGate {
        policy: PolicyInput {
            local: PolicyAction::ReadOnly,
            ..PolicyInput::default()
        },
        ..VaultGate::local_proof()
    };
    let mut invalid = ready_vault(invalid_gate, &one_password, &authorized, &entry);
    assert_eq!(
        invalid.request(&authorized, &entry).err(),
        Some(VaultError::GateInvalid)
    );
    assert_eq!(one_password.rotations(), 0);

    let default_evaluation = VaultGate::default().evaluate().unwrap();
    assert_eq!(default_evaluation.layers.compile, LayerStatus::allow());
    assert_eq!(
        default_evaluation.layers.runtime,
        LayerStatus::Deny {
            reason: ReasonCode::DisabledLocal
        }
    );
    assert_eq!(default_evaluation.layers.entitlement, LayerStatus::allow());
    assert_eq!(default_evaluation.layers.capability, LayerStatus::allow());
    assert_eq!(
        VaultGate::compile_out().evaluate().unwrap().layers.compile,
        LayerStatus::Deny {
            reason: ReasonCode::NotIncluded
        }
    );
    for state in [EntitlementState::Absent, EntitlementState::Expired] {
        let evaluation = VaultGate {
            entitlement: state,
            ..VaultGate::local_proof()
        }
        .evaluate()
        .unwrap();
        assert!(
            evaluation.decision.is_allow(),
            "core.identity carries no product entitlement grant"
        );
        assert_eq!(evaluation.layers.entitlement, LayerStatus::allow());
    }
}

#[test]
fn ephemeral_credentials_zeroize_on_drop_and_bind_to_consumer() {
    let entry = reference(Provider::OpenBao, "bao-drop-item");
    let open_bao = SyntheticProvider::open_bao([entry.clone()]);
    let mut vault = Vault::new(VaultGate::local_proof());
    vault.register_provider(Box::new(open_bao.clone()));
    let authorized = consumer("consumer-drop");
    vault.grant(&authorized, entry.clone(), Privileges::READ);

    let expected = super::provider::synthetic_secret(Provider::OpenBao, &entry, 1)
        .as_slice()
        .to_vec();
    let probe = Arc::new(Mutex::new(None));
    let mut lease = vault.request(&authorized, &entry).unwrap();
    lease.observe_drop(probe.clone());
    assert!(
        lease
            .use_with(&authorized, |bytes| bytes == expected.as_slice())
            .unwrap()
    );
    let observed = probe
        .lock()
        .unwrap()
        .take()
        .expect("consumption must zeroize");
    assert_eq!(observed.len(), expected.len());
    assert!(observed.iter().all(|byte| *byte == 0));

    // The lease is one-shot: consuming it again fails closed.
    assert_eq!(
        lease
            .use_with(&authorized, |bytes| bytes.iter().any(|byte| *byte != 0))
            .err(),
        Some(VaultError::CredentialConsumed)
    );

    // A wrong consumer rejects and zeroizes without revealing bytes.
    let other = consumer("consumer-other");
    let probe = Arc::new(Mutex::new(None));
    let mut wrong = vault.request(&authorized, &entry).unwrap();
    wrong.observe_drop(probe.clone());
    assert_eq!(
        wrong
            .use_with(&other, |_| panic!("callback must not run on rejection"))
            .err(),
        Some(VaultError::PrivilegeRequired)
    );
    let observed = probe
        .lock()
        .unwrap()
        .take()
        .expect("rejection must zeroize");
    assert_eq!(observed.len(), expected.len());
    assert!(observed.iter().all(|byte| *byte == 0));
    assert_eq!(
        wrong
            .use_with(&authorized, |_| panic!("callback must not run once consumed"))
            .err(),
        Some(VaultError::CredentialConsumed)
    );

    // Dropping an unused lease zeroizes its buffer.
    let probe = Arc::new(Mutex::new(None));
    let mut unused = vault.request(&authorized, &entry).unwrap();
    unused.observe_drop(probe.clone());
    drop(unused);
    let observed = probe
        .lock()
        .unwrap()
        .take()
        .expect("drop observer must run");
    assert_eq!(observed.len(), expected.len());
    assert!(observed.iter().all(|byte| *byte == 0));
    assert_eq!(open_bao.rotations(), 3);
}

#[test]
fn lease_fails_closed_on_stale_grant_and_gate_changes() {
    let entry = reference(Provider::OnePassword, "op-stale-item");
    let one_password = SyntheticProvider::one_password([entry.clone()]);
    let authorized = consumer("consumer-stale");
    let mut vault = ready_vault(
        VaultGate::local_proof(),
        &one_password,
        &authorized,
        &entry,
    );

    let probe = Arc::new(Mutex::new(None));
    let mut revoked = vault.request(&authorized, &entry).unwrap();
    revoked.observe_drop(probe.clone());
    vault.revoke(&authorized, &entry);
    assert_eq!(
        revoked
            .use_with(&authorized, |_| panic!("callback must not run on revocation"))
            .err(),
        Some(VaultError::PrivilegeRequired)
    );
    let observed = probe
        .lock()
        .unwrap()
        .take()
        .expect("stale rejection must zeroize");
    assert!(observed.iter().all(|byte| *byte == 0));
    assert_eq!(
        revoked
            .use_with(&authorized, |_| panic!("callback must not run once consumed"))
            .err(),
        Some(VaultError::CredentialConsumed)
    );

    // Regranting the same consumer and reference issues a new grant id, so a
    // lease obtained before the regrant is stale.
    vault.grant(&authorized, entry.clone(), Privileges::READ);
    let probe = Arc::new(Mutex::new(None));
    let mut stale = vault.request(&authorized, &entry).unwrap();
    stale.observe_drop(probe.clone());
    vault.grant(&authorized, entry.clone(), Privileges::READ);
    assert_eq!(
        stale
            .use_with(&authorized, |_| panic!("callback must not run on regrant"))
            .err(),
        Some(VaultError::PrivilegeRequired)
    );
    let observed = probe
        .lock()
        .unwrap()
        .take()
        .expect("regrant rejection must zeroize");
    assert!(observed.iter().all(|byte| *byte == 0));

    // Revoking and regranting also invalidates an earlier lease.
    let mut revoked_regrant = vault.request(&authorized, &entry).unwrap();
    vault.revoke(&authorized, &entry);
    vault.grant(&authorized, entry.clone(), Privileges::READ);
    assert_eq!(
        revoked_regrant
            .use_with(&authorized, |_| panic!("callback must not run after regrant"))
            .err(),
        Some(VaultError::PrivilegeRequired)
    );

    // A gate change that denies consumption fails closed and zeroizes.
    let probe = Arc::new(Mutex::new(None));
    let mut gated = vault.request(&authorized, &entry).unwrap();
    gated.observe_drop(probe.clone());
    vault.set_gate(VaultGate::default());
    assert_eq!(
        gated
            .use_with(&authorized, |_| panic!("callback must not run after gate change"))
            .err(),
        Some(VaultError::ModuleDenied(ReasonCode::DisabledLocal))
    );
    let observed = probe
        .lock()
        .unwrap()
        .take()
        .expect("gate rejection must zeroize");
    assert!(observed.iter().all(|byte| *byte == 0));

    // Even a gate change to another allowing gate invalidates old leases.
    vault.set_gate(VaultGate::local_proof());
    let mut gated_allowed = vault.request(&authorized, &entry).unwrap();
    vault.set_gate(VaultGate {
        entitlement: EntitlementState::Expired,
        ..VaultGate::local_proof()
    });
    assert_eq!(
        gated_allowed
            .use_with(&authorized, |_| panic!("callback must not run under invalid gate"))
            .err(),
        Some(VaultError::GateInvalid)
    );

    // A fresh lease under the new gate and grant still works.
    let mut fresh = vault.request(&authorized, &entry).unwrap();
    let expected = super::provider::synthetic_secret(
        Provider::OnePassword,
        &entry,
        fresh.generation(),
    )
    .as_slice()
    .to_vec();
    assert!(
        fresh
            .use_with(&authorized, |bytes| bytes == expected.as_slice())
            .unwrap()
    );
}

#[test]
fn lease_fails_closed_after_owning_vault_is_dropped() {
    let entry = reference(Provider::OnePassword, "op-orphan-item");
    let one_password = SyntheticProvider::one_password([entry.clone()]);
    let authorized = consumer("consumer-orphan");
    let mut vault = ready_vault(
        VaultGate::local_proof(),
        &one_password,
        &authorized,
        &entry,
    );
    let expected = super::provider::synthetic_secret(Provider::OnePassword, &entry, 1)
        .as_slice()
        .to_vec();
    let probe = Arc::new(Mutex::new(None));
    let mut orphaned = vault.request(&authorized, &entry).unwrap();
    orphaned.observe_drop(probe.clone());
    drop(vault);

    assert_eq!(
        orphaned
            .use_with(&authorized, |_| panic!("callback must not run after vault drop"))
            .err(),
        Some(VaultError::PrivilegeRequired)
    );
    let observed = probe
        .lock()
        .unwrap()
        .take()
        .expect("owner-gone rejection must zeroize");
    assert_eq!(observed.len(), expected.len());
    assert!(observed.iter().all(|byte| *byte == 0));
    assert_eq!(
        orphaned
            .use_with(&authorized, |_| panic!("callback must not run once consumed"))
            .err(),
        Some(VaultError::CredentialConsumed)
    );
}

#[test]
fn replacing_provider_invalidates_only_its_leases_until_regranted() {
    let op_entry = reference(Provider::OnePassword, "op-replaced-item");
    let bao_entry = reference(Provider::OpenBao, "bao-untouched-item");
    let original_op = SyntheticProvider::one_password([op_entry.clone()]);
    let replacement_op = SyntheticProvider::one_password([op_entry.clone()]);
    let open_bao = SyntheticProvider::open_bao([bao_entry.clone()]);
    let mut vault = Vault::new(VaultGate::local_proof());
    vault.register_provider(Box::new(original_op.clone()));
    vault.register_provider(Box::new(open_bao.clone()));
    let authorized = consumer("consumer-replace");
    vault.grant(&authorized, op_entry.clone(), Privileges::READ);
    vault.grant(&authorized, bao_entry.clone(), Privileges::READ);

    let op_expected = super::provider::synthetic_secret(Provider::OnePassword, &op_entry, 1)
        .as_slice()
        .to_vec();
    let bao_expected = super::provider::synthetic_secret(Provider::OpenBao, &bao_entry, 1)
        .as_slice()
        .to_vec();
    let probe = Arc::new(Mutex::new(None));
    let mut op_lease = vault.request(&authorized, &op_entry).unwrap();
    op_lease.observe_drop(probe.clone());
    let mut bao_lease = vault.request(&authorized, &bao_entry).unwrap();

    vault.register_provider(Box::new(replacement_op.clone()));

    // The lease issued by the replaced provider is stale, spent and wiped.
    assert_eq!(
        op_lease
            .use_with(&authorized, |_| panic!("callback must not run on replaced provider"))
            .err(),
        Some(VaultError::PrivilegeRequired)
    );
    let observed = probe
        .lock()
        .unwrap()
        .take()
        .expect("provider replacement rejection must zeroize");
    assert_eq!(observed.len(), op_expected.len());
    assert!(observed.iter().all(|byte| *byte == 0));
    assert_eq!(
        op_lease
            .use_with(&authorized, |_| panic!("callback must not run once consumed"))
            .err(),
        Some(VaultError::CredentialConsumed)
    );

    // The grant for the replaced provider is revoked until regranted.
    assert_eq!(
        vault.request(&authorized, &op_entry).err(),
        Some(VaultError::PrivilegeRequired)
    );
    assert_eq!(original_op.rotations(), 1);
    assert_eq!(replacement_op.rotations(), 0);

    // The unrelated provider's lease and grant remain usable.
    assert!(
        bao_lease
            .use_with(&authorized, |bytes| bytes == bao_expected.as_slice())
            .unwrap()
    );
    let next_bao_expected = super::provider::synthetic_secret(Provider::OpenBao, &bao_entry, 2)
        .as_slice()
        .to_vec();
    let mut next_bao = vault.request(&authorized, &bao_entry).unwrap();
    assert_eq!(next_bao.generation(), 2);
    assert!(
        next_bao
            .use_with(&authorized, |bytes| bytes == next_bao_expected.as_slice())
            .unwrap()
    );

    // A fresh regrant succeeds against the replacement provider.
    vault.grant(&authorized, op_entry.clone(), Privileges::READ);
    let mut fresh = vault
        .request(&authorized, &op_entry)
        .expect("regranted request succeeds against replacement provider");
    assert_eq!(fresh.generation(), 1);
    let fresh_expected = super::provider::synthetic_secret(Provider::OnePassword, &op_entry, 1)
        .as_slice()
        .to_vec();
    assert!(
        fresh
            .use_with(&authorized, |bytes| bytes == fresh_expected.as_slice())
            .unwrap()
    );
    assert_eq!(replacement_op.rotations(), 1);
    assert_eq!(original_op.rotations(), 1);
    assert_eq!(open_bao.rotations(), 2);
}
