//! Base desktop build identity strict loader, Tauri override and Rust constant tests.

use std::fs;
use std::path::PathBuf;
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};

use airhand_entitlement::{
    BuildIdentityBuildError, BuildIdentityLoadError, base_tauri_config_override,
    legacy_base_asset_template, load_build_identity_config, load_white_label_config,
    merge_base_tauri_config_json, merge_tauri_config_json, parse_build_identity_config_json,
    render_base_asset_name, render_base_asset_names, render_base_identity_constants,
    resolve_base_profile_from_features,
};

static COUNTER: AtomicU64 = AtomicU64::new(0);

struct TempDir(PathBuf);

impl TempDir {
    fn new(name: &str) -> Self {
        let id = COUNTER.fetch_add(1, Ordering::SeqCst);
        let dir = std::env::temp_dir().join(format!(
            "airhand-build-identity-{}-{name}-{id}",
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
fn checked_in_base_build_identity_matches_current_airhand_values() {
    let config = load_build_identity_config(&checked_in_config()).unwrap();
    assert_eq!(config.schema_version, 1);
    assert_eq!(config.product_name, "Airhand");
    assert_eq!(config.bundle_id, "app.airhand.client");
    assert_eq!(config.application_id, "app.airhand.android");
    assert_eq!(config.data_path, "airhand");
    assert_eq!(config.service_identifier, "Airhand");
    assert_eq!(config.virtual_device_identifier, "airhand-virtual-display");
    assert_eq!(config.default_server, "127.0.0.1:4433");
    assert_eq!(config.update_channel_prefix, "stable");
    assert_eq!(
        config.update_asset_name,
        "Airhand_{version}_{profile}_{target}"
    );
    assert!(!config.default_update_prerelease());
    assert_eq!(
        config
            .render_update_asset_name("1.2.3", "macos-arm64.dmg", "full")
            .as_deref(),
        Some("Airhand_1.2.3_full_macos-arm64.dmg")
    );
}

#[test]
fn profile_asset_names_and_legacy_alias_are_derived_from_the_base_template() {
    let config = load_build_identity_config(&checked_in_config()).unwrap();
    let template = config.update_asset_name.as_str();
    for profile in ["full", "controller", "agent"] {
        let name = render_base_asset_name(template, "1.2.3", "macos-arm64.dmg", profile);
        assert!(name.contains(&format!("_{profile}_")), "{name}");
    }
    assert_eq!(
        legacy_base_asset_template(template).as_deref(),
        Some("Airhand_{version}_{target}")
    );
    assert_eq!(
        render_base_asset_names(template, "1.2.3", "macos-arm64.dmg", "full"),
        [
            "Airhand_1.2.3_full_macos-arm64.dmg",
            "Airhand_1.2.3_macos-arm64.dmg"
        ]
    );
    assert_eq!(
        render_base_asset_names(template, "1.2.3", "macos-arm64.dmg", "controller"),
        ["Airhand_1.2.3_controller_macos-arm64.dmg"]
    );
    assert_eq!(
        render_base_asset_names(template, "1.2.3", "macos-arm64.dmg", "agent"),
        ["Airhand_1.2.3_agent_macos-arm64.dmg"]
    );
    assert_eq!(
        render_base_asset_names("Airhand_{version}_{target}", "1.2.3", "android.apk", "full"),
        ["Airhand_1.2.3_android.apk"]
    );
    assert_eq!(
        legacy_base_asset_template("Airhand_{profile}_{version}_{target}").as_deref(),
        Some("Airhand_{version}_{target}")
    );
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

    let missing = source.replace("  \"product_name\": \"Airhand\",\n", "");
    let error = parse_build_identity_config_json(missing.as_bytes()).unwrap_err();
    assert!(matches!(error, BuildIdentityLoadError::Json(_)), "{error}");

    let invalid = source.replace("\"app.airhand.client\"", "\"airhand\"");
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
        "pub(crate) const BASE_PRODUCT_NAME: &str = \"Airhand\";",
        "pub(crate) const BASE_BUNDLE_ID: &str = \"app.airhand.client\";",
        "pub(crate) const BASE_APPLICATION_ID: &str = \"app.airhand.android\";",
        "pub(crate) const BASE_DATA_PATH: &str = \"airhand\";",
        "pub(crate) const BASE_SERVICE_IDENTIFIER: &str = \"Airhand\";",
        "pub(crate) const BASE_VIRTUAL_DEVICE_IDENTIFIER: &str = \"airhand-virtual-display\";",
        "pub(crate) const BASE_DEFAULT_SERVER: &str = \"127.0.0.1:4433\";",
        "pub(crate) const BASE_UPDATE_CHANNEL_PREFIX: &str = \"stable\";",
        "pub(crate) const BASE_UPDATE_ASSET_TEMPLATE: &str = \"Airhand_{version}_{profile}_{target}\";",
        "pub(crate) const BASE_PROFILE: &str = \"full\";",
        "pub(crate) const BASE_UPDATE_PRERELEASE: bool = false;",
    ] {
        assert!(source.contains(expected), "missing {expected:?}\n{source}");
    }

    let override_json = base_tauri_config_override(&config).unwrap();
    assert_eq!(
        override_json,
        serde_json::json!({"productName": "Airhand", "identifier": "app.airhand.client"})
    );

    let merged = merge_base_tauri_config_json(
        Some(r#"{"version":"9.9.9","bundle":{"targets":["nsis"]},"productName":"Old","identifier":"old.id"}"#),
        &config,
    )
    .unwrap();
    let value: serde_json::Value = serde_json::from_str(&merged).unwrap();
    assert_eq!(value["version"], "9.9.9");
    assert_eq!(value["bundle"]["targets"][0], "nsis");
    assert_eq!(value["productName"], "Airhand");
    assert_eq!(value["identifier"], "app.airhand.client");

    let fresh = merge_base_tauri_config_json(None, &config).unwrap();
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&fresh).unwrap(),
        override_json
    );
    assert!(matches!(
        merge_base_tauri_config_json(Some("[]"), &config).unwrap_err(),
        airhand_entitlement::BuildIdentityBuildError::ExistingTauriConfig(_)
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
    let temp = TempDir::new("cli");
    let tauri_path = temp.0.join("gen/build-identity/tauri.conf.json");
    let output = Command::new(env!("CARGO_BIN_EXE_airhand-build-identity"))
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
        stdout.contains("identity Airhand (app.airhand.client)"),
        "stdout: {stdout}"
    );
    let override_json: serde_json::Value =
        serde_json::from_str(&fs::read_to_string(&tauri_path).unwrap()).unwrap();
    assert_eq!(override_json["productName"], "Airhand");
    assert_eq!(override_json["identifier"], "app.airhand.client");

    let output = Command::new(env!("CARGO_BIN_EXE_airhand-build-identity"))
        .args(["--config", checked_in_config().to_str().unwrap()])
        .output()
        .unwrap();
    assert!(output.status.success());
    let override_json: serde_json::Value =
        serde_json::from_slice(&output.stdout).expect("stdout is the override JSON");
    assert_eq!(override_json["identifier"], "app.airhand.client");

    let output = Command::new(env!("CARGO_BIN_EXE_airhand-build-identity"))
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

    let output = Command::new(env!("CARGO_BIN_EXE_airhand-build-identity"))
        .output()
        .unwrap();
    assert!(!output.status.success());
    assert!(String::from_utf8_lossy(&output.stderr).contains("missing --config"));

    let bad_path = temp.0.join("bad.json");
    fs::write(&bad_path, r#"{"schema_version":1}"#).unwrap();
    let output = Command::new(env!("CARGO_BIN_EXE_airhand-build-identity"))
        .args(["--config", bad_path.to_str().unwrap()])
        .output()
        .unwrap();
    assert!(!output.status.success());
    assert!(String::from_utf8_lossy(&output.stderr).contains("invalid build identity JSON"));
}
