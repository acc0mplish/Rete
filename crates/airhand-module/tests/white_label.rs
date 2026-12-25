//! M4 white-label build setting schema, validation, app-info attribution and
//! P8 branding surface tests (PRD-rest appendix F, PRD-1 section 3 P8).

use airhand_module::entitlement::{
    AppInfo, BASE_APPLICATION_ID, BASE_BUNDLE_ID, BASE_DATA_PATH, BASE_SERVICE_IDENTIFIER,
    BASE_VIRTUAL_DEVICE_IDENTIFIER, BrandTheme, MANUFACTURER, MIT_COPYRIGHT, MIT_LICENSE_NOTICE,
    ThemeBundle, ThemePalette, WHITE_LABEL_SCHEMA_VERSION, WhiteLabelConfig, WhiteLabelRule,
};
use airhand_module::identity::KeyId;
use airhand_module::profile::Profile;

fn palette() -> ThemePalette {
    ThemePalette {
        accent: "#3366ff".to_owned(),
        background: "#ffffff".to_owned(),
        foreground: "#111111".to_owned(),
        surface: "#f5f5f5".to_owned(),
        on_accent: "#ffffff".to_owned(),
        danger: "#cc0000".to_owned(),
    }
}

fn dark_palette() -> ThemePalette {
    ThemePalette {
        accent: "#88aaff".to_owned(),
        background: "#101418".to_owned(),
        foreground: "#f0f0f0".to_owned(),
        surface: "#1c2228".to_owned(),
        on_accent: "#101418".to_owned(),
        danger: "#ff5555".to_owned(),
    }
}

fn key_id() -> KeyId {
    KeyId::from_bytes([0x11; 16])
}

fn valid_config() -> WhiteLabelConfig {
    WhiteLabelConfig {
        schema_version: WHITE_LABEL_SCHEMA_VERSION,
        brand_id: "acme".to_owned(),
        profile: Profile::Full,
        display_name: "Acme Remote".to_owned(),
        icon_asset: "assets/brand/acme-icon.png".to_owned(),
        logo_asset: Some("assets/brand/acme-logo.png".to_owned()),
        theme: ThemeBundle {
            light: palette(),
            dark: dark_palette(),
        },
        bundle_id: "com.acme.remote".to_owned(),
        application_id: "com.acme.remote.android".to_owned(),
        data_path: "acme_remote".to_owned(),
        service_identifier: "Acme_Remote_Service".to_owned(),
        virtual_device_identifier: "acme_remote_display".to_owned(),
        update_channel: "stable-acme-full".to_owned(),
        update_asset_name: "Acme_Remote_{version}_{profile}_{brand}_{target}".to_owned(),
        update_signing_key_id: key_id(),
        default_server: "relay.acme.example:4433".to_owned(),
    }
}

fn assert_invalid(config: &WhiteLabelConfig, field: &str, rule: WhiteLabelRule) {
    let error = config.validate().expect_err("config should be rejected");
    assert_eq!(error.field(), field);
    assert_eq!(error.rule(), rule);
}

#[test]
fn valid_config_passes_and_derives_all_brand_fields() {
    let config = valid_config();
    config.validate().unwrap();

    let theme: BrandTheme = config.brand_theme().unwrap();
    assert_eq!(theme.display_name, "Acme Remote");
    assert_eq!(theme.icon_asset, "assets/brand/acme-icon.png");
    assert_eq!(
        theme.logo_asset.as_deref(),
        Some("assets/brand/acme-logo.png")
    );
    assert_eq!(theme.theme.light.accent, "#3366ff");
    assert_eq!(theme.theme.dark.background, "#101418");

    assert_eq!(
        config
            .render_update_asset_name("1.2.3", "macos-arm64.dmg")
            .as_deref(),
        Some("Acme_Remote_1.2.3_full_acme_macos-arm64.dmg")
    );
    assert!(
        config
            .render_update_asset_name("", "macos-arm64.dmg")
            .is_none()
    );
    assert!(
        config
            .render_update_asset_name("1.2.3/../../evil", "macos-arm64.dmg")
            .is_none()
    );
    assert!(config.render_update_asset_name("1.2.3", "").is_none());

    // Profile-specific channel and template stay bound to the config profile.
    let mut controller = valid_config();
    controller.profile = Profile::Controller;
    controller.update_channel = "stable-acme-controller".to_owned();
    controller.validate().unwrap();
    assert_eq!(
        controller
            .render_update_asset_name("1.2.3", "windows-x64-setup.exe")
            .as_deref(),
        Some("Acme_Remote_1.2.3_controller_acme_windows-x64-setup.exe")
    );
}

