//! White-label single build setting JSON loader and local asset tests.

use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};

use airhand_entitlement::white_label::{
    MAX_BUILD_SETTING_BYTES, WhiteLabelLoadError, load_local_asset, load_white_label_config,
    parse_white_label_config_json,
};
use airhand_module::entitlement::{
    MANUFACTURER, MIT_COPYRIGHT, MIT_LICENSE_NOTICE, WhiteLabelRule,
};
use airhand_module::profile::Profile;

static COUNTER: AtomicU64 = AtomicU64::new(0);

struct TempDir(PathBuf);

impl TempDir {
    fn new(name: &str) -> Self {
        let id = COUNTER.fetch_add(1, Ordering::SeqCst);
        let dir = std::env::temp_dir().join(format!(
            "airhand-white-label-{}-{name}-{id}",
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

fn fixture_json() -> String {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("fixtures/white-label-acme.json");
    fs::read_to_string(path).unwrap()
}

#[test]
fn fixture_build_setting_loads_and_drives_all_brand_data() {
    let fixture = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("fixtures/white-label-acme.json");
    let config = load_white_label_config(&fixture).unwrap();
    assert_eq!(config.brand_id, "acme");
    assert_eq!(config.profile, Profile::Full);
    assert_eq!(config.display_name, "Acme Remote");
    assert_eq!(config.bundle_id, "com.acme.remote");
    assert_eq!(config.application_id, "com.acme.remote.android");
    assert_eq!(config.data_path, "acme_remote");
    assert_eq!(config.service_identifier, "Acme_Remote_Service");
    assert_eq!(config.virtual_device_identifier, "acme_remote_display");
    assert_eq!(config.update_channel, "stable-acme-full");
    assert_eq!(config.default_server, "relay.acme.example:4433");
    assert_eq!(
        config
            .render_update_asset_name("1.2.3", "macos-arm64.dmg")
            .as_deref(),
        Some("Acme_Remote_1.2.3_full_acme_macos-arm64.dmg")
    );

    let theme = config.brand_theme().unwrap();
    assert_eq!(theme.display_name, "Acme Remote");
    assert_eq!(theme.theme.light.accent, "#3366ff");
    assert_eq!(theme.theme.dark.background, "#101418");

    let info = config.app_info("0.5.7").unwrap();
    assert_eq!(info.product_name, "Acme Remote");
    assert_eq!(info.manufacturer, MANUFACTURER);
    assert_eq!(info.mit_copyright, MIT_COPYRIGHT);
    assert_eq!(info.mit_license_notice, MIT_LICENSE_NOTICE);
    assert_eq!(info.bundle_id, "com.acme.remote");
    assert_eq!(info.brand_id.as_deref(), Some("acme"));
    assert_eq!(
        info.default_server.as_deref(),
        Some("relay.acme.example:4433")
    );
}

#[test]
fn optional_logo_may_be_omitted() {
    let json = fixture_json().replace("  \"logo_asset\": \"assets/brand/acme-logo.png\",\n", "");
    let config = parse_white_label_config_json(json.as_bytes()).unwrap();
    assert!(config.logo_asset.is_none());
}

#[test]
fn unknown_fields_are_rejected_including_p8_override_attempts() {
    let base = fixture_json();
    for forbidden in [
        "\"manufacturer\": \"Evil Corp\",\n",
        "\"license_notice\": \"Hidden\",\n",
        "\"warning_text\": \"Changed warning\",\n",
        "\"approval_screen\": \"minimal\",\n",
        "\"session_indicator\": false,\n",
    ] {
        let json = base.replacen("{\n", &format!("{{\n  {forbidden}"), 1);
        let error = parse_white_label_config_json(json.as_bytes()).unwrap_err();
        assert!(
            matches!(error, WhiteLabelLoadError::Json(_)),
            "expected unknown field to fail JSON schema: {forbidden:?} -> {error:?}"
        );
    }

    // Unknown fields inside nested theme/palette objects are rejected too.
    let json = base.replacen(
        "\"accent\": \"#3366ff\",",
        "\"accent\": \"#3366ff\",\n      \"hidden_warning\": \"#000000\",",
        1,
    );
    assert!(matches!(
        parse_white_label_config_json(json.as_bytes()).unwrap_err(),
        WhiteLabelLoadError::Json(_)
    ));
}

#[test]
fn missing_fields_and_bad_values_are_reported() {
    let base = fixture_json();
    let missing = base.replace("  \"schema_version\": 1,\n", "");
    assert!(matches!(
        parse_white_label_config_json(missing.as_bytes()).unwrap_err(),
        WhiteLabelLoadError::Json(_)
    ));

    let unknown_profile = base.replace("\"profile\": \"full\"", "\"profile\": \"mystery\"");
    assert!(matches!(
        parse_white_label_config_json(unknown_profile.as_bytes()).unwrap_err(),
        WhiteLabelLoadError::UnknownProfile(profile) if profile == "mystery"
    ));

    let bad_key = base.replace(
        "\"1234567890abcdef1234567890abcdef\"",
        "\"1234567890abcdef\"",
    );
    assert!(matches!(
        parse_white_label_config_json(bad_key.as_bytes()).unwrap_err(),
        WhiteLabelLoadError::InvalidHex {
            field: "update_signing_key_id",
            ..
        }
    ));

    let external_icon = base.replace(
        "\"assets/brand/acme-icon.png\"",
        "\"https://cdn.example.com/acme-icon.png\"",
    );
    assert!(matches!(
        parse_white_label_config_json(external_icon.as_bytes()).unwrap_err(),
        WhiteLabelLoadError::InvalidConfig(error)
            if error.field() == "icon_asset" && error.rule() == WhiteLabelRule::ExternalUrl
    ));

    let bad_bundle = base.replace("\"com.acme.remote\"", "\"app.airhand.client\"");
    assert!(matches!(
        parse_white_label_config_json(bad_bundle.as_bytes()).unwrap_err(),
        WhiteLabelLoadError::InvalidConfig(error)
            if error.field() == "bundle_id" && error.rule() == WhiteLabelRule::MatchesBase
    ));

    let bad_asset_name = base.replace(
        "\"Acme_Remote_{version}_{profile}_{brand}_{target}\"",
        "\"Acme_Remote_{version}_{brand}_{target}\"",
    );
    assert!(matches!(
        parse_white_label_config_json(bad_asset_name.as_bytes()).unwrap_err(),
        WhiteLabelLoadError::InvalidConfig(error)
            if error.field() == "update_asset_name" && error.rule() == WhiteLabelRule::MissingProfile
    ));
}

#[test]
fn file_loader_enforces_size_and_io_errors() {
    let temp = TempDir::new("loader");
    let too_large = temp.0.join("too-large.json");
    fs::write(&too_large, vec![b' '; MAX_BUILD_SETTING_BYTES as usize + 1]).unwrap();
    assert!(matches!(
        load_white_label_config(&too_large).unwrap_err(),
        WhiteLabelLoadError::TooLarge
    ));
    assert!(matches!(
        load_white_label_config(&temp.0.join("missing.json")).unwrap_err(),
        WhiteLabelLoadError::Io(_)
    ));
    assert!(matches!(
        load_white_label_config(&temp.0).unwrap_err(),
        WhiteLabelLoadError::Io(_)
    ));
}

#[test]
fn local_asset_loader_stays_inside_build_root() {
    let temp = TempDir::new("asset");
    let assets = temp.0.join("assets/brand");
    fs::create_dir_all(&assets).unwrap();
    fs::write(assets.join("acme-icon.png"), b"png-bytes").unwrap();
    fs::write(assets.join("acme-logo.png"), b"png-logo").unwrap();

    assert_eq!(
        load_local_asset(&temp.0, "assets/brand/acme-icon.png", 1024).unwrap(),
        b"png-bytes"
    );
    assert!(matches!(
        load_local_asset(&temp.0, "assets/brand/acme-icon.png", 4).unwrap_err(),
        WhiteLabelLoadError::AssetTooLarge
    ));

    for unsafe_path in [
        "../escape.png",
        "/etc/passwd",
        "https://cdn.example.com/icon.png",
        "assets//icon.png",
        "assets\\icon.png",
        "",
    ] {
        assert!(
            matches!(
                load_local_asset(&temp.0, unsafe_path, 1024).unwrap_err(),
                WhiteLabelLoadError::UnsafeAssetPath(_)
            ),
            "expected unsafe path rejection for {unsafe_path:?}"
        );
    }

    let outside_dir = TempDir::new("outside");
    let outside = outside_dir.0.join("outside.png");
    fs::write(&outside, b"outside").unwrap();
    let symlink = temp.0.join("assets/link.png");
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(&outside, &symlink).unwrap();
        assert!(matches!(
            load_local_asset(&temp.0, "assets/link.png", 1024).unwrap_err(),
            WhiteLabelLoadError::UnsafeAssetPath(_)
        ));
    }
    let _ = outside;
}
