#![cfg(all(
    target_os = "macos",
    feature = "vault-bitwarden",
    any(feature = "profile-full", feature = "profile-controller"),
    not(feature = "profile-agent")
))]

use std::cell::Cell;

use rete_lib::credential_vault::{
    BitwardenBinding, Consumer, Provider, Vault, VaultAuditOutcome, VaultError, VaultGate,
};
use rete_module::reason::ReasonCode;

const ITEM_ID: &str = "12345678-1234-4123-8123-123456789abc";

fn binding() -> BitwardenBinding {
    BitwardenBinding::new(ITEM_ID).expect("valid synthetic canonical UUID item id")
}

fn synthetic_consumer() -> Consumer {
    Consumer::new("synthetic-bw-consumer").expect("valid synthetic consumer")
}

#[test]
fn item_id_is_strict_canonical_uuid_and_builds_bitwarden_reference() {
    let binding = binding();
    assert_eq!(binding.reference().provider(), Provider::Bitwarden);
    assert_eq!(binding.reference().id(), ITEM_ID);

    let other = "00000000-0000-4000-8000-000000000000";
    let accepted = BitwardenBinding::new(other).expect("canonical lowercase UUID accepted");
    assert_eq!(accepted.reference().provider(), Provider::Bitwarden);
    assert_eq!(accepted.reference().id(), other);

    let malformed = vec![
        String::new(),
        "12345678-1234-4123-8123-123456789ab".to_string(),
        "12345678-1234-4123-8123-123456789abcd".to_string(),
        "12345678123441238123123456789abc".to_string(),
        "12345678-1234-4123-8123-123456789abg".to_string(),
        "12345678-1234-4123-8123-123456789abC".to_string(),
        "12345678-1234-4123-8123-123456789ABC".to_string(),
        "1234-5678-1234-4123-8123-123456789abc".to_string(),
        "{12345678-1234-4123-8123-123456789abc}".to_string(),
        "urn:uuid:12345678-1234-4123-8123-123456789abc".to_string(),
        format!("{ITEM_ID} "),
        format!("{ITEM_ID}\n"),
        format!(" {ITEM_ID}"),
        format!("{ITEM_ID}-"),
        ITEM_ID.replace('-', "_"),
        ITEM_ID.replace('-', "/"),
    ];
    for bad in malformed {
        assert!(
            BitwardenBinding::new(&bad).is_err(),
            "item id accepted malformed input: {bad:?}"
        );
    }
}

#[test]
fn disabled_gate_refuses_without_consulting_consumer_or_cli() {
    let consumer = synthetic_consumer();
    let mut binding = binding();
    let mut vault = Vault::new(VaultGate::default());
    binding.install(&mut vault);

    let calls = Cell::new(0);
    let error = binding
        .use_once(&mut vault, &consumer, |_| {
            calls.set(calls.get() + 1);
            true
        })
        .unwrap_err();
    assert_eq!(error, VaultError::ModuleDenied(ReasonCode::DisabledLocal));
    assert_eq!(calls.get(), 0);
    assert_eq!(vault.audit().len(), 1);

    // A refused use never self-grants a second attempt.
    let error = binding
        .use_once(&mut vault, &consumer, |_| true)
        .unwrap_err();
    assert_eq!(error, VaultError::ModuleDenied(ReasonCode::DisabledLocal));
    assert_eq!(calls.get(), 0);
    assert_eq!(vault.audit().len(), 2);
    assert_eq!(vault.audit()[0].provider, Provider::Bitwarden);
}

#[test]
fn missing_grant_refuses_before_provider_and_redacts_audit_and_errors() {
    let consumer = synthetic_consumer();
    let mut binding = binding();
    let mut vault = Vault::new(VaultGate {
        runtime_enabled: true,
        ..Default::default()
    });
    binding.install(&mut vault);

    let calls = Cell::new(0);
    let error = binding
        .use_once(&mut vault, &consumer, |_| {
            calls.set(calls.get() + 1);
            true
        })
        .unwrap_err();
    assert_eq!(error, VaultError::PrivilegeRequired);
    assert_eq!(calls.get(), 0);
    assert_eq!(vault.audit().len(), 1);

    let record = &vault.audit()[0];
    assert_eq!(record.provider, Provider::Bitwarden);
    assert_eq!(
        record.outcome,
        VaultAuditOutcome::Refused {
            reason: "privilege_required"
        }
    );

    let serialized = serde_json::to_string(record).expect("audit record serializes");
    let parsed: serde_json::Value = serde_json::from_str(&serialized).expect("valid json");
    assert_eq!(parsed["provider"], "bitwarden");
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
        format!("{error:?}"),
        error.to_string(),
        error.code().to_string(),
        error.public_reason().to_string(),
    ] {
        assert!(!text.contains(reference_id));
        assert!(!text.contains(consumer_id));
    }
}

#[test]
fn reference_serialization_and_debug_redact_item_id() {
    let binding = binding();
    let reference = binding.reference();
    assert_eq!(reference.provider(), Provider::Bitwarden);
    assert_eq!(reference.provider().as_str(), "bitwarden");

    let serialized = serde_json::to_value(reference).expect("reference serializes");
    assert_eq!(serialized["provider"], "bitwarden");
    assert_eq!(serialized["id"], ITEM_ID);

    let debug = format!("{binding:?}");
    assert!(!debug.contains(ITEM_ID));
    assert!(debug.to_ascii_lowercase().contains("bitwarden"));
    assert!(debug.contains("redacted"));
}
