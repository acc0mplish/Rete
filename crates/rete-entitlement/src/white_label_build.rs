//! Build-time emission for one optional white-label build setting.
//!
//! The white-label build setting is read at build time from a single JSON
//! document and validated through [`load_white_label_config`]. This module
//! turns the validated [`WhiteLabelConfig`] into the artifacts consumed by
//! the desktop client build:
//!
//! * a Tauri configuration override (`productName` and `identifier`), merged
//!   into `TAURI_CONFIG` by the Tauri build script and passed to the Tauri
//!   CLI with `--config` by the build wrapper;
//! * a JSON build plan consumed by the Vite config (frontend branding,
//!   theme, assets, identifiers, default server and update channel);
//! * Rust compile-time constants emitted by `client/src-tauri/build.rs`
//!   through [`render_rust_constants`];
//! * copied icon and logo assets referenced by the build plan.
//!
//! Base builds do not call this module: when no white-label build setting is
//! supplied, the client keeps its existing base constants and configuration.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use rete_module::entitlement::{
    MANUFACTURER, MIT_COPYRIGHT, MIT_LICENSE_NOTICE, WhiteLabelConfig, WhiteLabelError,
};
use serde::{Deserialize, Serialize};

use crate::hex;
use crate::white_label::{WhiteLabelLoadError, load_local_asset, load_white_label_config};

/// Maximum accepted size in bytes for one local branding asset.
pub const MAX_BRAND_ASSET_BYTES: u64 = 4 * 1024 * 1024;

/// Build-time white-label emission failure.
#[derive(Debug, thiserror::Error)]
pub enum WhiteLabelBuildError {
    /// The build setting or a branding asset failed to load or validate.
    #[error(transparent)]
    Load(#[from] WhiteLabelLoadError),
    /// The config failed pure core validation.
    #[error(transparent)]
    InvalidConfig(#[from] WhiteLabelError),
    /// A generated file could not be written.
    #[error("failed to write {path}: {source}")]
    Write {
        /// Destination path.
        path: String,
        /// OS error.
        source: io::Error,
    },
    /// The existing `TAURI_CONFIG` environment value is not a JSON object.
    #[error("existing TAURI_CONFIG is not a JSON object: {0}")]
    ExistingTauriConfig(String),
    /// The plan or override could not be serialized.
    #[error(transparent)]
    Json(#[from] serde_json::Error),
}

/// Tauri configuration override generated for a white-label build.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TauriConfigOverride {
    /// Product name shown in installer, app bundle and window titles.
    pub product_name: String,
    /// Desktop bundle identifier.
    pub identifier: String,
}

/// Brand palette carried in the build plan (camelCase for the frontend).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanPalette {
    /// Primary accent color.
    pub accent: String,
    /// App background color.
    pub background: String,
    /// Primary foreground text color.
    pub foreground: String,
    /// Surface/panel color.
    pub surface: String,
    /// Foreground color on accent surfaces.
    pub on_accent: String,
    /// Danger/error accent color.
    pub danger: String,
}

/// Light and dark palettes carried in the build plan.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanTheme {
    /// Light theme palette.
    pub light: PlanPalette,
    /// Dark theme palette.
    pub dark: PlanPalette,
}

/// Asset file names emitted for the frontend build.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanAssets {
    /// Emitted icon file name inside the assets directory.
    pub icon_file: String,
    /// Emitted logo file name inside the assets directory, if configured.
    pub logo_file: Option<String>,
}

/// Complete build plan derived from the single white-label build setting.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WhiteLabelBuildPlan {
    /// Brand identifier.
    pub brand_id: String,
    /// Build profile the brand settings are layered on.
    pub profile: String,
    /// Product display name.
    pub display_name: String,
    /// Local icon asset path relative to the build root.
    pub icon_asset: String,
    /// Optional local logo asset path relative to the build root.
    pub logo_asset: Option<String>,
    /// Light and dark palettes.
    pub theme: PlanTheme,
    /// Desktop bundle identifier.
    pub bundle_id: String,
    /// Android application identifier.
    pub application_id: String,
    /// Config/data directory name.
    pub data_path: String,
    /// Service identifier.
    pub service_identifier: String,
    /// Virtual display identifier.
    pub virtual_device_identifier: String,
    /// Brand/profile-qualified update channel.
    pub update_channel: String,
    /// Update asset name template.
    pub update_asset_name: String,
    /// Brand update signing key ID as lowercase hex.
    pub update_signing_key_id: String,
    /// Brand default relay server.
    pub default_server: String,
    /// Tauri configuration override for this build.
    pub tauri_config: TauriConfigOverride,
    /// Emitted frontend asset names.
    pub assets: PlanAssets,
}

