//! Base desktop build identity strict loader, Tauri override and Rust constant tests.

use std::fs;
use std::path::PathBuf;
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};

use rete_entitlement::{
    BuildIdentityBuildError, BuildIdentityLoadError, base_tauri_config_override,
    load_build_identity_config, load_white_label_config, merge_base_tauri_config_json,
    merge_tauri_config_json, parse_build_identity_config_json, render_base_asset_name,
    render_base_asset_names, render_base_identity_constants, resolve_base_profile_from_features,
};

static COUNTER: AtomicU64 = AtomicU64::new(0);

struct TempDir(PathBuf);

impl TempDir {
    fn new(name: &str) -> Self {
        let id = COUNTER.fetch_add(1, Ordering::SeqCst);
        let dir = std::env::temp_dir().join(format!(
            "rete-build-identity-{}-{name}-{id}",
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

fn checked_in_config() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../client/build-identity.json")
}

fn fixture_white_label() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("fixtures/white-label-acme.json")
}

#[test]
fn checked_in_base_build_identity_matches_current_base_values() {
    let config = load_build_identity_config(&checked_in_config()).unwrap();
    assert_eq!(config.schema_version, 1);
    assert!(!config.product_name.is_empty());
    assert!(config.bundle_id.contains('.'));
    assert!(config.application_id.contains('.'));
    assert!(!config.data_path.is_empty());
    assert!(!config.service_identifier.is_empty());
    assert!(!config.virtual_device_identifier.is_empty());
    assert_eq!(config.default_server, "127.0.0.1:4433");
    assert_eq!(config.update_channel_prefix, "stable");
    let brand = config
        .update_asset_name
        .split("_{version}")
        .next()
        .expect("template prefix");
    assert_eq!(
        config.update_asset_name,
        format!("{brand}_{{version}}_{{profile}}_{{target}}")
    );
    assert!(!config.default_update_prerelease());
    assert_eq!(
        config
            .render_update_asset_name("1.2.3", "macos-arm64.dmg", "full")
            .as_deref(),
        Some(format!("{brand}_1.2.3_full_macos-arm64.dmg").as_str())
    );
}

#[test]
fn profile_asset_names_are_derived_from_the_base_template() {
    let config = load_build_identity_config(&checked_in_config()).unwrap();
    let template = config.update_asset_name.as_str();
    let brand = template
        .split("_{version}")
        .next()
        .expect("template prefix");
    for profile in ["full", "controller", "agent"] {
        let name = render_base_asset_name(template, "1.2.3", "macos-arm64.dmg", profile);
        assert!(name.contains(&format!("_{profile}_")), "{name}");
    }
    for profile in ["full", "controller", "agent"] {
        assert_eq!(
            render_base_asset_names(template, "1.2.3", "macos-arm64.dmg", profile),
            [format!("{brand}_1.2.3_{profile}_macos-arm64.dmg")]
        );
    }
}

#[test]
fn strict_loader_rejects_unknown_missing_and_invalid_fields() {
    let source = fs::read_to_string(checked_in_config()).unwrap();

    let unknown = source.replace(
        "\"schema_version\": 1,",
        "\"schema_version\": 1,\n  \"extra\": \"field\",",
    );
    let error = parse_build_identity_config_json(unknown.as_bytes()).unwrap_err();
    assert!(matches!(error, BuildIdentityLoadError::Json(_)), "{error}");

    let config = load_build_identity_config(&checked_in_config()).unwrap();
    let missing = source.replace(
        &format!("  \"product_name\": \"{}\",\n", config.product_name),
        "",
    );
    assert_ne!(missing, source);
    let error = parse_build_identity_config_json(missing.as_bytes()).unwrap_err();
    assert!(matches!(error, BuildIdentityLoadError::Json(_)), "{error}");

    let invalid = source.replace(&format!("\"{}\"", config.bundle_id), "\"invalidbundle\"");
    assert_ne!(invalid, source);
    let error = parse_build_identity_config_json(invalid.as_bytes()).unwrap_err();
    assert!(
        matches!(error, BuildIdentityLoadError::InvalidConfig(_)),
        "{error}"
    );

    let wrong_version = source.replace("\"schema_version\": 1", "\"schema_version\": 2");
    let error = parse_build_identity_config_json(wrong_version.as_bytes()).unwrap_err();
    assert!(
        matches!(error, BuildIdentityLoadError::InvalidConfig(_)),
        "{error}"
    );
}

#[test]
fn constants_and_tauri_override_come_from_the_base_setting() {
    let config = load_build_identity_config(&checked_in_config()).unwrap();
    let source = render_base_identity_constants(&config, "full").unwrap();
    for expected in [
        format!(
            "pub(crate) const BASE_PRODUCT_NAME: &str = {:?};",
            config.product_name
        ),
        format!(
            "pub(crate) const BASE_BUNDLE_ID: &str = {:?};",
            config.bundle_id
        ),
        format!(
            "pub(crate) const BASE_APPLICATION_ID: &str = {:?};",
            config.application_id
        ),
        format!(
            "pub(crate) const BASE_DATA_PATH: &str = {:?};",
            config.data_path
        ),
        format!(
            "pub(crate) const BASE_SERVICE_IDENTIFIER: &str = {:?};",
            config.service_identifier
        ),
        format!(
            "pub(crate) const BASE_VIRTUAL_DEVICE_IDENTIFIER: &str = {:?};",
            config.virtual_device_identifier
        ),
        "pub(crate) const BASE_DEFAULT_SERVER: &str = \"127.0.0.1:4433\";".to_owned(),
        "pub(crate) const BASE_UPDATE_CHANNEL_PREFIX: &str = \"stable\";".to_owned(),
        format!(
            "pub(crate) const BASE_UPDATE_ASSET_TEMPLATE: &str = {:?};",
            config.update_asset_name
        ),
        "pub(crate) const BASE_PROFILE: &str = \"full\";".to_owned(),
        "pub(crate) const BASE_UPDATE_PRERELEASE: bool = false;".to_owned(),
    ] {
        assert!(source.contains(&expected), "missing {expected:?}\n{source}");
    }

    let override_json = base_tauri_config_override(&config).unwrap();
    assert_eq!(
        override_json,
        serde_json::json!({"productName": config.product_name, "identifier": config.bundle_id})
    );

    let merged = merge_base_tauri_config_json(
        Some(r#"{"version":"9.9.9","bundle":{"targets":["nsis"]},"productName":"Old","identifier":"old.id"}"#),
        &config,
    )
    .unwrap();
    let value: serde_json::Value = serde_json::from_str(&merged).unwrap();
    assert_eq!(value["version"], "9.9.9");
    assert_eq!(value["bundle"]["targets"][0], "nsis");
    assert_eq!(value["productName"], config.product_name);
    assert_eq!(value["identifier"], config.bundle_id);

    let fresh = merge_base_tauri_config_json(None, &config).unwrap();
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&fresh).unwrap(),
        override_json
    );
    assert!(matches!(
        merge_base_tauri_config_json(Some("[]"), &config).unwrap_err(),
        rete_entitlement::BuildIdentityBuildError::ExistingTauriConfig(_)
    ));

    let mut prerelease = config.clone();
    prerelease.update_channel_prefix = "prerelease".to_owned();
    let source = render_base_identity_constants(&prerelease, "controller").unwrap();
    assert!(source.contains("BASE_UPDATE_PRERELEASE: bool = true;"));
    assert!(source.contains("BASE_PROFILE: &str = \"controller\";"));
    assert!(matches!(
        render_base_identity_constants(&prerelease, "relay").unwrap_err(),
        BuildIdentityBuildError::InvalidProfile(_)
    ));
}

#[test]
fn dual_profile_features_resolve_to_agent_matching_client_lib_stubs() {
    assert_eq!(resolve_base_profile_from_features(false, false), "full");
    assert_eq!(
        resolve_base_profile_from_features(true, false),
        "controller"
    );
    assert_eq!(resolve_base_profile_from_features(false, true), "agent");
    assert_eq!(resolve_base_profile_from_features(true, true), "agent");

    let config = load_build_identity_config(&checked_in_config()).unwrap();
    let source =
        render_base_identity_constants(&config, resolve_base_profile_from_features(true, true))
            .unwrap();
    assert!(source.contains("pub(crate) const BASE_PROFILE: &str = \"agent\";"));
    let controller =
        render_base_identity_constants(&config, resolve_base_profile_from_features(true, false))
            .unwrap();
    assert!(controller.contains("pub(crate) const BASE_PROFILE: &str = \"controller\";"));
    let full =
        render_base_identity_constants(&config, resolve_base_profile_from_features(false, false))
            .unwrap();
    assert!(full.contains("pub(crate) const BASE_PROFILE: &str = \"full\";"));
}

#[test]
fn white_label_setting_still_overrides_base_identity() {
    let base = load_build_identity_config(&checked_in_config()).unwrap();
    let white_label = load_white_label_config(&fixture_white_label()).unwrap();
    let base_merged = merge_base_tauri_config_json(
        Some(r#"{"version":"9.9.9","bundle":{"targets":["nsis"]}}"#),
        &base,
    )
    .unwrap();
    let merged = merge_tauri_config_json(Some(&base_merged), &white_label).unwrap();
    let value: serde_json::Value = serde_json::from_str(&merged).unwrap();
    assert_eq!(value["version"], "9.9.9");
    assert_eq!(value["bundle"]["targets"][0], "nsis");
    assert_eq!(value["productName"], "Acme Remote");
    assert_eq!(value["identifier"], "com.acme.remote");
}

#[test]
fn build_identity_cli_writes_override_and_rejects_bad_input() {
    let config = load_build_identity_config(&checked_in_config()).unwrap();
    let temp = TempDir::new("cli");
    let tauri_path = temp.0.join("gen/build-identity/tauri.conf.json");
    let output = Command::new(env!("CARGO_BIN_EXE_rete-build-identity"))
        .args([
            "--config",
            checked_in_config().to_str().unwrap(),
            "--tauri-out",
            tauri_path.to_str().unwrap(),
        ])
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "stderr: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        stdout.contains(&format!(
            "identity {} ({})",
            config.product_name, config.bundle_id
        )),
        "stdout: {stdout}"
    );
    let override_json: serde_json::Value =
        serde_json::from_str(&fs::read_to_string(&tauri_path).unwrap()).unwrap();
    assert_eq!(override_json["productName"], config.product_name);
    assert_eq!(override_json["identifier"], config.bundle_id);

    let output = Command::new(env!("CARGO_BIN_EXE_rete-build-identity"))
        .args(["--config", checked_in_config().to_str().unwrap()])
        .output()
        .unwrap();
    assert!(output.status.success());
    let override_json: serde_json::Value =
        serde_json::from_slice(&output.stdout).expect("stdout is the override JSON");
    assert_eq!(override_json["identifier"], config.bundle_id);

    let output = Command::new(env!("CARGO_BIN_EXE_rete-build-identity"))
        .args([
            "--config",
            checked_in_config().to_str().unwrap(),
            "--bogus",
            "1",
        ])
        .output()
        .unwrap();
    assert!(!output.status.success());
    assert!(String::from_utf8_lossy(&output.stderr).contains("unknown flag --bogus"));

    let output = Command::new(env!("CARGO_BIN_EXE_rete-build-identity"))
        .output()
        .unwrap();
    assert!(!output.status.success());
    assert!(String::from_utf8_lossy(&output.stderr).contains("missing --config"));

    let bad_path = temp.0.join("bad.json");
    fs::write(&bad_path, r#"{"schema_version":1}"#).unwrap();
    let output = Command::new(env!("CARGO_BIN_EXE_rete-build-identity"))
        .args(["--config", bad_path.to_str().unwrap()])
        .output()
        .unwrap();
    assert!(!output.status.success());
    assert!(String::from_utf8_lossy(&output.stderr).contains("invalid build identity JSON"));
}
