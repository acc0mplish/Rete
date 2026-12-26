//! Build-time product identity and white-label defaults.
//!
//! `client/src-tauri/build.rs` validates the checked-in base desktop build
//! identity (`client/build-identity.json`) and one optional white-label build
//! setting through the M4 loaders, then writes the constants included below
//! into `OUT_DIR`. White-label values take precedence; when no white-label
//! build setting is supplied every white-label value is `None` and the
//! generated base identity constants apply.

use rete_module::entitlement::{AppInfo, MANUFACTURER, MIT_COPYRIGHT, MIT_LICENSE_NOTICE};

/// Validated white-label build data embedded by the build script.
#[allow(dead_code)]
pub(crate) struct WhiteLabelData {
    pub brand_id: &'static str,
    pub profile: &'static str,
    pub product_name: &'static str,
    pub icon_asset: &'static str,
    pub logo_asset: Option<&'static str>,
    pub bundle_id: &'static str,
    pub application_id: &'static str,
    pub data_path: &'static str,
    pub service_identifier: &'static str,
    pub virtual_device_identifier: &'static str,
    pub update_channel: &'static str,
    pub update_asset_name: &'static str,
    pub update_signing_key_id: &'static str,
    pub default_server: &'static str,
}

include!(concat!(env!("OUT_DIR"), "/base_identity.rs"));
include!(concat!(env!("OUT_DIR"), "/white_label.rs"));

/// Desktop bundle identifier used by the build.
pub(crate) const BUNDLE_ID: &str = match WHITE_LABEL_BUNDLE_ID {
    Some(value) => value,
    None => BASE_BUNDLE_ID,
};

/// Android application identifier reported in app-info.
pub(crate) const APPLICATION_ID: &str = match WHITE_LABEL_APPLICATION_ID {
    Some(value) => value,
    None => BASE_APPLICATION_ID,
};

/// Config/data directory name used by the build.
pub(crate) const DATA_PATH: &str = match WHITE_LABEL_DATA_PATH {
    Some(value) => value,
    None => BASE_DATA_PATH,
};

/// Windows service identifier used by the build.
pub(crate) const SERVICE_IDENTIFIER: &str = match WHITE_LABEL_SERVICE_IDENTIFIER {
    Some(value) => value,
    None => BASE_SERVICE_IDENTIFIER,
};

/// Virtual display identifier reported in app-info.
pub(crate) const VIRTUAL_DEVICE_IDENTIFIER: &str = match WHITE_LABEL_VIRTUAL_DEVICE_IDENTIFIER {
    Some(value) => value,
    None => BASE_VIRTUAL_DEVICE_IDENTIFIER,
};

/// Product display name used for window titles and fallbacks.
pub(crate) const PRODUCT_NAME: &str = match WHITE_LABEL_PRODUCT_NAME {
    Some(value) => value,
    None => BASE_PRODUCT_NAME,
};

/// Whether the compiled build embeds a validated white-label build setting.
pub(crate) const WHITE_LABEL_BUILD: bool = WHITE_LABEL_PRESENT;

/// App-info data for the compiled build (base or white-label).
pub(crate) fn app_info(version: &str) -> AppInfo {
    app_info_for(version, WHITE_LABEL_DATA.as_ref())
}

/// App-info data for an explicit optional white-label build data set.
pub(crate) fn app_info_for(version: &str, white_label: Option<&WhiteLabelData>) -> AppInfo {
    let Some(data) = white_label else {
        return AppInfo {
            product_name: BASE_PRODUCT_NAME.to_owned(),
            version: version.to_owned(),
            manufacturer: MANUFACTURER,
            mit_copyright: MIT_COPYRIGHT,
            mit_license_notice: MIT_LICENSE_NOTICE,
            bundle_id: BASE_BUNDLE_ID.to_owned(),
            application_id: BASE_APPLICATION_ID.to_owned(),
            data_path: BASE_DATA_PATH.to_owned(),
            service_identifier: BASE_SERVICE_IDENTIFIER.to_owned(),
            virtual_device_identifier: BASE_VIRTUAL_DEVICE_IDENTIFIER.to_owned(),
            brand_id: None,
            default_server: None,
        };
    };
    AppInfo {
        product_name: data.product_name.to_owned(),
        version: version.to_owned(),
        manufacturer: MANUFACTURER,
        mit_copyright: MIT_COPYRIGHT,
        mit_license_notice: MIT_LICENSE_NOTICE,
        bundle_id: data.bundle_id.to_owned(),
        application_id: data.application_id.to_owned(),
        data_path: data.data_path.to_owned(),
        service_identifier: data.service_identifier.to_owned(),
        virtual_device_identifier: data.virtual_device_identifier.to_owned(),
        brand_id: Some(data.brand_id.to_owned()),
        default_server: Some(data.default_server.to_owned()),
    }
}

