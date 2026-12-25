//! White-label identity for the web console (M2/M4 single source).
//!
//! `AIRHAND_WHITE_LABEL_PLAN` may point at the plan JSON emitted by
//! `airhand-white-label-build` from the single white-label build setting.
//! When it is unset the console keeps the base `airhand` identity from
//! [`AppInfo::base`]. The frontend assets and theme are built by the shared
//! client Vite pipeline from the same plan; this module supplies the server
//! side identity, default server and update metadata.

use std::fs;
use std::path::Path;

use airhand_module::entitlement::AppInfo;
use serde_json::Value;

/// Base relay server used when neither `AIRHAND_SERVER` nor a plan sets one.
pub const BASE_SERVER: &str = "127.0.0.1:4433";

/// Resolved server-side identity for one web console build.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Branding {
    display_name: String,
    bundle_id: String,
    application_id: String,
    data_path: String,
    service_identifier: String,
    virtual_device_identifier: String,
    brand_id: Option<String>,
    default_server: Option<String>,
    update_channel: Option<String>,
    update_asset_name: Option<String>,
    update_signing_key_id: Option<String>,
}

impl Branding {
    /// Base product identity (no white-label plan supplied).
    pub fn base() -> Self {
        let info = AppInfo::base("");
        Self {
            display_name: info.product_name,
            bundle_id: info.bundle_id,
            application_id: info.application_id,
            data_path: info.data_path,
            service_identifier: info.service_identifier,
            virtual_device_identifier: info.virtual_device_identifier,
            brand_id: None,
            default_server: None,
            update_channel: None,
            update_asset_name: None,
            update_signing_key_id: None,
        }
    }

    /// Loads and validates one emitted build plan JSON document.
    pub fn load(path: &Path) -> Result<Self, String> {
        let text = fs::read_to_string(path)
            .map_err(|error| format!("cannot read {}: {error}", path.display()))?;
        Self::parse_json(&text)
    }

    /// Parses an emitted build plan JSON document.
    pub fn parse_json(text: &str) -> Result<Self, String> {
        let value: Value =
            serde_json::from_str(text).map_err(|error| format!("invalid JSON: {error}"))?;
        let object = value
            .as_object()
            .ok_or_else(|| "white-label plan must be a JSON object".to_owned())?;
        let required = |field: &str| required_field(object, field);
        Ok(Self {
            display_name: required("displayName")?,
            bundle_id: required("bundleId")?,
            application_id: required("applicationId")?,
            data_path: required("dataPath")?,
            service_identifier: required("serviceIdentifier")?,
            virtual_device_identifier: required("virtualDeviceIdentifier")?,
            brand_id: Some(required("brandId")?),
            default_server: Some(required("defaultServer")?),
            update_channel: Some(required("updateChannel")?),
            update_asset_name: Some(required("updateAssetName")?),
            update_signing_key_id: Some(required("updateSigningKeyId")?),
        })
    }

    /// Product display name.
    pub fn product_name(&self) -> &str {
        &self.display_name
    }

    /// Default relay server from the plan, if one was supplied.
    pub fn default_server(&self) -> Option<&str> {
        self.default_server.as_deref()
    }

    /// Name shown by a controlled host for this console (base: `Airhand Web`).
    pub fn console_name(&self) -> String {
        format!("{} Web", self.display_name)
    }

    /// Brand/profile-qualified update channel from the plan, if supplied.
    pub fn update_channel(&self) -> Option<&str> {
        self.update_channel.as_deref()
    }

    /// Update asset name template from the plan, if supplied.
    pub fn update_asset_name(&self) -> Option<&str> {
        self.update_asset_name.as_deref()
    }

    /// Brand update signing key ID from the plan, if supplied.
    pub fn update_signing_key_id(&self) -> Option<&str> {
        self.update_signing_key_id.as_deref()
    }

