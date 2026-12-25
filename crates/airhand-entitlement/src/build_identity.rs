//! Base desktop build identity loader.
//!
//! The base build setting is one strict JSON document (`client/build-identity.json`).
//! Unknown fields are rejected and every field is required so the base desktop
//! identity cannot silently drift between the checked-in setting, the Tauri
//! configuration override and the Rust constants emitted at build time.
//! Schema and validation live in `airhand-module::entitlement::build_identity`.

use std::fs::File;
use std::io::{self, Read};
use std::path::Path;

use airhand_module::entitlement::{BuildIdentityConfig, BuildIdentityError};
use serde::Deserialize;

/// Maximum accepted base build identity JSON size in bytes.
pub const MAX_BUILD_IDENTITY_BYTES: u64 = 64 * 1024;

/// Base build identity loading failure.
#[derive(Debug, thiserror::Error)]
pub enum BuildIdentityLoadError {
    /// The build setting file could not be read.
    #[error("failed to read build identity file: {0}")]
    Io(#[from] io::Error),
    /// The build identity file exceeds [`MAX_BUILD_IDENTITY_BYTES`].
    #[error("build identity file is too large")]
    TooLarge,
    /// The JSON document does not match the strict schema.
    #[error("invalid build identity JSON: {0}")]
    Json(String),
    /// A field failed pure core validation.
    #[error(transparent)]
    InvalidConfig(#[from] BuildIdentityError),
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct RawBuildIdentity {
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

/// Parses and validates one base build identity JSON document.
pub fn parse_build_identity_config_json(
    bytes: &[u8],
) -> Result<BuildIdentityConfig, BuildIdentityLoadError> {
    let raw: RawBuildIdentity = serde_json::from_slice(bytes)
        .map_err(|error| BuildIdentityLoadError::Json(error.to_string()))?;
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
    config.validate()?;
    Ok(config)
}

/// Loads one base build identity file from disk.
pub fn load_build_identity_config(
    path: &Path,
) -> Result<BuildIdentityConfig, BuildIdentityLoadError> {
    let metadata = std::fs::metadata(path)?;
    if !metadata.is_file() {
        return Err(BuildIdentityLoadError::Io(io::Error::new(
            io::ErrorKind::InvalidInput,
            "build identity path is not a regular file",
        )));
    }
    if metadata.len() > MAX_BUILD_IDENTITY_BYTES {
        return Err(BuildIdentityLoadError::TooLarge);
    }
    let file = File::open(path)?;
    let metadata = file.metadata()?;
    if !metadata.is_file() {
        return Err(BuildIdentityLoadError::Io(io::Error::new(
            io::ErrorKind::InvalidInput,
            "build identity path is not a regular file",
        )));
    }
    if metadata.len() > MAX_BUILD_IDENTITY_BYTES {
        return Err(BuildIdentityLoadError::TooLarge);
    }
    let mut bytes = Vec::new();
    file.take(MAX_BUILD_IDENTITY_BYTES.saturating_add(1))
        .read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_BUILD_IDENTITY_BYTES {
        return Err(BuildIdentityLoadError::TooLarge);
    }
    parse_build_identity_config_json(&bytes)
}