/// Renders the update asset name for this build.
pub(crate) fn update_asset_name(version: &str, suffix: &str) -> String {
    update_asset_name_for(version, suffix, WHITE_LABEL_DATA.as_ref())
}

/// Renders the update asset name for an explicit optional white-label data set.
pub(crate) fn update_asset_name_for(
    version: &str,
    suffix: &str,
    white_label: Option<&WhiteLabelData>,
) -> String {
    update_asset_names_for(version, suffix, white_label, BASE_PROFILE)
        .into_iter()
        .next()
        .expect("an update asset name is always rendered")
}

/// Candidate update asset names for this build, canonical profile-qualified
/// name first. Base `full` builds also accept the legacy profile-less name and
/// one-major legacy `Airhand_*` aliases for the compiled profile;
/// `controller`/`agent` builds and branded builds only accept their own name.
pub(crate) fn update_asset_names(version: &str, suffix: &str) -> Vec<String> {
    update_asset_names_for(version, suffix, WHITE_LABEL_DATA.as_ref(), BASE_PROFILE)
}

/// Legacy Airhand asset template kept for one major after the rename gate.
/// Only the compiled profile's names are accepted (`full` also accepts the
/// legacy profile-less name); other profiles are never substituted.
const LEGACY_UPDATE_ASSET_TEMPLATE: &str = "Airhand_{version}_{profile}_{target}";

pub(crate) fn update_asset_names_for(
    version: &str,
    suffix: &str,
    white_label: Option<&WhiteLabelData>,
    base_profile: &str,
) -> Vec<String> {
    match white_label {
        Some(data) => vec![data
            .update_asset_name
            .replace("{brand}", data.brand_id)
            .replace("{profile}", data.profile)
            .replace("{version}", version)
            .replace("{target}", suffix)],
        None => {
            let mut names = rete_entitlement::render_base_asset_names(
                BASE_UPDATE_ASSET_TEMPLATE,
                version,
                suffix,
                base_profile,
            );
            for legacy in rete_entitlement::render_base_asset_names(
                LEGACY_UPDATE_ASSET_TEMPLATE,
                version,
                suffix,
                base_profile,
            ) {
                if !names.contains(&legacy) {
                    names.push(legacy);
                }
            }
            names
        }
    }
}

/// Whether the compiled build's default update channel is prerelease.
pub(crate) const fn default_update_prerelease() -> bool {
    if WHITE_LABEL_PRESENT {
        WHITE_LABEL_UPDATE_PRERELEASE
    } else {
        BASE_UPDATE_PRERELEASE
    }
}

/// Update channel prefix configured for the base desktop build, or derived
/// from the embedded white-label channel.
#[cfg_attr(not(test), allow(dead_code))]
pub(crate) fn update_channel_prefix() -> &'static str {
    match WHITE_LABEL_UPDATE_CHANNEL {
        Some(channel) => {
            if channel.starts_with("prerelease-") {
                "prerelease"
            } else {
                "stable"
            }
        }
        None => BASE_UPDATE_CHANNEL_PREFIX,
    }
}