#[test]
fn brand_id_rules() {
    let mut config = valid_config();
    config.brand_id.clear();
    assert_invalid(&config, "brand_id", WhiteLabelRule::Empty);

    config.brand_id = "Acme".to_owned();
    assert_invalid(&config, "brand_id", WhiteLabelRule::InvalidFormat);

    config.brand_id = "acme-".to_owned();
    assert_invalid(&config, "brand_id", WhiteLabelRule::InvalidFormat);

    config.brand_id = "a".repeat(33);
    assert_invalid(&config, "brand_id", WhiteLabelRule::TooLong);

    for reserved in ["airhand", "rete", "base", "default"] {
        config.brand_id = reserved.to_owned();
        assert_invalid(&config, "brand_id", WhiteLabelRule::Reserved);
    }
}

#[test]
fn schema_display_name_and_asset_rules() {
    let mut config = valid_config();
    config.schema_version = 2;
    assert_invalid(
        &config,
        "schema_version",
        WhiteLabelRule::UnsupportedVersion,
    );

    config = valid_config();
    config.display_name = "  ".to_owned();
    assert_invalid(&config, "display_name", WhiteLabelRule::Empty);
    config.display_name = " Acme".to_owned();
    assert_invalid(&config, "display_name", WhiteLabelRule::InvalidFormat);
    config.display_name = "Acme\nRemote".to_owned();
    assert_invalid(&config, "display_name", WhiteLabelRule::InvalidFormat);
    config.display_name = "A".repeat(65);
    assert_invalid(&config, "display_name", WhiteLabelRule::TooLong);

    config = valid_config();
    config.icon_asset = "https://cdn.example.com/icon.png".to_owned();
    assert_invalid(&config, "icon_asset", WhiteLabelRule::ExternalUrl);
    config.icon_asset = "data:image/png;base64,AAAA".to_owned();
    assert_invalid(&config, "icon_asset", WhiteLabelRule::ExternalUrl);
    config.icon_asset = "../icon.png".to_owned();
    assert_invalid(&config, "icon_asset", WhiteLabelRule::UnsafePath);
    config.icon_asset = "/etc/icon.png".to_owned();
    assert_invalid(&config, "icon_asset", WhiteLabelRule::UnsafePath);
    config.icon_asset = "assets//icon.png".to_owned();
    assert_invalid(&config, "icon_asset", WhiteLabelRule::UnsafePath);
    config.icon_asset = "assets/icon.gif".to_owned();
    assert_invalid(&config, "icon_asset", WhiteLabelRule::UnsupportedExtension);
    config.icon_asset = "assets/icon.png".to_owned();
    config.logo_asset = Some("https://cdn.example.com/logo.svg".to_owned());
    assert_invalid(&config, "logo_asset", WhiteLabelRule::ExternalUrl);
}

#[test]
fn color_theme_rules() {
    let mut config = valid_config();
    config.theme.light.accent = "3366ff".to_owned();
    assert_invalid(&config, "theme.light.accent", WhiteLabelRule::InvalidColor);

    config = valid_config();
    config.theme.dark.on_accent = "#12345g".to_owned();
    assert_invalid(
        &config,
        "theme.dark.on_accent",
        WhiteLabelRule::InvalidColor,
    );

    config = valid_config();
    config.theme.dark.danger = "#1234567".to_owned();
    assert_invalid(&config, "theme.dark.danger", WhiteLabelRule::InvalidColor);
}

