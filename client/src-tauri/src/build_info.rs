//! Build-time product identity and white-label defaults.
//!
//! `client/src-tauri/build.rs` validates one optional white-label build
//! setting through `airhand_entitlement::load_white_label_config` and writes
//! the constants included below into `OUT_DIR`. When no build setting is
//! supplied every white-label value is `None`, and the base product values in
//! `airhand_module::entitlement` apply unchanged.

use airhand_module::entitlement::{
    AppInfo, BASE_APPLICATION_ID, BASE_BUNDLE_ID, BASE_DATA_PATH, BASE_DISPLAY_NAME,
    BASE_SERVICE_IDENTIFIER, BASE_VIRTUAL_DEVICE_IDENTIFIER, MANUFACTURER, MIT_COPYRIGHT,
    MIT_LICENSE_NOTICE,
};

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
    None => BASE_DISPLAY_NAME,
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
        return AppInfo::base(version);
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
    match white_label {
        Some(data) => data
            .update_asset_name
            .replace("{brand}", data.brand_id)
            .replace("{profile}", data.profile)
            .replace("{version}", version)
            .replace("{target}", suffix),
        None => format!("Airhand_{version}_{suffix}"),
    }
}

/// Whether the compiled white-label channel defaults to prerelease updates.
pub(crate) const fn default_update_prerelease() -> bool {
    WHITE_LABEL_UPDATE_PRERELEASE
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
        assert_eq!(PRODUCT_NAME, "Airhand");
        assert!(!default_update_prerelease());
        assert_eq!(white_label_update_channel(), None);

        let info = app_info_for("0.5.7", None);
        let base = AppInfo::base("0.5.7");
        assert_eq!(info, base);
        assert_eq!(info.product_name, "Airhand");
        assert_eq!(info.brand_id, None);
        assert_eq!(info.default_server, None);
        assert_eq!(
            update_asset_name_for("1.2.3", "macos-arm64.dmg", None),
            "Airhand_1.2.3_macos-arm64.dmg"
        );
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
