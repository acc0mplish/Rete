//! White-label build setting loader.
//!
//! The single build setting is one strict JSON document. Unknown fields are
//! rejected so branding cannot smuggle in P8-forbidden overrides (for example
//! manufacturer attribution, MIT notice, approval screen or warning text).
//! IO lives here; schema and validation stay in `airhand-module`.

use std::fs::File;
use std::io::{self, Read};
use std::path::Path;

use airhand_module::entitlement::{ThemeBundle, ThemePalette, WhiteLabelConfig, WhiteLabelError};
use airhand_module::identity::KeyId;
use airhand_module::profile::Profile;
use serde::Deserialize;

use crate::hex;

/// Maximum accepted white-label build setting JSON size in bytes.
pub const MAX_BUILD_SETTING_BYTES: u64 = 64 * 1024;

/// White-label build setting loading failure.
#[derive(Debug, thiserror::Error)]
pub enum WhiteLabelLoadError {
    /// The build setting or asset file could not be read.
    #[error("failed to read white-label file: {0}")]
    Io(#[from] io::Error),
    /// The build setting file exceeds [`MAX_BUILD_SETTING_BYTES`].
    #[error("white-label build setting is too large")]
    TooLarge,
    /// The JSON document does not match the strict schema.
    #[error("invalid white-label build setting JSON: {0}")]
    Json(String),
    /// The profile string is not a known build profile.
    #[error("unknown white-label profile: {0}")]
    UnknownProfile(String),
    /// A hexadecimal field could not be decoded into 16 bytes.
    #[error("white-label field {field} is not a 32-character hex key id: {value}")]
    InvalidHex {
        /// Offending field path.
        field: &'static str,
        /// Offending value.
        value: String,
    },
    /// A field failed pure core validation.
    #[error(transparent)]
    InvalidConfig(#[from] WhiteLabelError),
    /// A local asset path was absolute or escaped the base directory.
    #[error("unsafe local asset path: {0}")]
    UnsafeAssetPath(String),
    /// A local asset exceeds the requested size limit.
    #[error("local asset is too large")]
    AssetTooLarge,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct RawConfig {
    schema_version: u32,
    brand_id: String,
    profile: String,
    display_name: String,
    icon_asset: String,
    #[serde(default)]
    logo_asset: Option<String>,
    theme: RawThemeBundle,
    bundle_id: String,
    application_id: String,
    data_path: String,
    service_identifier: String,
    virtual_device_identifier: String,
    update_channel: String,
    update_asset_name: String,
    update_signing_key_id: String,
    default_server: String,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct RawThemeBundle {
    light: RawPalette,
    dark: RawPalette,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct RawPalette {
    accent: String,
    background: String,
    foreground: String,
    surface: String,
    on_accent: String,
    danger: String,
}

/// Parses and validates one white-label build setting JSON document.
pub fn parse_white_label_config_json(
    bytes: &[u8],
) -> Result<WhiteLabelConfig, WhiteLabelLoadError> {
    let raw: RawConfig = serde_json::from_slice(bytes)
        .map_err(|error| WhiteLabelLoadError::Json(error.to_string()))?;
    let profile = Profile::parse(&raw.profile)
        .map_err(|_| WhiteLabelLoadError::UnknownProfile(raw.profile.clone()))?;
    let key_id = hex::decode_fixed::<16>(&raw.update_signing_key_id).ok_or_else(|| {
        WhiteLabelLoadError::InvalidHex {
            field: "update_signing_key_id",
            value: raw.update_signing_key_id.clone(),
        }
    })?;
    let config = WhiteLabelConfig {
        schema_version: raw.schema_version,
        brand_id: raw.brand_id,
        profile,
        display_name: raw.display_name,
        icon_asset: raw.icon_asset,
        logo_asset: raw.logo_asset,
        theme: map_theme(raw.theme),
        bundle_id: raw.bundle_id,
        application_id: raw.application_id,
        data_path: raw.data_path,
        service_identifier: raw.service_identifier,
        virtual_device_identifier: raw.virtual_device_identifier,
        update_channel: raw.update_channel,
        update_asset_name: raw.update_asset_name,
        update_signing_key_id: KeyId::from_bytes(key_id),
        default_server: raw.default_server,
    };
    config.validate()?;
    Ok(config)
}

/// Loads one white-label build setting file from disk.
pub fn load_white_label_config(path: &Path) -> Result<WhiteLabelConfig, WhiteLabelLoadError> {
    let bytes = read_bounded_regular_file(
        path,
        MAX_BUILD_SETTING_BYTES,
        || WhiteLabelLoadError::TooLarge,
        "white-label build setting path is not a regular file",
    )?;
    parse_white_label_config_json(&bytes)
}

/// Reads a local branding asset (icon or logo) referenced by a config.
///
/// External URLs are rejected, parent traversal is rejected, and the
/// canonical file path must stay under `base_dir` so symlinks cannot escape
/// the build setting root. The whole file is read only when its size is at
/// most `max_bytes`.
pub fn load_local_asset(
    base_dir: &Path,
    relative: &str,
    max_bytes: u64,
) -> Result<Vec<u8>, WhiteLabelLoadError> {
    let valid = !relative.is_empty()
        && !relative.starts_with('/')
        && !relative.starts_with('\\')
        && !relative.contains('\\')
        && !relative.contains(':')
        && relative
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-' | b'/'))
        && relative
            .split('/')
            .all(|segment| !segment.is_empty() && segment != "." && segment != "..");
    if !valid {
        return Err(WhiteLabelLoadError::UnsafeAssetPath(relative.to_owned()));
    }
    let base = std::fs::canonicalize(base_dir)?;
    let file = std::fs::canonicalize(base.join(relative))?;
    if !file.starts_with(&base) {
        return Err(WhiteLabelLoadError::UnsafeAssetPath(relative.to_owned()));
    }
    read_bounded_regular_file(
        &file,
        max_bytes,
        || WhiteLabelLoadError::AssetTooLarge,
        "asset path is not a regular file",
    )
}

fn read_bounded_regular_file(
    path: &Path,
    max_bytes: u64,
    too_large: fn() -> WhiteLabelLoadError,
    not_regular_message: &'static str,
) -> Result<Vec<u8>, WhiteLabelLoadError> {
    let metadata = std::fs::metadata(path)?;
    if !metadata.is_file() {
        return Err(WhiteLabelLoadError::Io(io::Error::new(
            io::ErrorKind::InvalidInput,
            not_regular_message,
        )));
    }
    if metadata.len() > max_bytes {
        return Err(too_large());
    }
    let file = File::open(path)?;
    let metadata = file.metadata()?;
    if !metadata.is_file() {
        return Err(WhiteLabelLoadError::Io(io::Error::new(
            io::ErrorKind::InvalidInput,
            not_regular_message,
        )));
    }
    if metadata.len() > max_bytes {
        return Err(too_large());
    }
    let mut bytes = Vec::new();
    file.take(max_bytes.saturating_add(1))
        .read_to_end(&mut bytes)?;
    if bytes.len() as u64 > max_bytes {
        return Err(too_large());
    }
    Ok(bytes)
}

fn map_theme(theme: RawThemeBundle) -> ThemeBundle {
    ThemeBundle {
        light: map_palette(theme.light),
        dark: map_palette(theme.dark),
    }
}

fn map_palette(palette: RawPalette) -> ThemePalette {
    ThemePalette {
        accent: palette.accent,
        background: palette.background,
        foreground: palette.foreground,
        surface: palette.surface,
        on_accent: palette.on_accent,
        danger: palette.danger,
    }
}