#[test]
fn identifier_rules_bind_brand_and_differ_from_base() {
    let mut config = valid_config();
    config.bundle_id = BASE_BUNDLE_ID.to_owned();
    assert_invalid(&config, "bundle_id", WhiteLabelRule::MatchesBase);
    config.bundle_id = "single".to_owned();
    assert_invalid(&config, "bundle_id", WhiteLabelRule::InvalidFormat);
    config.bundle_id = "com.other.remote".to_owned();
    assert_invalid(&config, "bundle_id", WhiteLabelRule::MissingBrand);
    config.bundle_id = "com.acme..remote".to_owned();
    assert_invalid(&config, "bundle_id", WhiteLabelRule::InvalidFormat);

    config = valid_config();
    config.application_id = BASE_APPLICATION_ID.to_owned();
    assert_invalid(&config, "application_id", WhiteLabelRule::MatchesBase);
    config.application_id = "com.other.remote".to_owned();
    assert_invalid(&config, "application_id", WhiteLabelRule::MissingBrand);

    config = valid_config();
    config.data_path = BASE_DATA_PATH.to_owned();
    assert_invalid(&config, "data_path", WhiteLabelRule::MatchesBase);
    config.data_path = "other-remote".to_owned();
    assert_invalid(&config, "data_path", WhiteLabelRule::MissingBrand);
    config.data_path = "acme-remote".to_owned();
    assert_invalid(&config, "data_path", WhiteLabelRule::MissingBrand);
    config.data_path = "acme_remote.".to_owned();
    assert_invalid(&config, "data_path", WhiteLabelRule::InvalidFormat);
    config.data_path = "acme/remote".to_owned();
    assert_invalid(&config, "data_path", WhiteLabelRule::InvalidFormat);
    config.data_path.clear();
    assert_invalid(&config, "data_path", WhiteLabelRule::Empty);

    config = valid_config();
    config.service_identifier = BASE_SERVICE_IDENTIFIER.to_owned();
    assert_invalid(&config, "service_identifier", WhiteLabelRule::MatchesBase);
    config.service_identifier = "Other-Service".to_owned();
    assert_invalid(&config, "service_identifier", WhiteLabelRule::MissingBrand);
    config.service_identifier = "Acme service".to_owned();
    assert_invalid(&config, "service_identifier", WhiteLabelRule::InvalidFormat);

    config = valid_config();
    config.virtual_device_identifier = BASE_VIRTUAL_DEVICE_IDENTIFIER.to_owned();
    assert_invalid(
        &config,
        "virtual_device_identifier",
        WhiteLabelRule::MatchesBase,
    );
    config.virtual_device_identifier = "other-display".to_owned();
    assert_invalid(
        &config,
        "virtual_device_identifier",
        WhiteLabelRule::MissingBrand,
    );
    config.virtual_device_identifier = "acme/display".to_owned();
    assert_invalid(
        &config,
        "virtual_device_identifier",
        WhiteLabelRule::InvalidFormat,
    );
    config.virtual_device_identifier = "acme_display".to_owned();
    config.validate().unwrap();

    // The second identifier segment fixes the brand so two brands cannot share
    // the same bundle ID.
    config = valid_config();
    config.brand_id = "com".to_owned();
    config.bundle_id = "com.acme.remote".to_owned();
    assert_invalid(&config, "bundle_id", WhiteLabelRule::MissingBrand);

    // A brand with a hyphen owns the hyphenated name; the shorter brand "acme"
    // cannot use the same single name (rejected above).
    config = valid_config();
    config.brand_id = "acme-remote".to_owned();
    config.bundle_id = "com.acme-remote.remote".to_owned();
    config.application_id = "com.acme-remote.remote.android".to_owned();
    config.data_path = "acme-remote".to_owned();
    config.service_identifier = "acme-remote_service".to_owned();
    config.virtual_device_identifier = "acme-remote_display".to_owned();
    config.update_channel = "stable-acme-remote-full".to_owned();
    config.default_server = "relay.acme-remote.example:4433".to_owned();
    config.validate().unwrap();
}

#[test]
fn windows_reserved_names_are_rejected() {
    let mut config = valid_config();
    config.brand_id = "con".to_owned();
    config.bundle_id = "com.con.remote".to_owned();
    config.application_id = "com.con.remote.android".to_owned();
    config.data_path = "con".to_owned();
    config.service_identifier = "con_service".to_owned();
    config.virtual_device_identifier = "con_display".to_owned();
    config.update_channel = "stable-con-full".to_owned();
    config.default_server = "relay.con.example:4433".to_owned();
    assert_invalid(&config, "data_path", WhiteLabelRule::ReservedName);

    config.data_path = "con_data".to_owned();
    config.service_identifier = "nul".to_owned();
    assert_invalid(&config, "service_identifier", WhiteLabelRule::ReservedName);
    config.service_identifier = "con_service".to_owned();
    config.virtual_device_identifier = "COM1.old".to_owned();
    assert_invalid(
        &config,
        "virtual_device_identifier",
        WhiteLabelRule::ReservedName,
    );
}

