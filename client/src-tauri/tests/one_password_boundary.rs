#![cfg(all(
    target_os = "macos",
    feature = "vault-one-password",
    any(feature = "profile-full", feature = "profile-controller"),
    not(feature = "profile-agent")
))]

use std::cell::Cell;

use rete_lib::credential_vault::{
    Consumer, OnePasswordBinding, Privileges, Provider, Vault, VaultAuditOutcome, VaultError,
    VaultGate,
};
use rete_module::decision::{Approver, PolicyAction, PolicyInput};
use rete_module::reason::ReasonCode;

fn binding() -> OnePasswordBinding {
    OnePasswordBinding::new("abcdefghijklmnopqrstuvwxyz", "234567234567234567234567ab")
        .expect("valid synthetic 1Password identifiers")
}

fn installed_vault(binding: &mut OnePasswordBinding, gate: VaultGate) -> Vault {
    let mut vault = Vault::new(gate);
    binding.install(&mut vault);
    vault
}

// Grants without installing a provider: every test using this helper is
// refused at the gate before the provider is ever consulted.
fn granted_vault(binding: &OnePasswordBinding, gate: VaultGate, consumer: &Consumer) -> Vault {
    let mut vault = Vault::new(gate);
    vault.grant(consumer, binding.reference().clone(), Privileges::READ);
    vault
}

fn synthetic_consumer() -> Consumer {
    Consumer::new("synthetic-op-consumer").expect("valid synthetic consumer")
}

#[test]
fn identifiers_are_strict_lowercase_base32_and_build_synthetic_reference() {
    let valid_vault = "abcdefghijklmnopqrstuvwxyz".to_string();
    let valid_item = format!("{}ab", "234567".repeat(4));
    assert_eq!(valid_vault.len(), 26);
    assert_eq!(valid_item.len(), 26);

    let binding = OnePasswordBinding::new(&valid_vault, &valid_item)
        .expect("26 lowercase base32 characters are accepted");
    assert_eq!(binding.reference().provider(), Provider::OnePassword);
    assert!(!binding.reference().id().is_empty());

    let mut malformed = vec![
        String::new(),
        "a".repeat(25),
        "a".repeat(27),
        "A".repeat(26),
        "MixedCaseabcdefghijklmnopq".to_string(),
        "a".repeat(25) + " ",
        "a".repeat(25) + "-",
        "a".repeat(25) + "_",
        "a".repeat(25) + "/",
        "a".repeat(25) + "=",
        "a".repeat(25) + "\n",
        "a".repeat(25) + "!",
        "a".repeat(25) + "\u{e9}",
    ];
    for digit in ['0', '1', '8', '9'] {
        malformed.push(digit.to_string().repeat(26));
    }

    for bad in malformed {
        assert!(
            OnePasswordBinding::new(&bad, &valid_item).is_err(),
            "vault id accepted malformed input: {bad:?}"
        );
        assert!(
            OnePasswordBinding::new(&valid_vault, &bad).is_err(),
            "item id accepted malformed input: {bad:?}"
        );
    }
}