impl WhiteLabelBuildPlan {
    /// Validates `config` and derives the full build plan.
    pub fn from_config(config: &WhiteLabelConfig) -> Result<Self, WhiteLabelBuildError> {
        config.validate()?;
        Ok(Self {
            brand_id: config.brand_id.clone(),
            profile: config.profile.as_str().to_owned(),
            display_name: config.display_name.clone(),
            icon_asset: config.icon_asset.clone(),
            logo_asset: config.logo_asset.clone(),
            theme: map_theme(config),
            bundle_id: config.bundle_id.clone(),
            application_id: config.application_id.clone(),
            data_path: config.data_path.clone(),
            service_identifier: config.service_identifier.clone(),
            virtual_device_identifier: config.virtual_device_identifier.clone(),
            update_channel: config.update_channel.clone(),
            update_asset_name: config.update_asset_name.clone(),
            update_signing_key_id: hex::encode(config.update_signing_key_id.as_bytes()),
            default_server: config.default_server.clone(),
            tauri_config: TauriConfigOverride {
                product_name: config.display_name.clone(),
                identifier: config.bundle_id.clone(),
            },
            assets: PlanAssets {
                icon_file: asset_file_name("icon", &config.icon_asset),
                logo_file: config
                    .logo_asset
                    .as_deref()
                    .map(|path| asset_file_name("logo", path)),
            },
        })
    }

    /// Returns the Tauri configuration override included in the plan.
    pub fn tauri_config(&self) -> &TauriConfigOverride {
        &self.tauri_config
    }
}

/// Validates the configured branding assets under `build_root`.
pub fn validate_build_assets(
    config: &WhiteLabelConfig,
    build_root: &Path,
) -> Result<(), WhiteLabelBuildError> {
    config.validate()?;
    load_local_asset(build_root, &config.icon_asset, MAX_BRAND_ASSET_BYTES)?;
    if let Some(logo) = &config.logo_asset {
        load_local_asset(build_root, logo, MAX_BRAND_ASSET_BYTES)?;
    }
    Ok(())
}

/// Returns the Tauri configuration override for a validated config.
pub fn tauri_config_override(
    config: &WhiteLabelConfig,
) -> Result<serde_json::Value, WhiteLabelBuildError> {
    config.validate()?;
    Ok(serde_json::json!({
        "productName": config.display_name,
        "identifier": config.bundle_id,
    }))
}

/// Merges the white-label Tauri override into an existing `TAURI_CONFIG` JSON
/// object and returns a compact JSON string.
///
/// Existing keys unrelated to product name and identifier are preserved. The
/// white-label values take precedence over base or CLI-provided values so the
/// single build setting remains the brand source.
pub fn merge_tauri_config_json(
    existing: Option<&str>,
    config: &WhiteLabelConfig,
) -> Result<String, WhiteLabelBuildError> {
    let patch = tauri_config_override(config)?;
    let mut merged = match existing.map(str::trim).filter(|value| !value.is_empty()) {
        Some(text) => match serde_json::from_str::<serde_json::Value>(text)? {
            serde_json::Value::Object(map) => serde_json::Value::Object(map),
            other => {
                return Err(WhiteLabelBuildError::ExistingTauriConfig(other.to_string()));
            }
        },
        None => serde_json::Value::Object(serde_json::Map::new()),
    };
    let target = merged
        .as_object_mut()
        .expect("merged value was constructed as an object");
    for (key, value) in patch.as_object().expect("override is an object") {
        target.insert(key.clone(), value.clone());
    }
    Ok(serde_json::to_string(&merged)?)
}

/// Loads one white-label build setting, validates its assets and writes the
/// requested build artifacts.
///
/// `build_root` defaults to the config file's parent directory. `plan_out`,
/// `tauri_out` and `assets_out` are written only when supplied.
pub fn emit_build_setting(
    config_path: &Path,
    build_root: Option<&Path>,
    plan_out: Option<&Path>,
    tauri_out: Option<&Path>,
    assets_out: Option<&Path>,
) -> Result<WhiteLabelBuildPlan, WhiteLabelBuildError> {
    let config = load_white_label_config(config_path)?;
    let root = match build_root {
        Some(root) => root.to_path_buf(),
        None => config_path
            .parent()
            .filter(|parent| !parent.as_os_str().is_empty())
            .unwrap_or_else(|| Path::new("."))
            .to_path_buf(),
    };
    let icon_bytes = load_local_asset(&root, &config.icon_asset, MAX_BRAND_ASSET_BYTES)?;
    let logo_bytes = match &config.logo_asset {
        Some(logo) => Some(load_local_asset(&root, logo, MAX_BRAND_ASSET_BYTES)?),
        None => None,
    };
    let plan = WhiteLabelBuildPlan::from_config(&config)?;
    if let Some(dir) = assets_out {
        create_dir_all(dir)?;
        write_file(&dir.join(&plan.assets.icon_file), &icon_bytes)?;
        if let (Some(name), Some(bytes)) = (&plan.assets.logo_file, &logo_bytes) {
            write_file(&dir.join(name), bytes)?;
        }
    }
    if let Some(path) = plan_out {
        let mut text = serde_json::to_string_pretty(&plan)?;
        text.push('\n');
        write_parent(path, text.as_bytes())?;
    }
    if let Some(path) = tauri_out {
        let override_json = tauri_config_override(&config)?;
        let mut text = serde_json::to_string_pretty(&override_json)?;
        text.push('\n');
        write_parent(path, text.as_bytes())?;
    }
    Ok(plan)
}