#[test]
fn update_channel_asset_template_and_key_rules() {
    let mut config = valid_config();
    config.update_channel = "stable-acme-controller".to_owned();
    assert_invalid(&config, "update_channel", WhiteLabelRule::MissingProfile);
    config.update_channel = "stable-beta-full".to_owned();
    assert_invalid(&config, "update_channel", WhiteLabelRule::MissingBrand);
    config.update_channel = "nightly-acme-full".to_owned();
    assert_invalid(&config, "update_channel", WhiteLabelRule::InvalidFormat);
    config.update_channel.clear();
    assert_invalid(&config, "update_channel", WhiteLabelRule::Empty);
    config.update_channel = "prerelease-acme-full".to_owned();
    config.validate().unwrap();

    config = valid_config();
    config.update_asset_name = "Acme_Remote_{version}_{profile}_{target}".to_owned();
    assert_invalid(&config, "update_asset_name", WhiteLabelRule::MissingBrand);
    config.update_asset_name = "Acme_Remote_{version}_{brand}_{target}".to_owned();
    assert_invalid(&config, "update_asset_name", WhiteLabelRule::MissingProfile);
    config.update_asset_name = "Acme_Remote_{profile}_{brand}_{target}".to_owned();
    assert_invalid(&config, "update_asset_name", WhiteLabelRule::MissingVersion);
    config.update_asset_name = "Acme_Remote_{version}_{profile}_{brand}".to_owned();
    assert_invalid(&config, "update_asset_name", WhiteLabelRule::MissingTarget);
    config.update_asset_name = "Acme_{version}_{profile}_{brand}_{target}_{brand}".to_owned();
    assert_invalid(
        &config,
        "update_asset_name",
        WhiteLabelRule::DuplicatePlaceholder,
    );
    config.update_asset_name = "Acme_{version}_{profile}_{brand}_{target}_{arch}".to_owned();
    assert_invalid(
        &config,
        "update_asset_name",
        WhiteLabelRule::UnknownPlaceholder,
    );
    config.update_asset_name = "Acme/{version}_{profile}_{brand}_{target}".to_owned();
    assert_invalid(&config, "update_asset_name", WhiteLabelRule::InvalidFormat);
    config.update_asset_name = "Acme_{brand}{version}_{profile}_{target}".to_owned();
    assert_invalid(
        &config,
        "update_asset_name",
        WhiteLabelRule::PlaceholderBoundary,
    );
    config.update_asset_name = "Acme-{brand}_{version}_{profile}_{target}".to_owned();
    assert_invalid(
        &config,
        "update_asset_name",
        WhiteLabelRule::PlaceholderBoundary,
    );
    config.update_asset_name.clear();
    assert_invalid(&config, "update_asset_name", WhiteLabelRule::Empty);

    config = valid_config();
    config.update_signing_key_id = KeyId::from_bytes([0; 16]);
    assert_invalid(&config, "update_signing_key_id", WhiteLabelRule::ZeroKey);
}

#[test]
fn default_server_rules() {
    let mut config = valid_config();
    config.default_server.clear();
    assert_invalid(&config, "default_server", WhiteLabelRule::Empty);
    config.default_server = ":4433".to_owned();
    assert_invalid(&config, "default_server", WhiteLabelRule::MissingHost);
    config.default_server = "relay.acme.example:0".to_owned();
    assert_invalid(&config, "default_server", WhiteLabelRule::InvalidPort);
    config.default_server = "relay.acme.example:65536".to_owned();
    assert_invalid(&config, "default_server", WhiteLabelRule::InvalidPort);
    config.default_server = "relay.acme.example:abc".to_owned();
    assert_invalid(&config, "default_server", WhiteLabelRule::InvalidPort);
    config.default_server = "https://relay.acme.example".to_owned();
    assert_invalid(&config, "default_server", WhiteLabelRule::InvalidFormat);
    config.default_server = "relay.acme.example/path".to_owned();
    assert_invalid(&config, "default_server", WhiteLabelRule::InvalidFormat);
    config.default_server = "relay..example".to_owned();
    assert_invalid(&config, "default_server", WhiteLabelRule::InvalidFormat);
    config.default_server = "[]".to_owned();
    assert_invalid(&config, "default_server", WhiteLabelRule::MissingHost);
    for invalid_ipv6 in ["[:]", "[:::]", "[1:2]", "[abc]", "[1:2:3:4:5:6:7:8:9]"] {
        config.default_server = invalid_ipv6.to_owned();
        assert_invalid(&config, "default_server", WhiteLabelRule::InvalidFormat);
    }
    for server in [
        "relay.acme.example",
        "relay.acme.example:65535",
        "[2001:db8::1]:4433",
        "[::1]",
    ] {
        config.default_server = server.to_owned();
        config.validate().unwrap();
    }
}

