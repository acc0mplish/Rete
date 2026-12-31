//! Pure snapshot and strict-request tests for the desktop settings store.

use serde_json::json;

use super::store_file::{Entry, OFF, State, compiled_providers};
use super::{Binding, ERR_INVALID, apply, snapshot};

fn entry(server: &str, code: &str, provider: &str) -> Entry {
    Entry {
        server: server.to_owned(),
        code: code.to_owned(),
        binding: Binding {
            provider: provider.to_owned(),
            vault_id: Some("synthetic-vault-fixture".to_owned()),
            item_id: "synthetic-item-fixture".to_owned(),
        },
    }
}

#[test]
fn snapshot_redacts_ids_and_sorts_bindings() {
    let providers = compiled_providers();
    let selected = providers.first().copied().unwrap_or(OFF);
    let provider = providers.first().copied().unwrap_or("synthetic-unknown");
    let state = State {
        selected: selected.to_owned(),
        entries: vec![
            entry("z.example", "222222", provider),
            entry("a.example", "333333", provider),
            entry("a.example", "111111", provider),
            entry("m.example", "444444", "synthetic-unknown"),
        ],
    };
    let value = snapshot(&state);
    let object = value.as_object().expect("snapshot object");
    assert_eq!(object.len(), 4);
    assert_eq!(object["selected"], json!(selected));
    assert_eq!(object["providers"], json!(providers));
    assert!(object["blocked"].is_array());
    let text = value.to_string();
    assert!(!text.contains("synthetic-vault-fixture"));
    assert!(!text.contains("synthetic-item-fixture"));
    let bindings = object["bindings"].as_array().expect("bindings array");
    let expected = if providers.is_empty() { 0 } else { 3 };
    assert_eq!(bindings.len(), expected);
    for binding in bindings {
        let fields = binding.as_object().expect("binding object");
        assert_eq!(fields.len(), 3);
        assert!(fields.contains_key("server"));
        assert!(fields.contains_key("code"));
        assert!(fields.contains_key("provider"));
        assert_eq!(fields["provider"], json!(provider));
    }
    if expected == 3 {
        let order: Vec<(&str, &str)> = bindings
            .iter()
            .map(|b| (b["server"].as_str().unwrap(), b["code"].as_str().unwrap()))
            .collect();
        assert_eq!(
            order,
            vec![
                ("a.example", "111111"),
                ("a.example", "333333"),
                ("z.example", "222222"),
            ]
        );
    }
}

#[test]
fn status_rejects_extra_fields_before_access() {
    assert_eq!(
        apply(json!({"action": "status", "secret": "fixture"})),
        Err(ERR_INVALID)
    );
}