/// Renders the Rust compile-time constants consumed by
/// `client/src-tauri/build.rs`.
///
/// `None` renders the base build constants (all white-label values are absent),
/// so a base build behaves exactly as before.
pub fn render_rust_constants(
    config: Option<&WhiteLabelConfig>,
) -> Result<String, WhiteLabelBuildError> {
    let mut out = String::new();
    out.push_str("// Generated by client/src-tauri/build.rs from the white-label build setting.\n");
    out.push_str("// Do not edit by hand.\n\n");
    if let Some(config) = config {
        config.validate()?;
        render_present_constants(config, &mut out)?;
    } else {
        render_base_constants(&mut out);
    }
    Ok(out)
}

fn render_base_constants(out: &mut String) {
    out.push_str("pub(crate) const WHITE_LABEL_PRESENT: bool = false;\n");
    for name in [
        "WHITE_LABEL_BRAND_ID",
        "WHITE_LABEL_PRODUCT_NAME",
        "WHITE_LABEL_PROFILE",
        "WHITE_LABEL_BUNDLE_ID",
        "WHITE_LABEL_APPLICATION_ID",
        "WHITE_LABEL_DATA_PATH",
        "WHITE_LABEL_SERVICE_IDENTIFIER",
        "WHITE_LABEL_VIRTUAL_DEVICE_IDENTIFIER",
        "WHITE_LABEL_DEFAULT_SERVER",
        "WHITE_LABEL_UPDATE_CHANNEL",
        "WHITE_LABEL_UPDATE_ASSET_TEMPLATE",
        "WHITE_LABEL_ICON_ASSET",
    ] {
        out.push_str(&format!(
            "#[allow(dead_code)]\npub(crate) const {name}: Option<&str> = None;\n"
        ));
    }
    out.push_str(
        "#[allow(dead_code)]\npub(crate) const WHITE_LABEL_LOGO_ASSET: Option<&str> = None;\n",
    );
    out.push_str(
        "#[allow(dead_code)]\npub(crate) const WHITE_LABEL_UPDATE_PRERELEASE: bool = false;\n",
    );
    out.push_str(
        "#[allow(dead_code)]\npub(crate) const WHITE_LABEL_DATA: Option<WhiteLabelData> = None;\n",
    );
}