#[test]
fn app_info_always_carries_attribution_mit_and_real_identifiers() {
    let base = AppInfo::base("0.5.7");
    assert_eq!(base.product_name, "Airhand");
    assert_eq!(base.manufacturer, MANUFACTURER);
    assert_eq!(base.manufacturer, "sqlpxc");
    assert_eq!(base.mit_copyright, MIT_COPYRIGHT);
    assert!(base.mit_copyright.contains("sqlpxc"));
    assert_eq!(base.mit_license_notice, MIT_LICENSE_NOTICE);
    assert!(base.mit_license_notice.contains("MIT License"));
    assert!(
        base.mit_license_notice
            .contains("Permission is hereby granted")
    );
    assert!(
        base.mit_license_notice
            .contains("Copyright (c) 2026 sqlpxc")
    );
    assert_eq!(base.bundle_id, BASE_BUNDLE_ID);
    assert_eq!(base.application_id, BASE_APPLICATION_ID);
    assert_eq!(base.data_path, BASE_DATA_PATH);
    assert_eq!(base.service_identifier, BASE_SERVICE_IDENTIFIER);
    assert_eq!(
        base.virtual_device_identifier,
        BASE_VIRTUAL_DEVICE_IDENTIFIER
    );
    assert!(base.brand_id.is_none());
    assert!(base.default_server.is_none());

    let config = valid_config();
    let info = config.app_info("0.5.7").unwrap();
    assert_eq!(info.product_name, "Acme Remote");
    assert_eq!(info.manufacturer, MANUFACTURER);
    assert_eq!(info.mit_copyright, MIT_COPYRIGHT);
    assert_eq!(info.mit_license_notice, MIT_LICENSE_NOTICE);
    assert_eq!(info.bundle_id, "com.acme.remote");
    assert_eq!(info.application_id, "com.acme.remote.android");
    assert_eq!(info.data_path, "acme_remote");
    assert_eq!(info.service_identifier, "Acme_Remote_Service");
    assert_eq!(info.virtual_device_identifier, "acme_remote_display");
    assert_eq!(info.brand_id.as_deref(), Some("acme"));
    assert_eq!(
        info.default_server.as_deref(),
        Some("relay.acme.example:4433")
    );
    // Branding cannot drop or rewrite attribution even with a brand-like
    // display name.
    let mut lookalike = valid_config();
    lookalike.display_name = "Airhand".to_owned();
    let lookalike_info = lookalike.app_info("0.5.7").unwrap();
    assert_eq!(lookalike_info.product_name, "Airhand");
    assert_eq!(lookalike_info.manufacturer, MANUFACTURER);
    assert_eq!(lookalike_info.mit_license_notice, MIT_LICENSE_NOTICE);
    assert_eq!(lookalike_info.bundle_id, "com.acme.remote");
}

#[test]
fn brand_theme_is_display_only_p8_surface() {
    let config = valid_config();
    let theme = config.brand_theme().unwrap();
    // Only the display fields are sourced from the brand config.
    assert_eq!(theme.display_name, config.display_name);
    assert_eq!(theme.icon_asset, config.icon_asset);
    assert_eq!(theme.logo_asset, config.logo_asset);
    assert_eq!(theme.theme, config.theme);
    // Actual identifiers remain on AppInfo, not on the branding surface.
    let info = config.app_info("0.5.7").unwrap();
    assert_ne!(theme.display_name, info.bundle_id);
    assert_eq!(info.manufacturer, "sqlpxc");
    assert!(info.mit_license_notice.contains("MIT License"));

    let mut invalid = valid_config();
    invalid.icon_asset = "https://cdn.example.com/icon.png".to_owned();
    assert_eq!(invalid.brand_theme().unwrap_err().field(), "icon_asset");
    assert_eq!(
        invalid.brand_theme().unwrap_err().rule(),
        WhiteLabelRule::ExternalUrl
    );
}
