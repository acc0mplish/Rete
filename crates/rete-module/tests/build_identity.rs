//! Base desktop build identity schema and validation tests.

use rete_module::entitlement::{
    BUILD_IDENTITY_SCHEMA_VERSION, BuildIdentityConfig, BuildIdentityRule,
};

fn valid() -> BuildIdentityConfig {
    BuildIdentityConfig {
        schema_version: BUILD_IDENTITY_SCHEMA_VERSION,
        product_name: "Rete".to_owned(),
        bundle_id: "app.airhand.client".to_owned(),
        application_id: "app.airhand.android".to_owned(),
        data_path: "airhand".to_owned(),
        service_identifier: "Airhand".to_owned(),
        virtual_device_identifier: "airhand-virtual-display".to_owned(),
        default_server: "127.0.0.1:4433".to_owned(),
        update_channel_prefix: "stable".to_owned(),
        update_asset_name: "Airhand_{version}_{profile}_{target}".to_owned(),
    }
}

fn assert_invalid(config: &BuildIdentityConfig, field: &str, rule: BuildIdentityRule) {
    let error = config.validate().expect_err("config should be rejected");
    assert_eq!(error.field(), field);
    assert_eq!(error.rule(), rule);
}

#[test]
fn base_identity_matches_current_values_and_renders_assets() {
    let config = valid();
    config.validate().unwrap();
    assert!(!config.default_update_prerelease());
    assert_eq!(
        config
            .render_update_asset_name("1.2.3", "macos-arm64.dmg", "full")
            .as_deref(),
        Some("Airhand_1.2.3_full_macos-arm64.dmg")
    );
    assert_eq!(
        config
            .render_update_asset_name("1.2.3", "windows-x64-setup.exe", "controller")
            .as_deref(),
        Some("Airhand_1.2.3_controller_windows-x64-setup.exe")
    );
    assert_eq!(
        config
            .render_update_asset_name("1.2.3-rc.4", "android.apk", "agent")
            .as_deref(),
        Some("Airhand_1.2.3-rc.4_agent_android.apk")
    );
    assert!(
        config
            .render_update_asset_name("", "macos-arm64.dmg", "full")
            .is_none()
    );
    assert!(
        config
            .render_update_asset_name("1.2.3/../../evil", "macos-arm64.dmg", "full")
            .is_none()
    );
    assert!(
        config
            .render_update_asset_name("1.2.3", "", "full")
            .is_none()
    );
    assert!(
        config
            .render_update_asset_name("1.2.3", "macos-arm64.dmg", "bad/profile")
            .is_none()
    );

    // A legacy template without {profile} stays valid and ignores the profile.
    let mut legacy = valid();
    legacy.update_asset_name = "Airhand_{version}_{target}".to_owned();
    legacy.validate().unwrap();
    assert_eq!(
        legacy
            .render_update_asset_name("1.2.3", "macos-arm64.dmg", "controller")
            .as_deref(),
        Some("Airhand_1.2.3_macos-arm64.dmg")
    );
    assert_eq!(
        legacy
            .render_update_asset_name("1.2.3", "macos-arm64.dmg", "bad/profile")
            .as_deref(),
        Some("Airhand_1.2.3_macos-arm64.dmg")
    );

    let mut prerelease = valid();
    prerelease.update_channel_prefix = "prerelease".to_owned();
    prerelease.validate().unwrap();
    assert!(prerelease.default_update_prerelease());
}

#[test]
fn required_identity_fields_are_validated() {
    let mut config = valid();
    config.schema_version = 2;
    assert_invalid(
        &config,
        "schema_version",
        BuildIdentityRule::UnsupportedVersion,
    );

    let mut config = valid();
    config.product_name.clear();
    assert_invalid(&config, "product_name", BuildIdentityRule::Empty);

    let mut config = valid();
    config.product_name = " Rete".to_owned();
    assert_invalid(&config, "product_name", BuildIdentityRule::InvalidFormat);

    let mut config = valid();
    config.bundle_id = "airhand".to_owned();
    assert_invalid(&config, "bundle_id", BuildIdentityRule::InvalidFormat);

    let mut config = valid();
    config.application_id = "app..android".to_owned();
    assert_invalid(&config, "application_id", BuildIdentityRule::InvalidFormat);

    let mut config = valid();
    config.data_path = "CON".to_owned();
    assert_invalid(&config, "data_path", BuildIdentityRule::ReservedName);

    let mut config = valid();
    config.data_path = "airhand.".to_owned();
    assert_invalid(&config, "data_path", BuildIdentityRule::InvalidFormat);

    let mut config = valid();
    config.service_identifier = "bad name".to_owned();
    assert_invalid(
        &config,
        "service_identifier",
        BuildIdentityRule::InvalidFormat,
    );

    let mut config = valid();
    config.virtual_device_identifier.clear();
    assert_invalid(
        &config,
        "virtual_device_identifier",
        BuildIdentityRule::Empty,
    );
}

