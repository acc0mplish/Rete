use std::path::PathBuf;

use serde_json::{Value, json};

use super::store_file::{compiled, load_state};
use super::{Binding, apply, lookup};

const OP_VAULT: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaa";
const OP_ITEM: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbb";
const BW_ITEM: &str = "3f2504e0-4f89-11d3-9a0c-0305e82c3301";
const SERVER: &str = "relay.example.com:7383";
const CODE_A: &str = "482913";
const CODE_B: &str = "654321";

fn allowed(provider: &str) -> bool {
    super::super::desktop_policy::allowed(provider)
}

struct Fixture {
    root: PathBuf,
    previous: Option<PathBuf>,
}

impl Fixture {
    fn new(devices: &[(String, String)]) -> Self {
        let root =
            std::env::temp_dir().join(format!("rete-vault-store-{:016x}", rand::random::<u64>()));
        std::fs::create_dir_all(&root).unwrap();
        let previous =
            crate::config::TEST_PATH.with(|path| path.replace(Some(root.join("config.toml"))));
        let fixture = Self { root, previous };
        fixture.set_devices(devices);
        fixture
    }

    fn set_devices(&self, devices: &[(String, String)]) {
        let mut text = String::new();
        for (server, code) in devices {
            text.push_str(&format!(
                "[[device]]\nserver = \"{server}\"\ncode = \"{code}\"\nname = \"PC\"\n\n"
            ));
        }
        std::fs::write(self.root.join("config.toml"), text).unwrap();
    }