    /// App-info payload values with P8 attribution from [`AppInfo::base`].
    pub fn app_info(&self, version: &str) -> AppInfo {
        let mut info = AppInfo::base(version);
        info.product_name = self.display_name.clone();
        info.bundle_id = self.bundle_id.clone();
        info.application_id = self.application_id.clone();
        info.data_path = self.data_path.clone();
        info.service_identifier = self.service_identifier.clone();
        info.virtual_device_identifier = self.virtual_device_identifier.clone();
        info.brand_id = self.brand_id.clone();
        info.default_server = self.default_server.clone();
        info
    }
}

fn required_field(object: &serde_json::Map<String, Value>, field: &str) -> Result<String, String> {
    let value = object
        .get(field)
        .and_then(Value::as_str)
        .filter(|text| !text.trim().is_empty())
        .ok_or_else(|| format!("white-label plan field {field} is missing or empty"))?;
    if value.chars().any(char::is_control) {
        return Err(format!(
            "white-label plan field {field} contains a control character"
        ));
    }
    Ok(value.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    const PLAN: &str = r##"{
        "brandId": "acme",
        "profile": "web-console",
        "displayName": "Acme Remote",
        "bundleId": "com.acme.remote",
        "applicationId": "com.acme.remote.android",
        "dataPath": "acme_remote",
        "serviceIdentifier": "Acme_Remote_Service",
        "virtualDeviceIdentifier": "acme_remote_display",
        "updateChannel": "stable-acme-web-console",
        "updateAssetName": "Acme_Remote_{version}_{profile}_{brand}_{target}",
        "updateSigningKeyId": "1234567890abcdef1234567890abcdef",
        "defaultServer": "relay.acme.example:4433"
    }"##;

    #[test]
    fn base_keeps_existing_identity_and_console_name() {
        let branding = Branding::base();
        let info = branding.app_info("0.5.7");
        assert_eq!(info.product_name, "Airhand");
        assert_eq!(info.bundle_id, "app.airhand.client");
        assert_eq!(info.application_id, "app.airhand.android");
        assert_eq!(info.data_path, "airhand");
        assert_eq!(info.service_identifier, "Airhand");
        assert_eq!(info.virtual_device_identifier, "airhand-virtual-display");
        assert_eq!(info.brand_id, None);
        assert_eq!(info.default_server, None);
        assert_eq!(branding.product_name(), "Airhand");
        assert_eq!(branding.console_name(), "Airhand Web");
        assert_eq!(branding.default_server(), None);
        assert_eq!(branding.update_channel(), None);
        assert_eq!(info.manufacturer, "sqlpxc");
    }

    #[test]
    fn plan_overrides_identity_server_and_update_metadata() {
        let branding = Branding::parse_json(PLAN).unwrap();
        let info = branding.app_info("0.5.7");
        assert_eq!(info.product_name, "Acme Remote");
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
        assert_eq!(branding.console_name(), "Acme Remote Web");
        assert_eq!(branding.default_server(), Some("relay.acme.example:4433"));
        assert_eq!(branding.update_channel(), Some("stable-acme-web-console"));
        assert_eq!(
            branding.update_asset_name(),
            Some("Acme_Remote_{version}_{profile}_{brand}_{target}")
        );
        assert_eq!(
            branding.update_signing_key_id(),
            Some("1234567890abcdef1234567890abcdef")
        );
        // P8 attribution stays fixed regardless of branding.
        assert_eq!(info.manufacturer, "sqlpxc");
        assert_eq!(info.mit_copyright, "Copyright (c) 2026 sqlpxc");
    }

    #[test]
    fn plan_validation_rejects_missing_or_invalid_fields() {
        assert!(Branding::parse_json("[]").is_err());
        assert!(Branding::parse_json(r#"{"displayName":""}"#).is_err());
        let missing = PLAN.replace("\"applicationId\": \"com.acme.remote.android\",", "");
        assert!(
            Branding::parse_json(&missing)
                .unwrap_err()
                .contains("applicationId")
        );
        let control = PLAN.replace("Acme Remote", "Acme\\nRemote");
        assert!(
            Branding::parse_json(&control)
                .unwrap_err()
                .contains("control")
        );
    }
}