/// Brand/profile-qualified update channel carried by the build, if white-label.
#[cfg_attr(not(test), allow(dead_code))]
pub(crate) const fn white_label_update_channel() -> Option<&'static str> {
    WHITE_LABEL_UPDATE_CHANNEL
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture() -> WhiteLabelData {
        WhiteLabelData {
            brand_id: "acme",
            profile: "full",
            product_name: "Acme Remote",
            icon_asset: "assets/brand/acme-icon.png",
            logo_asset: Some("assets/brand/acme-logo.png"),
            bundle_id: "com.acme.remote",
            application_id: "com.acme.remote.android",
            data_path: "acme_remote",
            service_identifier: "Acme_Remote_Service",
            virtual_device_identifier: "acme_remote_display",
            update_channel: "stable-acme-full",
            update_asset_name: "Acme_Remote_{version}_{profile}_{brand}_{target}",
            update_signing_key_id: "1234567890abcdef1234567890abcdef",
            default_server: "relay.acme.example:4433",
        }
    }

    #[test]
    fn base_build_identity_matches_existing_defaults() {
        if WHITE_LABEL_BUILD {
            assert_eq!(BUNDLE_ID, WHITE_LABEL_BUNDLE_ID.unwrap());
            assert_eq!(PRODUCT_NAME, WHITE_LABEL_PRODUCT_NAME.unwrap());
            assert_eq!(white_label_update_channel(), WHITE_LABEL_UPDATE_CHANNEL);
            assert!(app_info("0.5.7").brand_id.is_some());
            return;
        }
        assert_eq!(BUNDLE_ID, "app.airhand.client");
        assert_eq!(APPLICATION_ID, "app.airhand.android");
        assert_eq!(DATA_PATH, "airhand");
        assert_eq!(SERVICE_IDENTIFIER, "Airhand");
        assert_eq!(VIRTUAL_DEVICE_IDENTIFIER, "airhand-virtual-display");
        assert_eq!(PRODUCT_NAME, "Rete");
        assert_eq!(BASE_UPDATE_CHANNEL_PREFIX, "stable");
        assert_eq!(
            BASE_UPDATE_ASSET_TEMPLATE,
            "Rete_{version}_{profile}_{target}"
        );
        assert!(matches!(BASE_PROFILE, "full" | "controller" | "agent"));
        assert_eq!(update_channel_prefix(), "stable");
        assert!(!default_update_prerelease());
        assert_eq!(white_label_update_channel(), None);

        let info = app_info_for("0.5.7", None);
        let base = AppInfo::base("0.5.7");
        assert_eq!(info, base);
        assert_eq!(info.product_name, "Rete");
        assert_eq!(info.brand_id, None);
        assert_eq!(info.default_server, None);
        assert_eq!(
            update_asset_name_for("1.2.3", "macos-arm64.dmg", None),
            format!("Rete_1.2.3_{BASE_PROFILE}_macos-arm64.dmg")
        );
        let names = update_asset_names_for("1.2.3", "macos-arm64.dmg", None, "full");
        assert_eq!(
            names,
            [
                "Rete_1.2.3_full_macos-arm64.dmg",
                "Rete_1.2.3_macos-arm64.dmg",
                "Airhand_1.2.3_full_macos-arm64.dmg",
                "Airhand_1.2.3_macos-arm64.dmg"
            ]
        );
        assert_eq!(
            update_asset_names_for("1.2.3", "macos-arm64.dmg", None, "controller"),
            [
                "Rete_1.2.3_controller_macos-arm64.dmg",
                "Airhand_1.2.3_controller_macos-arm64.dmg"
            ]
        );
        assert_eq!(
            update_asset_names_for("1.2.3", "macos-arm64.dmg", None, "agent"),
            [
                "Rete_1.2.3_agent_macos-arm64.dmg",
                "Airhand_1.2.3_agent_macos-arm64.dmg"
            ]
        );
        // No other profile is ever selected as a fallback.
        for profile in ["full", "controller", "agent"] {
            let rendered = update_asset_names_for("1.2.3", "macos-arm64.dmg", None, profile);
            let rete_profile = format!("Rete_1.2.3_{profile}_macos-arm64.dmg");
            let legacy_airhand_profile = format!("Airhand_1.2.3_{profile}_macos-arm64.dmg");
            assert!(rendered.iter().all(|name| {
                let name = name.as_str();
                name == rete_profile.as_str()
                    || name == legacy_airhand_profile.as_str()
                    || (profile == "full" && name == "Rete_1.2.3_macos-arm64.dmg")
                    || (profile == "full" && name == "Airhand_1.2.3_macos-arm64.dmg")
            }));
        }
    }

    #[test]
    fn base_identity_constants_match_checked_in_build_setting() {
        let raw: serde_json::Value =
            serde_json::from_str(include_str!("../../../build-identity.json")).unwrap();
        assert_eq!(raw["schema_version"], 1);
        assert_eq!(raw["product_name"], BASE_PRODUCT_NAME);
        assert_eq!(raw["bundle_id"], BASE_BUNDLE_ID);
        assert_eq!(raw["application_id"], BASE_APPLICATION_ID);
        assert_eq!(raw["data_path"], BASE_DATA_PATH);
        assert_eq!(raw["service_identifier"], BASE_SERVICE_IDENTIFIER);
        assert_eq!(
            raw["virtual_device_identifier"],
            BASE_VIRTUAL_DEVICE_IDENTIFIER
        );
        assert_eq!(raw["default_server"], BASE_DEFAULT_SERVER);
        assert_eq!(raw["update_channel_prefix"], BASE_UPDATE_CHANNEL_PREFIX);
        assert_eq!(raw["update_asset_name"], BASE_UPDATE_ASSET_TEMPLATE);
    }

    #[test]
    fn white_label_build_data_overrides_identity_without_touching_p8_attribution() {
        let data = fixture();
        let info = app_info_for("0.5.7", Some(&data));
        assert_eq!(info.product_name, "Acme Remote");
        assert_eq!(info.version, "0.5.7");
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
        assert_eq!(
            update_asset_name_for("1.2.3", "macos-arm64.dmg", Some(&data)),
            "Acme_Remote_1.2.3_full_acme_macos-arm64.dmg"
        );
    }
}