fn render_present_constants(
    config: &WhiteLabelConfig,
    out: &mut String,
) -> Result<(), WhiteLabelBuildError> {
    out.push_str("pub(crate) const WHITE_LABEL_PRESENT: bool = true;\n");
    let row = |out: &mut String, name: &str, value: Option<&str>| {
        out.push_str(&format!(
            "#[allow(dead_code)]\npub(crate) const {name}: Option<&str> = {};\n",
            rust_option_str(value)
        ));
    };
    row(out, "WHITE_LABEL_BRAND_ID", Some(&config.brand_id));
    row(out, "WHITE_LABEL_PRODUCT_NAME", Some(&config.display_name));
    row(out, "WHITE_LABEL_PROFILE", Some(config.profile.as_str()));
    row(out, "WHITE_LABEL_BUNDLE_ID", Some(&config.bundle_id));
    row(
        out,
        "WHITE_LABEL_APPLICATION_ID",
        Some(&config.application_id),
    );
    row(out, "WHITE_LABEL_DATA_PATH", Some(&config.data_path));
    row(
        out,
        "WHITE_LABEL_SERVICE_IDENTIFIER",
        Some(&config.service_identifier),
    );
    row(
        out,
        "WHITE_LABEL_VIRTUAL_DEVICE_IDENTIFIER",
        Some(&config.virtual_device_identifier),
    );
    row(
        out,
        "WHITE_LABEL_DEFAULT_SERVER",
        Some(&config.default_server),
    );
    row(
        out,
        "WHITE_LABEL_UPDATE_CHANNEL",
        Some(&config.update_channel),
    );
    row(
        out,
        "WHITE_LABEL_UPDATE_ASSET_TEMPLATE",
        Some(&config.update_asset_name),
    );
    row(out, "WHITE_LABEL_ICON_ASSET", Some(&config.icon_asset));
    row(out, "WHITE_LABEL_LOGO_ASSET", config.logo_asset.as_deref());
    out.push_str(&format!(
        "#[allow(dead_code)]\npub(crate) const WHITE_LABEL_UPDATE_PRERELEASE: bool = {};\n",
        config.update_channel.starts_with("prerelease-")
    ));
    out.push_str(&format!(
        "#[allow(dead_code)]\npub(crate) const WHITE_LABEL_DATA: Option<WhiteLabelData> = Some(WhiteLabelData {{\n\
         \x20   brand_id: {},\n\
         \x20   profile: {},\n\
         \x20   product_name: {},\n\
         \x20   icon_asset: {},\n\
         \x20   logo_asset: {},\n\
         \x20   bundle_id: {},\n\
         \x20   application_id: {},\n\
         \x20   data_path: {},\n\
         \x20   service_identifier: {},\n\
         \x20   virtual_device_identifier: {},\n\
         \x20   update_channel: {},\n\
         \x20   update_asset_name: {},\n\
         \x20   update_signing_key_id: {},\n\
         \x20   default_server: {},\n\
         }});\n",
        rust_str(&config.brand_id),
        rust_str(config.profile.as_str()),
        rust_str(&config.display_name),
        rust_str(&config.icon_asset),
        rust_option_str(config.logo_asset.as_deref()),
        rust_str(&config.bundle_id),
        rust_str(&config.application_id),
        rust_str(&config.data_path),
        rust_str(&config.service_identifier),
        rust_str(&config.virtual_device_identifier),
        rust_str(&config.update_channel),
        rust_str(&config.update_asset_name),
        rust_str(&hex::encode(config.update_signing_key_id.as_bytes())),
        rust_str(&config.default_server),
    ));
    // Keep the attribution constants visible in generated output for review
    // without giving brands any override over them.
    out.push_str(&format!(
        "// P8 attribution (fixed): {} / {} / {} bytes of MIT notice\n",
        MANUFACTURER,
        MIT_COPYRIGHT,
        MIT_LICENSE_NOTICE.len()
    ));
    Ok(())
}

fn rust_str(value: &str) -> String {
    format!("{value:?}")
}

fn rust_option_str(value: Option<&str>) -> String {
    match value {
        Some(value) => format!("Some({})", rust_str(value)),
        None => "None".to_owned(),
    }
}

fn map_theme(config: &WhiteLabelConfig) -> PlanTheme {
    PlanTheme {
        light: map_palette(&config.theme.light),
        dark: map_palette(&config.theme.dark),
    }
}

fn map_palette(palette: &rete_module::entitlement::ThemePalette) -> PlanPalette {
    PlanPalette {
        accent: palette.accent.clone(),
        background: palette.background.clone(),
        foreground: palette.foreground.clone(),
        surface: palette.surface.clone(),
        on_accent: palette.on_accent.clone(),
        danger: palette.danger.clone(),
    }
}

fn asset_file_name(prefix: &str, relative: &str) -> String {
    let extension = relative
        .rsplit_once('.')
        .map(|(_, ext)| ext.to_ascii_lowercase())
        .unwrap_or_else(|| "png".to_owned());
    format!("{prefix}.{extension}")
}

fn create_dir_all(dir: &Path) -> Result<(), WhiteLabelBuildError> {
    fs::create_dir_all(dir).map_err(|source| WhiteLabelBuildError::Write {
        path: dir.display().to_string(),
        source,
    })
}

fn write_parent(path: &Path, bytes: &[u8]) -> Result<(), WhiteLabelBuildError> {
    if let Some(parent) = path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
    {
        create_dir_all(parent)?;
    }
    write_file(path, bytes)
}

fn write_file(path: &Path, bytes: &[u8]) -> Result<(), WhiteLabelBuildError> {
    fs::write(path, bytes).map_err(|source| WhiteLabelBuildError::Write {
        path: path.display().to_string(),
        source,
    })
}

/// Resolves a build setting path that may be relative to the repository root.
pub fn resolve_build_path(path: &str, repo_root: &Path) -> PathBuf {
    let path = PathBuf::from(path);
    if path.is_absolute() {
        return path;
    }
    let candidate = repo_root.join(&path);
    if candidate.exists() { candidate } else { path }
}
