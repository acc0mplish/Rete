//! Build-time white-label plan, Tauri override and Rust constant tests.

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};

use rete_entitlement::load_white_label_config;
use rete_entitlement::white_label_build::{
    WhiteLabelBuildError, emit_build_setting, merge_tauri_config_json, render_rust_constants,
    resolve_build_path, tauri_config_override, validate_build_assets,
};

static COUNTER: AtomicU64 = AtomicU64::new(0);

struct TempDir(PathBuf);

impl TempDir {
    fn new(name: &str) -> Self {
        let id = COUNTER.fetch_add(1, Ordering::SeqCst);
        let dir = std::env::temp_dir().join(format!(
            "rete-white-label-build-{}-{name}-{id}",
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

fn fixtures_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("fixtures")
}

fn fixture_config() -> PathBuf {
    fixtures_root().join("white-label-acme.json")
}

#[test]
fn emits_plan_tauri_override_and_assets_from_one_setting() {
    let temp = TempDir::new("emit");
    let plan_path = temp.0.join("gen/white-label/plan.json");
    let tauri_path = temp.0.join("gen/white-label/tauri.conf.json");
    let assets_dir = temp.0.join("gen/white-label/assets");
    let plan = emit_build_setting(
        &fixture_config(),
        Some(&fixtures_root()),
        Some(&plan_path),
        Some(&tauri_path),
        Some(&assets_dir),
    )
    .unwrap();

    assert_eq!(plan.brand_id, "acme");
    assert_eq!(plan.profile, "full");
    assert_eq!(plan.display_name, "Acme Remote");
    assert_eq!(plan.bundle_id, "com.acme.remote");
    assert_eq!(plan.application_id, "com.acme.remote.android");
    assert_eq!(plan.data_path, "acme_remote");
    assert_eq!(plan.service_identifier, "Acme_Remote_Service");
    assert_eq!(plan.virtual_device_identifier, "acme_remote_display");
    assert_eq!(plan.update_channel, "stable-acme-full");
    assert_eq!(
        plan.update_asset_name,
        "Acme_Remote_{version}_{profile}_{brand}_{target}"
    );
    assert_eq!(
        plan.update_signing_key_id,
        "1234567890abcdef1234567890abcdef"
    );
    assert_eq!(plan.default_server, "relay.acme.example:4433");
    assert_eq!(plan.theme.light.accent, "#3366ff");
    assert_eq!(plan.theme.dark.background, "#101418");
    assert_eq!(plan.theme.light.on_accent, "#ffffff");
    assert_eq!(plan.assets.icon_file, "icon.png");
    assert_eq!(plan.assets.logo_file.as_deref(), Some("logo.png"));
    assert_eq!(plan.tauri_config().product_name, "Acme Remote");
    assert_eq!(plan.tauri_config().identifier, "com.acme.remote");

    let plan_json: serde_json::Value =
        serde_json::from_str(&fs::read_to_string(&plan_path).unwrap()).unwrap();
    assert_eq!(plan_json["brandId"], "acme");
    assert_eq!(plan_json["displayName"], "Acme Remote");
    assert_eq!(plan_json["theme"]["light"]["onAccent"], "#ffffff");
    assert_eq!(plan_json["defaultServer"], "relay.acme.example:4433");
    assert_eq!(plan_json["updateChannel"], "stable-acme-full");
    assert_eq!(plan_json["tauriConfig"]["productName"], "Acme Remote");
    assert_eq!(plan_json["tauriConfig"]["identifier"], "com.acme.remote");
    assert_eq!(plan_json["assets"]["iconFile"], "icon.png");

    let tauri_json: serde_json::Value =
        serde_json::from_str(&fs::read_to_string(&tauri_path).unwrap()).unwrap();
    assert_eq!(
        tauri_json,
        serde_json::json!({"productName": "Acme Remote", "identifier": "com.acme.remote"})
    );
    assert_eq!(
        fs::read(assets_dir.join("icon.png")).unwrap(),
        fs::read(fixtures_root().join("assets/brand/acme-icon.png")).unwrap()
    );
    assert_eq!(
        fs::read(assets_dir.join("logo.png")).unwrap(),
        fs::read(fixtures_root().join("assets/brand/acme-logo.png")).unwrap()
    );
}

#[test]
fn tauri_override_merges_into_existing_config_without_losing_keys() {
    let config = load_white_label_config(&fixture_config()).unwrap();
    let patch = tauri_config_override(&config).unwrap();
    assert_eq!(patch["productName"], "Acme Remote");
    assert_eq!(patch["identifier"], "com.acme.remote");

    let merged = merge_tauri_config_json(
        Some(r#"{"version":"9.9.9","bundle":{"targets":["nsis"]},"productName":"Base"}"#),
        &config,
    )
    .unwrap();
    let value: serde_json::Value = serde_json::from_str(&merged).unwrap();
    assert_eq!(value["version"], "9.9.9");
    assert_eq!(value["bundle"]["targets"][0], "nsis");
    assert_eq!(value["productName"], "Acme Remote");
    assert_eq!(value["identifier"], "com.acme.remote");

    let fresh = merge_tauri_config_json(None, &config).unwrap();
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&fresh).unwrap(),
        patch
    );

    let merged_existing = merge_tauri_config_json(
        Some("{\"productName\":\"Old\",\"identifier\":\"old.id\"}"),
        &config,
    )
    .unwrap();
    let value: serde_json::Value = serde_json::from_str(&merged_existing).unwrap();
    assert_eq!(value["productName"], "Acme Remote");
    assert_eq!(value["identifier"], "com.acme.remote");
}

#[test]
fn base_constants_keep_all_white_label_values_absent() {
    let source = render_rust_constants(None).unwrap();
    assert!(source.contains("pub(crate) const WHITE_LABEL_BRAND_ID: Option<&str> = None;"));
    assert!(source.contains("pub(crate) const WHITE_LABEL_BUNDLE_ID: Option<&str> = None;"));
    assert!(source.contains("pub(crate) const WHITE_LABEL_DEFAULT_SERVER: Option<&str> = None;"));
    assert!(source.contains("pub(crate) const WHITE_LABEL_UPDATE_PRERELEASE: bool = false;"));
    assert!(source.contains("pub(crate) const WHITE_LABEL_DATA: Option<WhiteLabelData> = None;"));
}

#[test]
fn white_label_constants_cover_identifiers_server_channel_and_data() {
    let config = load_white_label_config(&fixture_config()).unwrap();
    let source = render_rust_constants(Some(&config)).unwrap();
    for expected in [
        "pub(crate) const WHITE_LABEL_BRAND_ID: Option<&str> = Some(\"acme\");",
        "pub(crate) const WHITE_LABEL_PRODUCT_NAME: Option<&str> = Some(\"Acme Remote\");",
        "pub(crate) const WHITE_LABEL_PROFILE: Option<&str> = Some(\"full\");",
        "pub(crate) const WHITE_LABEL_BUNDLE_ID: Option<&str> = Some(\"com.acme.remote\");",
        "pub(crate) const WHITE_LABEL_APPLICATION_ID: Option<&str> = Some(\"com.acme.remote.android\");",
        "pub(crate) const WHITE_LABEL_DATA_PATH: Option<&str> = Some(\"acme_remote\");",
        "pub(crate) const WHITE_LABEL_SERVICE_IDENTIFIER: Option<&str> = Some(\"Acme_Remote_Service\");",
        "pub(crate) const WHITE_LABEL_VIRTUAL_DEVICE_IDENTIFIER: Option<&str> = Some(\"acme_remote_display\");",
        "pub(crate) const WHITE_LABEL_DEFAULT_SERVER: Option<&str> = Some(\"relay.acme.example:4433\");",
        "pub(crate) const WHITE_LABEL_UPDATE_CHANNEL: Option<&str> = Some(\"stable-acme-full\");",
        "pub(crate) const WHITE_LABEL_UPDATE_ASSET_TEMPLATE: Option<&str> = Some(\"Acme_Remote_{version}_{profile}_{brand}_{target}\");",
        "pub(crate) const WHITE_LABEL_UPDATE_PRERELEASE: bool = false;",
        "pub(crate) const WHITE_LABEL_DATA: Option<WhiteLabelData> = Some(WhiteLabelData {",
        "update_signing_key_id: \"1234567890abcdef1234567890abcdef\"",
    ] {
        assert!(source.contains(expected), "missing {expected:?}\n{source}");
    }
    // Brand strings must not be able to supply P8 attribution fields.
    assert!(source.contains("P8 attribution (fixed): sqlpxc"));

    let json = fs::read_to_string(&fixture_config()).unwrap();
    let prerelease = json.replace("\"stable-acme-full\"", "\"prerelease-acme-full\"");
    let config = rete_entitlement::parse_white_label_config_json(prerelease.as_bytes()).unwrap();
    let source = render_rust_constants(Some(&config)).unwrap();
    assert!(source.contains("WHITE_LABEL_UPDATE_PRERELEASE: bool = true"));
    assert!(source.contains("Some(\"prerelease-acme-full\")"));
}

#[test]
fn missing_or_escaping_assets_are_rejected_at_build_time() {
    let config = load_white_label_config(&fixture_config()).unwrap();
    let temp = TempDir::new("assets");
    assert!(matches!(
        validate_build_assets(&config, &temp.0).unwrap_err(),
        WhiteLabelBuildError::Load(rete_entitlement::WhiteLabelLoadError::Io(_))
    ));

    let assets = temp.0.join("assets/brand");
    fs::create_dir_all(&assets).unwrap();
    fs::write(assets.join("acme-icon.png"), b"icon").unwrap();
    fs::write(assets.join("acme-logo.png"), b"logo").unwrap();
    validate_build_assets(&config, &temp.0).unwrap();

    fs::remove_file(assets.join("acme-logo.png")).unwrap();
    assert!(validate_build_assets(&config, &temp.0).is_err());
}

#[test]
fn invalid_build_setting_and_invalid_existing_tauri_config_are_rejected() {
    let temp = TempDir::new("invalid");
    let path = temp.0.join("white-label.json");
    let json = fs::read_to_string(&fixture_config())
        .unwrap()
        .replace("\"com.acme.remote\"", "\"app.airhand.client\"");
    fs::write(&path, json).unwrap();
    let error = emit_build_setting(&path, Some(&fixtures_root()), None, None, None).unwrap_err();
    assert!(matches!(error, WhiteLabelBuildError::Load(_)));

    let config = load_white_label_config(&fixture_config()).unwrap();
    assert!(matches!(
        merge_tauri_config_json(Some("[]"), &config).unwrap_err(),
        WhiteLabelBuildError::ExistingTauriConfig(_)
    ));
    assert!(merge_tauri_config_json(Some("not json"), &config).is_err());
}

#[test]
fn build_emitter_cli_writes_artifacts_and_rejects_unknown_flags() {
    let temp = TempDir::new("cli");
    let plan_path = temp.0.join("plan.json");
    let tauri_path = temp.0.join("tauri.conf.json");
    let assets_dir = temp.0.join("assets");
    let output = Command::new(env!("CARGO_BIN_EXE_rete-white-label-build"))
        .args([
            "--config",
            fixture_config().to_str().unwrap(),
            "--root",
            fixtures_root().to_str().unwrap(),
            "--plan-out",
            plan_path.to_str().unwrap(),
            "--tauri-out",
            tauri_path.to_str().unwrap(),
            "--assets-out",
            assets_dir.to_str().unwrap(),
        ])
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "stderr: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(stdout.contains("brand acme"), "stdout: {stdout}");
    assert!(plan_path.exists());
    assert!(tauri_path.exists());
    assert!(assets_dir.join("icon.png").exists());

    let output = Command::new(env!("CARGO_BIN_EXE_rete-white-label-build"))
        .args([
            "--config",
            fixture_config().to_str().unwrap(),
            "--root",
            fixtures_root().to_str().unwrap(),
        ])
        .output()
        .unwrap();
    assert!(output.status.success());
    let plan: serde_json::Value =
        serde_json::from_slice(&output.stdout).expect("stdout is a JSON plan");
    assert_eq!(plan["tauriConfig"]["identifier"], "com.acme.remote");

    let output = Command::new(env!("CARGO_BIN_EXE_rete-white-label-build"))
        .args([
            "--config",
            fixture_config().to_str().unwrap(),
            "--bogus",
            "1",
        ])
        .output()
        .unwrap();
    assert!(!output.status.success());
    assert!(String::from_utf8_lossy(&output.stderr).contains("unknown flag --bogus"));

    let output = Command::new(env!("CARGO_BIN_EXE_rete-white-label-build"))
        .args(["--root", fixtures_root().to_str().unwrap()])
        .output()
        .unwrap();
    assert!(!output.status.success());
    assert!(String::from_utf8_lossy(&output.stderr).contains("missing --config"));
}

#[test]
fn relative_paths_resolve_against_repo_root_when_present() {
    let temp = TempDir::new("resolve");
    let repo = temp.0.join("repo");
    let nested = repo.join("crates/fixtures");
    fs::create_dir_all(&nested).unwrap();
    let config = nested.join("white-label.json");
    fs::write(&config, "{}").unwrap();
    assert_eq!(
        resolve_build_path("crates/fixtures/white-label.json", &repo),
        config
    );
    assert_eq!(
        resolve_build_path("missing.json", &repo),
        Path::new("missing.json")
    );
    let absolute = repo.join("abs.json");
    assert_eq!(
        resolve_build_path(absolute.to_str().unwrap(), &repo),
        absolute
    );
}
