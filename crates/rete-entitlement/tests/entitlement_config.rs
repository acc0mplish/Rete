//! Shipping entitlement configuration loader tests.

use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};

use rete_entitlement::{
    DEFAULT_TOKEN_FILENAME, ENTITLEMENT_CONFIG_FILENAME, EntitlementConfigLoadError,
    MAX_ENTITLEMENT_CONFIG_BYTES, TokenSigner, load_entitlement_config,
    parse_entitlement_config_json,
};
use rete_module::identity::DeviceId;

static COUNTER: AtomicU64 = AtomicU64::new(0);

struct TempDir(PathBuf);

impl TempDir {
    fn new(name: &str) -> Self {
        let id = COUNTER.fetch_add(1, Ordering::SeqCst);
        let dir = std::env::temp_dir().join(format!(
            "rete-entitlement-config-{}-{name}-{id}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).unwrap();
        Self(dir)
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn issuer_hex() -> (String, String) {
    let signer = TokenSigner::from_seed([0x42; 32]);
    let issuer = signer.trusted_issuer();
    (
        rete_entitlement::hex::encode(issuer.key_id.as_bytes()),
        rete_entitlement::hex::encode(issuer.public_key.as_bytes()),
    )
}

fn config_value() -> serde_json::Value {
    let (key_id, public_key) = issuer_hex();
    serde_json::json!({
        "schema_version": 1,
        "trusted_issuers": [{"key_id": key_id, "public_key": public_key}],
        "organization_id": "aa".repeat(16),
        "device_id": "bb".repeat(16),
        "token_file": "token.cbor",
        "brand_theme": {
            "light": {
                "accent": "#005b9b",
                "background": "#ffffff",
                "foreground": "#0a2038",
                "surface": "#f5faff",
                "on_accent": "#ffffff",
                "danger": "#bd2434"
            },
            "dark": {
                "accent": "#90d9ff",
                "background": "#050f1d",
                "foreground": "#f7fbff",
                "surface": "#132639",
                "on_accent": "#05172a",
                "danger": "#ffb1b7"
            }
        }
    })
}

fn config_json() -> String {
    config_value().to_string()
}

#[test]
fn shipping_config_parses_issuers_ids_token_path_and_brand_theme() {
    let config = parse_entitlement_config_json(config_json().as_bytes()).unwrap();
    assert_eq!(config.trusted_issuers.len(), 1);
    let issuer = &config.trusted_issuers[0];
    assert_eq!(
        rete_entitlement::hex::encode(issuer.key_id.as_bytes()),
        issuer_hex().0
    );
    assert_eq!(
        config.organization_id,
        Some(rete_module::identity::OrgId::from_bytes([0xaa; 16]))
    );
    assert_eq!(config.device_id, Some(DeviceId::from_bytes([0xbb; 16])));
    assert_eq!(config.token_file.as_deref(), Some("token.cbor"));
    let theme = config.brand_theme.as_ref().unwrap();
    assert_eq!(theme.light.accent, "#005b9b");
    assert_eq!(theme.dark.background, "#050f1d");
    let dir = PathBuf::from("/tmp/rete-config");
    assert_eq!(config.resolve_token_file(&dir), dir.join("token.cbor"));
}

#[test]
fn omitted_token_file_defaults_next_to_config_and_absolute_paths_stay_absolute() {
    let mut value = config_value();
    value.as_object_mut().unwrap().remove("token_file");
    let config = parse_entitlement_config_json(value.to_string().as_bytes()).unwrap();
    assert_eq!(ENTITLEMENT_CONFIG_FILENAME, "entitlement.json");
    let dir = PathBuf::from("/tmp/rete-config");
    assert_eq!(
        config.resolve_token_file(&dir),
        dir.join(DEFAULT_TOKEN_FILENAME)
    );

    let mut value = config_value();
    value["token_file"] = serde_json::json!("/var/lib/rete/token.cbor");
    let config = parse_entitlement_config_json(value.to_string().as_bytes()).unwrap();
    assert_eq!(
        config.resolve_token_file(&dir),
        PathBuf::from("/var/lib/rete/token.cbor")
    );
}

#[test]
fn trust_anchor_binding_and_strict_schema_are_enforced() {
    let mut mismatch = config_value();
    mismatch["trusted_issuers"][0]["key_id"] = serde_json::json!("00".repeat(16));
    let error = parse_entitlement_config_json(mismatch.to_string().as_bytes()).unwrap_err();
    assert!(error.to_string().contains("trusted_issuers[0].key_id"));

    let mut unknown = config_value();
    unknown.as_object_mut().unwrap().insert("extra".to_owned(), serde_json::Value::Bool(true));
    assert!(matches!(
        parse_entitlement_config_json(unknown.to_string().as_bytes()).unwrap_err(),
        EntitlementConfigLoadError::Json(_)
    ));
    let mut nested_unknown = config_value();
    nested_unknown["brand_theme"]["light"]
        .as_object_mut()
        .unwrap()
        .insert("hidden".to_owned(), serde_json::json!("#000000"));
    assert!(matches!(
        parse_entitlement_config_json(nested_unknown.to_string().as_bytes()).unwrap_err(),
        EntitlementConfigLoadError::Json(_)
    ));
    let mut wrong_version = config_value();
    wrong_version["schema_version"] = serde_json::json!(2);
    assert!(matches!(
        parse_entitlement_config_json(wrong_version.to_string().as_bytes()).unwrap_err(),
        EntitlementConfigLoadError::InvalidField { .. }
    ));
}

#[test]
fn identifiers_token_path_and_theme_values_are_validated() {
    let cases: Vec<(&str, &str, &str, serde_json::Value)> = vec![
        ("organization_id", "organization_id", "xyz", serde_json::json!("xyz")),
        ("device_id", "device_id", "11", serde_json::json!("11")),
        ("token_file", "token_file", "   ", serde_json::json!("   ")),
    ];
    for (label, field, _needle, value) in cases {
        let mut config = config_value();
        config[field] = value;
        let error = parse_entitlement_config_json(config.to_string().as_bytes()).unwrap_err();
        assert!(
            error.to_string().contains(label),
            "expected {label} error, got {error}"
        );
    }
    let mut bad_theme = config_value();
    bad_theme["brand_theme"]["light"]["accent"] = serde_json::json!("blue");
    let error = parse_entitlement_config_json(bad_theme.to_string().as_bytes()).unwrap_err();
    assert!(
        error.to_string().contains("brand_theme.light.accent"),
        "expected theme accent error, got {error}"
    );

    // Duplicate issuer entries are rejected by key ID.
    let (key_id, public_key) = issuer_hex();
    let duplicate = serde_json::json!({
        "schema_version": 1,
        "trusted_issuers": [
            {"key_id": key_id, "public_key": public_key},
            {"key_id": key_id, "public_key": public_key}
        ]
    })
    .to_string();
    let error = parse_entitlement_config_json(duplicate.as_bytes()).unwrap_err();
    assert!(error.to_string().contains("duplicates"));
}

#[test]
fn loader_reads_regular_bounded_file_and_rejects_oversize_or_directory() {
    let temp = TempDir::new("load");
    let path = temp.0.join("entitlement.json");
    fs::write(&path, config_json()).unwrap();
    let config = load_entitlement_config(&path).unwrap();
    assert_eq!(config.trusted_issuers.len(), 1);

    let oversized = temp.0.join("oversized.json");
    fs::write(&oversized, vec![b' '; (MAX_ENTITLEMENT_CONFIG_BYTES + 1) as usize]).unwrap();
    assert!(matches!(
        load_entitlement_config(&oversized).unwrap_err(),
        EntitlementConfigLoadError::TooLarge
    ));
    assert!(matches!(
        load_entitlement_config(&temp.0).unwrap_err(),
        EntitlementConfigLoadError::Io(_)
    ));
    assert!(matches!(
        load_entitlement_config(&temp.0.join("missing.json")).unwrap_err(),
        EntitlementConfigLoadError::Io(_)
    ));
}

#[test]
fn empty_issuer_list_is_valid_but_untrusted_until_provisioned() {
    let config = parse_entitlement_config_json(
        br#"{"schema_version":1,"trusted_issuers":[]}"#,
    )
    .unwrap();
    assert!(config.trusted_issuers.is_empty());
    assert!(config.organization_id.is_none());
    assert!(config.device_id.is_none());
    assert!(config.token_file.is_none());
    assert!(config.brand_theme.is_none());
}