#[test]
fn default_server_channel_prefix_and_asset_template_are_strict() {
    for (value, rule) in [
        ("", BuildIdentityRule::Empty),
        (":4433", BuildIdentityRule::MissingHost),
        ("relay.example:0", BuildIdentityRule::InvalidPort),
        ("relay.example:65536", BuildIdentityRule::InvalidPort),
        ("https://relay.example", BuildIdentityRule::InvalidFormat),
        ("relay.example/path", BuildIdentityRule::InvalidFormat),
        ("relay..example", BuildIdentityRule::InvalidFormat),
        ("[not-ipv6]:4433", BuildIdentityRule::InvalidFormat),
        ("[::1]:0", BuildIdentityRule::InvalidPort),
    ] {
        let mut config = valid();
        config.default_server = value.to_owned();
        assert_invalid(&config, "default_server", rule);
    }
    for server in ["relay.example:4433", "[::1]:4433", "[::1]", "relay.example"] {
        let mut config = valid();
        config.default_server = server.to_owned();
        config.validate().unwrap();
    }

    let mut config = valid();
    config.update_channel_prefix = "beta".to_owned();
    assert_invalid(
        &config,
        "update_channel_prefix",
        BuildIdentityRule::InvalidChannelPrefix,
    );
    config.update_channel_prefix.clear();
    assert_invalid(&config, "update_channel_prefix", BuildIdentityRule::Empty);

    for (template, rule) in [
        ("", BuildIdentityRule::Empty),
        ("Airhand_{version}", BuildIdentityRule::MissingTarget),
        ("Airhand_{target}", BuildIdentityRule::MissingVersion),
        (
            "Airhand_{version}_{version}_{target}",
            BuildIdentityRule::DuplicatePlaceholder,
        ),
        (
            "Airhand_{version}_{brand}_{target}",
            BuildIdentityRule::UnknownPlaceholder,
        ),
        (
            "Airhand_{version}{target}",
            BuildIdentityRule::PlaceholderBoundary,
        ),
        (
            "dir/Airhand_{version}_{target}",
            BuildIdentityRule::InvalidFormat,
        ),
        (
            "Airhand_{version}_{profile}_{profile}_{target}",
            BuildIdentityRule::DuplicatePlaceholder,
        ),
        (
            "Airhand_{version}_{profile}_{brand}_{target}",
            BuildIdentityRule::UnknownPlaceholder,
        ),
        (
            "Airhand_{version}-{profile}_{target}",
            BuildIdentityRule::PlaceholderBoundary,
        ),
        (
            "Airhand_{version}_{profile}x_{target}",
            BuildIdentityRule::PlaceholderBoundary,
        ),
    ] {
        let mut config = valid();
        config.update_asset_name = template.to_owned();
        assert_invalid(&config, "update_asset_name", rule);
    }
}

#[test]
fn profile_qualified_asset_names_do_not_collide_across_profiles() {
    let config = valid();
    config.validate().unwrap();
    let targets = [
        "windows-x64-setup.exe",
        "macos-arm64.dmg",
        "macos-x64.dmg",
        "linux-x64.deb",
        "linux-arm64.deb",
        "android.apk",
    ];
    let mut seen = std::collections::BTreeSet::new();
    for profile in ["full", "controller", "agent"] {
        for target in targets {
            let name = config
                .render_update_asset_name("1.2.3", target, profile)
                .expect("valid asset name");
            assert!(
                name.contains(&format!("_{profile}_")),
                "missing profile in {name}"
            );
            assert!(seen.insert(name), "collision across profiles");
        }
    }
    assert_eq!(seen.len(), 18);
}
