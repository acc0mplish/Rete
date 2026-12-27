//! White-label identity for the web console (M2/M4 single source).
//!
//! `RETE_WHITE_LABEL_PLAN` may point at the plan JSON emitted by
//! `rete-white-label-build` from the single white-label build setting. When it
//! is unset the console derives the base `rete` identity, default server and
//! update metadata from the checked-in `client/build-identity.json` (W3 base
//! build identity). The frontend assets and theme are built by the shared
//! client Vite pipeline from the same plan; this module supplies the server
//! side identity, default server and update metadata.

use std::fs;
use std::path::Path;

use rete_module::entitlement::{AppInfo, BuildIdentityConfig};
use serde::Deserialize;
use serde_json::Value;

const BASE_IDENTITY_JSON: &str = include_str!("../../client/build-identity.json");

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RawBaseIdentity {
    schema_version: u32,
    product_name: String,
    bundle_id: String,
    application_id: String,
    data_path: String,
    service_identifier: String,
    virtual_device_identifier: String,
    default_server: String,
    update_channel_prefix: String,
    update_asset_name: String,
}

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
    /// Base product identity (no white-label plan supplied), loaded from the
    /// embedded `client/build-identity.json`.
    pub fn base() -> Self {
        let config = parse_base_config(BASE_IDENTITY_JSON)
            .unwrap_or_else(|error| panic!("invalid embedded client/build-identity.json: {error}"));
        Self::from_base_config(&config)
    }

    /// Parses a base build identity document (same W3 schema as the checked-in
    /// setting) into a base [`Branding`].
    pub fn parse_base_json(text: &str) -> Result<Self, String> {
        let config = parse_base_config(text)?;
        Ok(Self::from_base_config(&config))
    }

    fn from_base_config(config: &BuildIdentityConfig) -> Self {
        Self {
            display_name: config.product_name.clone(),
            bundle_id: config.bundle_id.clone(),
            application_id: config.application_id.clone(),
            data_path: config.data_path.clone(),
            service_identifier: config.service_identifier.clone(),
            virtual_device_identifier: config.virtual_device_identifier.clone(),
            brand_id: None,
            default_server: Some(config.default_server.clone()),
            update_channel: Some(config.update_channel_prefix.clone()),
            update_asset_name: Some(config.update_asset_name.clone()),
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

    /// True when this console was built from a validated white-label plan.
    /// White-label builds keep their brand without a runtime token check
    /// (decision P2) and report the build-licence entitlement status.
    pub fn is_white_label(&self) -> bool {
        self.brand_id.is_some()
    }

    /// Default relay server from the plan or the base build identity.
    pub fn default_server(&self) -> Option<&str> {
        self.default_server.as_deref()
    }

    /// Name shown by a controlled host for this console (base: `Rete Web`).
    pub fn console_name(&self) -> String {
        format!("{} Web", self.display_name)
    }

    /// Update channel prefix from the base identity or the plan channel.
    pub fn update_channel(&self) -> Option<&str> {
        self.update_channel.as_deref()
    }

    /// Update asset name template from the base identity or the plan.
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

fn parse_base_config(text: &str) -> Result<BuildIdentityConfig, String> {
    let raw: RawBaseIdentity = serde_json::from_str(text)
        .map_err(|error| format!("invalid build identity JSON: {error}"))?;
    let config = BuildIdentityConfig {
        schema_version: raw.schema_version,
        product_name: raw.product_name,
        bundle_id: raw.bundle_id,
        application_id: raw.application_id,
        data_path: raw.data_path,
        service_identifier: raw.service_identifier,
        virtual_device_identifier: raw.virtual_device_identifier,
        default_server: raw.default_server,
        update_channel_prefix: raw.update_channel_prefix,
        update_asset_name: raw.update_asset_name,
    };
    config
        .validate()
        .map_err(|error| format!("invalid build identity: {error}"))?;
    Ok(config)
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

    const D1_BASE: &str = r##"{
        "schema_version": 1,
        "product_name": "Rete",
        "bundle_id": "app.rete.client",
        "application_id": "app.rete.android",
        "data_path": "rete",
        "service_identifier": "Rete",
        "virtual_device_identifier": "rete-virtual-display",
        "default_server": "127.0.0.1:7383",
        "update_channel_prefix": "stable",
        "update_asset_name": "Rete_{version}_{profile}_{target}"
    }"##;

    #[test]
    fn base_loads_rete_console_defaults() {
        let branding = Branding::base();
        let info = branding.app_info("0.5.7");
        assert_eq!(info.product_name, "Rete");
        assert_eq!(info.brand_id, None);
        assert!(!branding.is_white_label());
        assert_eq!(info.default_server.as_deref(), Some("127.0.0.1:7383"));
        assert_eq!(branding.product_name(), "Rete");
        assert_eq!(branding.console_name(), "Rete Web");
        assert_eq!(branding.default_server(), Some("127.0.0.1:7383"));
        assert_eq!(branding.update_channel(), Some("stable"));
        assert_eq!(
            branding.update_asset_name(),
            Some("Rete_{version}_{profile}_{target}")
        );
        assert_eq!(branding.update_signing_key_id(), None);
        assert_eq!(info.manufacturer, "sqlpxc");
    }

    #[test]
    fn d1_base_identity_uses_rete_identifiers() {
        let branding = Branding::parse_base_json(D1_BASE).unwrap();
        let info = branding.app_info("0.5.7");
        assert_eq!(info.bundle_id, "app.rete.client");
        assert_eq!(info.application_id, "app.rete.android");
        assert_eq!(info.data_path, "rete");
        assert_eq!(info.service_identifier, "Rete");
        assert_eq!(info.virtual_device_identifier, "rete-virtual-display");
    }

    #[test]
    fn base_defaults_follow_changed_build_identity_json() {
        let mut value: Value = serde_json::from_str(BASE_IDENTITY_JSON).unwrap();
        value["product_name"] = serde_json::json!("Orbit");
        value["bundle_id"] = serde_json::json!("com.orbit.client");
        value["application_id"] = serde_json::json!("com.orbit.android");
        value["data_path"] = serde_json::json!("orbit");
        value["service_identifier"] = serde_json::json!("OrbitService");
        value["virtual_device_identifier"] = serde_json::json!("orbit-display");
        value["default_server"] = serde_json::json!("relay.orbit.example:4433");
        value["update_channel_prefix"] = serde_json::json!("prerelease");
        value["update_asset_name"] = serde_json::json!("Orbit_{version}_{target}");
        let branding = Branding::parse_base_json(&value.to_string()).unwrap();
        let info = branding.app_info("0.5.7");
        assert_eq!(info.product_name, "Orbit");
        assert_eq!(info.bundle_id, "com.orbit.client");
        assert_eq!(info.application_id, "com.orbit.android");
        assert_eq!(info.data_path, "orbit");
        assert_eq!(info.service_identifier, "OrbitService");
        assert_eq!(info.virtual_device_identifier, "orbit-display");
        assert_eq!(info.brand_id, None);
        assert_eq!(info.default_server.as_deref(), Some("relay.orbit.example:4433"));
        assert_eq!(branding.console_name(), "Orbit Web");
        assert_eq!(branding.update_channel(), Some("prerelease"));
        assert_eq!(
            branding.update_asset_name(),
            Some("Orbit_{version}_{target}")
        );
    }

    #[test]
    fn base_validation_rejects_empty_or_invalid_build_identity() {
        assert!(
            Branding::parse_base_json("")
                .unwrap_err()
                .contains("invalid build identity JSON")
        );
        let missing = BASE_IDENTITY_JSON.replace("\"product_name\": \"Rete\",", "");
        assert!(Branding::parse_base_json(&missing).unwrap_err().contains("JSON"));
        let unknown = BASE_IDENTITY_JSON.replace(
            "\"schema_version\": 1,",
            "\"schema_version\": 1, \"extra\": true,",
        );
        assert!(Branding::parse_base_json(&unknown).unwrap_err().contains("extra"));
        let version = BASE_IDENTITY_JSON.replace("\"schema_version\": 1", "\"schema_version\": 2");
        assert!(Branding::parse_base_json(&version)
            .unwrap_err()
            .contains("schema_version"));
        let channel = BASE_IDENTITY_JSON.replace(
            "\"update_channel_prefix\": \"stable\"",
            "\"update_channel_prefix\": \"beta\"",
        );
        assert!(Branding::parse_base_json(&channel)
            .unwrap_err()
            .contains("update_channel_prefix"));
        let server = BASE_IDENTITY_JSON.replace("127.0.0.1:7383", "127.0.0.1:0");
        assert!(Branding::parse_base_json(&server)
            .unwrap_err()
            .contains("default_server"));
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
        assert!(branding.is_white_label());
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