#[test]
fn disabled_gate_and_missing_grant_refuse_with_installed_provider_without_running_consumer() {
    let consumer = synthetic_consumer();
    let mut binding = binding();

    // Default VaultGate is runtime-disabled. The provider is installed, but a
    // refusal must happen before any provider operation or consumer closure.
    let mut disabled = installed_vault(&mut binding, VaultGate::default());
    let disabled_calls = Cell::new(0);
    let disabled_error = binding
        .use_once(&mut disabled, &consumer, |_| {
            disabled_calls.set(disabled_calls.get() + 1);
            true
        })
        .unwrap_err();
    assert_eq!(
        disabled_error,
        VaultError::ModuleDenied(ReasonCode::DisabledLocal)
    );
    assert_eq!(disabled_calls.get(), 0);
    assert_eq!(disabled.audit().len(), 1);

    // Runtime-enabled gate allows core.identity, but this consumer has no
    // grant. The provider is installed and verified to be never invoked.
    let mut missing_grant = installed_vault(
        &mut binding,
        VaultGate {
            runtime_enabled: true,
            ..Default::default()
        },
    );
    let missing_calls = Cell::new(0);
    let missing_error = binding
        .use_once(&mut missing_grant, &consumer, |_| {
            missing_calls.set(missing_calls.get() + 1);
            true
        })
        .unwrap_err();
    assert_eq!(missing_error, VaultError::PrivilegeRequired);
    assert_eq!(missing_calls.get(), 0);
    assert_eq!(missing_grant.audit().len(), 1);

    // Denied audit for the missing grant is redacted and fixed-reason only.
    let record = &missing_grant.audit()[0];
    assert_eq!(record.provider, Provider::OnePassword);
    assert_eq!(
        record.outcome,
        VaultAuditOutcome::Refused {
            reason: "privilege_required"
        }
    );
    let serialized = serde_json::to_string(record).expect("audit record serializes");
    let parsed: serde_json::Value = serde_json::from_str(&serialized).expect("valid json");
    assert_eq!(parsed["reference"], "redacted");
    assert_eq!(parsed["consumer"], "redacted");
    assert_eq!(parsed["outcome"]["outcome"], "refused");
    assert_eq!(parsed["outcome"]["reason"], "privilege_required");
    let debug = format!("{record:?}");
    let line = record.log_line();
    let reference_id = binding.reference().id();
    let consumer_id = consumer.id().as_str();
    for text in [serialized.as_str(), debug.as_str(), line.as_str()] {
        assert!(!text.contains(reference_id));
        assert!(!text.contains(consumer_id));
    }
    assert!(line.contains("refused reason=privilege_required"));
    for text in [
        format!("{missing_error:?}"),
        missing_error.to_string(),
        missing_error.code().to_string(),
        missing_error.public_reason().to_string(),
    ] {
        assert!(!text.contains(reference_id));
        assert!(!text.contains(consumer_id));
    }
}

#[test]
fn five_layer_gate_denials_fail_closed_before_consumer_runs() {
    let consumer = synthetic_consumer();
    let cases = [
        (
            VaultGate::default(),
            VaultError::ModuleDenied(ReasonCode::DisabledLocal),
        ),
        (
            VaultGate {
                included: false,
                runtime_enabled: true,
                ..Default::default()
            },
            VaultError::ModuleDenied(ReasonCode::NotIncluded),
        ),
        (
            VaultGate {
                policy: PolicyInput {
                    local: PolicyAction::Deny,
                    ..PolicyInput::default()
                },
                ..VaultGate {
                    runtime_enabled: true,
                    ..Default::default()
                }
            },
            VaultError::ModuleDenied(ReasonCode::PolicyDenied),
        ),
        (
            VaultGate {
                policy: PolicyInput {
                    local: PolicyAction::ApprovalRequired {
                        approver: Approver::HostUser,
                        expires_at: 1_030,
                    },
                    ..PolicyInput::default()
                },
                ..VaultGate {
                    runtime_enabled: true,
                    ..Default::default()
                }
            },
            VaultError::ApprovalPending,
        ),
        (
            VaultGate {
                peer_supported: false,
                ..VaultGate {
                    runtime_enabled: true,
                    ..Default::default()
                }
            },
            VaultError::ModuleDenied(ReasonCode::PeerUnsupported),
        ),
        (
            VaultGate {
                policy: PolicyInput {
                    local: PolicyAction::ReadOnly,
                    ..PolicyInput::default()
                },
                ..VaultGate {
                    runtime_enabled: true,
                    ..Default::default()
                }
            },
            VaultError::GateInvalid,
        ),
    ];

    for (gate, expected) in cases {
        let binding = binding();
        let mut vault = granted_vault(&binding, gate, &consumer);
        let calls = Cell::new(0);
        let error = binding
            .use_once(&mut vault, &consumer, |_| {
                calls.set(calls.get() + 1);
                true
            })
            .unwrap_err();
        assert_eq!(error, expected);
        assert_eq!(calls.get(), 0);
        assert_eq!(vault.audit().len(), 1);
    }
}