    fn store(&self) -> PathBuf {
        self.root.join("vault.json")
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        crate::config::TEST_PATH.with(|path| *path.borrow_mut() = self.previous.take());
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

fn devices(codes: &[&str]) -> Vec<(String, String)> {
    codes
        .iter()
        .map(|code| (SERVER.to_owned(), (*code).to_owned()))
        .collect()
}

fn bind_request(provider: &str, code: &str) -> Value {
    if provider == "onePassword" {
        json!({
            "action": "bind", "server": SERVER, "code": code,
            "provider": "onePassword", "vaultId": OP_VAULT, "itemId": OP_ITEM
        })
    } else {
        json!({
            "action": "bind", "server": SERVER, "code": code,
            "provider": "bitwarden", "itemId": BW_ITEM
        })
    }
}

#[test]
fn status_is_off_and_requests_are_strict() {
    let _fixture = Fixture::new(&[]);
    let snapshot = apply(json!({"action": "status"})).unwrap();
    assert_eq!(snapshot["selected"], "off");
    assert_eq!(snapshot["bindings"], json!([]));
    assert_eq!(snapshot.as_object().unwrap().len(), 4);
    let mut expected = Vec::new();
    #[cfg(feature = "vault-one-password")]
    expected.push("onePassword");
    #[cfg(feature = "vault-bitwarden")]
    expected.push("bitwarden");
    assert_eq!(snapshot["providers"], json!(expected));

    for request in [
        json!({"action": "status", "extra": true}),
        json!({"action": "select"}),
        json!({"action": "select", "provider": "other"}),
        json!({"action": "select", "provider": "onePassword", "x": 1}),
        json!({"action": "remove", "server": SERVER}),
        json!({"action": "remove", "server": SERVER, "code": CODE_A, "x": 1}),
        json!({"action": "bind", "server": SERVER, "code": CODE_A, "provider": "off", "itemId": BW_ITEM}),
        json!({"action": "bind", "server": SERVER, "code": CODE_A, "provider": "onePassword", "vaultId": 5, "itemId": OP_ITEM}),
        json!({"action": "unknown"}),
        json!(["status"]),
    ] {
        assert_eq!(apply(request), Err("invalid"));
    }
}

#[test]
fn reference_validation_and_unknown_targets_are_refused() {
    let _fixture = Fixture::new(&devices(&[CODE_A]));
    if compiled("onePassword") {
        let missing_vault = json!({
            "action": "bind", "server": SERVER, "code": CODE_A,
            "provider": "onePassword", "itemId": OP_ITEM
        });
        let short_vault = json!({
            "action": "bind", "server": SERVER, "code": CODE_A,
            "provider": "onePassword", "vaultId": "short", "itemId": OP_ITEM
        });
        assert_eq!(apply(missing_vault), Err("invalid"));
        assert_eq!(apply(short_vault), Err("invalid"));
        assert_eq!(apply(bind_request("onePassword", CODE_B)), Err("missing"));
        assert_eq!(apply(bind_request("onePassword", "012345")), Err("invalid"));
    }
    if compiled("bitwarden") {
        let upper = json!({
            "action": "bind", "server": SERVER, "code": CODE_A,
            "provider": "bitwarden", "itemId": BW_ITEM.to_ascii_uppercase()
        });
        let extra_vault = json!({
            "action": "bind", "server": SERVER, "code": CODE_A,
            "provider": "bitwarden", "vaultId": OP_VAULT, "itemId": BW_ITEM
        });
        assert_eq!(apply(upper), Err("invalid"));
        assert_eq!(apply(extra_vault), Err("invalid"));
        assert_eq!(apply(bind_request("bitwarden", CODE_B)), Err("missing"));
    }
    assert_eq!(lookup(SERVER, CODE_A), Err("missing"));
    assert_eq!(lookup(SERVER, "bad"), Err("invalid"));
    let remove = json!({"action": "remove", "server": SERVER, "code": CODE_A});
    assert_eq!(apply(remove), Err("missing"));
}

fn store_with_bindings(count: usize) -> String {
    let items: Vec<String> = (0..count)
        .map(|index| {
            format!(
                r#"{{"server":"{SERVER}","code":"{:06}","provider":"onePassword","vaultId":"{OP_VAULT}","itemId":"{OP_ITEM}"}}"#,
                100_000 + index
            )
        })
        .collect();
    format!(
        r#"{{"version":1,"selected":"off","bindings":[{}]}}"#,
        items.join(",")
    )
}

#[test]
fn invalid_store_files_fail_closed() {
    let fixture = Fixture::new(&devices(&[CODE_A]));
    let record = format!(
        r#"{{"server":"{SERVER}","code":"{CODE_A}","provider":"onePassword","vaultId":"{OP_VAULT}","itemId":"{OP_ITEM}"}}"#
    );
    let cases = [
        r#"{"version":1,"selected":"off","bindings":[],"secret":"x"}"#.to_owned(),
        r#"{"version":2,"selected":"off","bindings":[]}"#.to_owned(),
        r#"{"version":1,"selected":"other","bindings":[]}"#.to_owned(),
        r#"{"version":1,"selected":"off"}"#.to_owned(),
        format!(
            r#"{{"version":1,"selected":"off","bindings":[{}]}}"#,
            record.replace('}', r#","secret":"x"}"#)
        ),
        format!(
            r#"{{"version":1,"selected":"off","bindings":[{}]}}"#,
            record.replace(CODE_A, "012345")
        ),
        format!(r#"{{"version":1,"selected":"off","bindings":[{record},{record}]}}"#),
        r#"{"version":1,"selected":"off","bindings":[{"server":"a:1","code":"123456","provider":"onePassword","vaultId":"bad","itemId":"bad id"}]}"#.to_owned(),
        r#"{"version":1,"selected":"off","bindings":[{"server":"a:1","code":"123456","provider":"nope","itemId":"x"}]}"#.to_owned(),
        store_with_bindings(51),
    ];
    for case in cases {
        std::fs::write(fixture.store(), &case).unwrap();
        assert_eq!(apply(json!({"action": "status"})), Err("failed"), "{case}");
        assert_eq!(lookup(SERVER, CODE_A), Err("failed"), "{case}");
    }
    std::fs::write(fixture.store(), store_with_bindings(50)).unwrap();
    assert!(apply(json!({"action": "status"})).is_ok());
}

#[test]
fn bind_lookup_and_remove_round_trip_with_exact_saved_device() {
    for provider in ["onePassword", "bitwarden"] {
        if !compiled(provider) || !allowed(provider) {
            continue;
        }
        let fixture = Fixture::new(&devices(&[CODE_A, CODE_B]));
        let select = json!({"action": "select", "provider": provider});
        assert_eq!(apply(select).unwrap()["selected"], provider);
        let snapshot = apply(bind_request(provider, CODE_A)).unwrap();
        assert_eq!(
            snapshot["bindings"],
            json!([{"server": SERVER, "code": CODE_A, "provider": provider}])
        );
        let text = snapshot.to_string();
        assert!(!text.contains(OP_VAULT) && !text.contains(OP_ITEM) && !text.contains(BW_ITEM));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(fixture.store())
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(mode, 0o600);
        }
        let stored = std::fs::read_to_string(fixture.store()).unwrap();
        assert!(!stored.contains("secret") && !stored.contains("password"));
        let found = lookup(SERVER, CODE_A).unwrap();
        let expected = if provider == "onePassword" {
            Binding {
                provider: provider.to_owned(),
                vault_id: Some(OP_VAULT.to_owned()),
                item_id: OP_ITEM.to_owned(),
            }
        } else {
            Binding {
                provider: provider.to_owned(),
                vault_id: None,
                item_id: BW_ITEM.to_owned(),
            }
        };
        assert_eq!(found, expected);
        assert_eq!(lookup(SERVER, CODE_B), Err("missing"));

        let off = apply(json!({"action": "select", "provider": "off"})).unwrap();
        assert_eq!(off["selected"], "off");
        assert_eq!(off["bindings"].as_array().unwrap().len(), 1);
        assert_eq!(lookup(SERVER, CODE_A), Err("unavailable"));
        assert!(apply(json!({"action": "select", "provider": provider})).is_ok());

        fixture.set_devices(&devices(&[CODE_B]));
        assert_eq!(lookup(SERVER, CODE_A), Err("missing"));
        let remove = json!({"action": "remove", "server": SERVER, "code": CODE_A});
        let snapshot = apply(remove.clone()).unwrap();
        assert_eq!(snapshot["bindings"], json!([]));
        assert_eq!(apply(remove), Err("missing"));
        assert!(load_state().unwrap().entries.is_empty());
        drop(fixture);
    }
}

#[test]
fn blocked_providers_are_reported_and_refused() {
    let _fixture = Fixture::new(&devices(&[CODE_A]));
    for provider in ["onePassword", "bitwarden"] {
        if compiled(provider) && !allowed(provider) {
            let snapshot = apply(json!({"action": "status"})).unwrap();
            let blocked = snapshot["blocked"].as_array().unwrap();
            assert!(blocked.iter().any(|entry| entry.as_str() == Some(provider)));
            assert_eq!(
                apply(json!({"action": "select", "provider": provider})),
                Err("blocked")
            );
            assert_eq!(apply(bind_request(provider, CODE_A)), Err("blocked"));
        }
    }
}

fn pinned_config(host_key: Option<&str>, resume: Option<&str>) -> String {
    let mut text =
        format!("[[device]]\nserver = \"{SERVER}\"\ncode = \"{CODE_A}\"\nname = \"PC\"\n");
    if let Some(host_key) = host_key {
        text.push_str(&format!("host_key = \"{host_key}\"\n"));
    }
    if let Some(resume) = resume {
        text.push_str(&format!("resume = \"{resume}\"\n"));
    }
    text
}

#[test]
fn saved_device_match_rejects_host_key_and_resume_and_enforces_cap() {
    let Some(provider) = ["onePassword", "bitwarden"]
        .into_iter()
        .find(|provider| compiled(provider) && allowed(provider))
    else {
        return;
    };
    let host_key = "ab".repeat(32);
    let resume = "q83vEjRWeJCrze8SNFZ4kA==";
    let fixture = Fixture::new(&[]);
    std::fs::write(
        fixture.root.join("config.toml"),
        pinned_config(Some(&host_key), Some(resume)),
    )
    .unwrap();
    apply(json!({"action": "select", "provider": provider})).unwrap();
    assert_eq!(apply(bind_request(provider, CODE_A)), Err("missing"));
    assert_eq!(lookup(SERVER, CODE_A), Err("missing"));
    drop(fixture);

    let pinned_only: [(Option<&str>, Option<&str>); 2] =
        [(Some(host_key.as_str()), None), (None, Some(resume))];
    for (host_key, resume) in pinned_only {
        let fixture = Fixture::new(&[]);
        std::fs::write(
            fixture.root.join("config.toml"),
            pinned_config(host_key, resume),
        )
        .unwrap();
        apply(json!({"action": "select", "provider": provider})).unwrap();
        assert_eq!(apply(bind_request(provider, CODE_A)), Err("missing"));
        assert_eq!(lookup(SERVER, CODE_A), Err("missing"));
        drop(fixture);
    }

    let codes: Vec<String> = (0..50)
        .map(|index| format!("{:06}", 100_000 + index))
        .collect();
    let first: Vec<&str> = codes.iter().map(String::as_str).collect();
    let fixture = Fixture::new(&devices(&first));
    apply(json!({"action": "select", "provider": provider})).unwrap();
    for code in &codes {
        apply(bind_request(provider, code)).unwrap();
    }
    assert_eq!(load_state().unwrap().entries.len(), 50);
    assert_eq!(apply(bind_request(provider, CODE_A)), Err("missing"));
    let mut second: Vec<String> = codes[1..].to_vec();
    second.push("100050".to_owned());
    let second_refs: Vec<&str> = second.iter().map(String::as_str).collect();
    fixture.set_devices(&devices(&second_refs));
    assert_eq!(apply(bind_request(provider, "100050")), Err("invalid"));
    assert!(apply(bind_request(provider, "100001")).is_ok());
    assert_eq!(load_state().unwrap().entries.len(), 50);
}
