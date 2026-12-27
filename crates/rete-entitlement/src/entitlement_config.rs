//! Shipping configuration source for offline `ui.branding` product tokens.
//!
//! The runtime environment variables remain available for development and
//! explicit overrides. A shipping desktop install can instead provision one
//! strict JSON document (`entitlement.json` in the app config directory by
//! default) that carries:
//!
//! * trusted Ed25519 issuer anchors (`key_id` + `public_key`, with the key ID
//!   verified against the public key);
//! * the local organization and/or device ID used for token target matching;
//! * an optional token file path (relative paths resolve against the config
//!   file directory; omitted means `entitlement-token.cbor` next to the
//!   config);
//! * an optional light/dark branded theme palette (`brand_theme`), applied by
//!   the client only while the product token verdict is valid; absent/expired
//!   verdicts return to the default theme while white-label builds keep their
//!   embedded brand theme (P2).
//!
//! Unknown fields are rejected at every level so config cannot hide extra
//! behavior. Actual production issuer public keys and organization IDs are
//! external product/ops inputs and are not committed by this module.

use std::fs::File;
use std::io::{self, Read};
use std::path::{Path, PathBuf};

use rete_module::entitlement::{ThemeBundle, ThemePalette, TrustedIssuer};
use rete_module::identity::{DeviceId, KeyId, OrgId, PublicKey, derive_key_id};
use serde::Deserialize;

use crate::crypto::Ed25519Crypto;
use crate::hex;

/// Maximum accepted entitlement config JSON size in bytes.
pub const MAX_ENTITLEMENT_CONFIG_BYTES: u64 = 64 * 1024;

/// Default shipping configuration filename in the app config directory.
pub const ENTITLEMENT_CONFIG_FILENAME: &str = "entitlement.json";

/// Default token filename resolved next to a shipping configuration file when
/// `token_file` is omitted.
pub const DEFAULT_TOKEN_FILENAME: &str = "entitlement-token.cbor";

/// Schema version for the shipping entitlement configuration.
pub const ENTITLEMENT_CONFIG_SCHEMA_VERSION: u32 = 1;

/// Failure loading or validating a shipping entitlement configuration.
#[derive(Debug, thiserror::Error)]
pub enum EntitlementConfigLoadError {
    /// The configuration file could not be read.
    #[error("failed to read entitlement configuration: {0}")]
    Io(#[from] io::Error),
    /// The configuration file exceeds [`MAX_ENTITLEMENT_CONFIG_BYTES`].
    #[error("entitlement configuration is too large")]
    TooLarge,
    /// The JSON document does not match the strict schema.
    #[error("invalid entitlement configuration JSON: {0}")]
    Json(String),
    /// A field is malformed or violates a validation rule.
    #[error("invalid entitlement configuration field {field}: {message}")]
    InvalidField {
        /// Dotted field path.
        field: String,
        /// Human-readable failure reason.
        message: String,
    },
    /// The optional brand theme palette failed white-label palette validation.
    #[error("invalid entitlement brand theme: {0}")]
    InvalidTheme(#[from] rete_module::entitlement::WhiteLabelError),
}

impl EntitlementConfigLoadError {
    fn field(field: impl Into<String>, message: impl Into<String>) -> Self {
        Self::InvalidField {
            field: field.into(),
            message: message.into(),
        }
    }
}

/// Parsed shipping configuration for the offline product-token check.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct EntitlementConfigFile {
    /// Trusted issuer anchors (key ID bound to the Ed25519 public key).
    pub trusted_issuers: Vec<TrustedIssuer>,
    /// Local organization ID used for organization-targeted tokens.
    pub organization_id: Option<OrgId>,
    /// Local device ID used for device-targeted tokens.
    pub device_id: Option<DeviceId>,
    /// Token file path exactly as configured (resolve with
    /// [`EntitlementConfigFile::resolve_token_file`]).
    pub token_file: Option<String>,
    /// Optional branded light/dark palette unlocked by a valid token.
    pub brand_theme: Option<ThemeBundle>,
}

impl EntitlementConfigFile {
    /// Resolves the configured token path, or `entitlement-token.cbor` next to
    /// the configuration file when omitted. Relative paths resolve against
    /// `config_dir`.
    pub fn resolve_token_file(&self, config_dir: &Path) -> PathBuf {
        match self.token_file.as_deref() {
            Some(raw) => {
                let path = PathBuf::from(raw);
                if path.is_absolute() {
                    path
                } else {
                    config_dir.join(path)
                }
            }
            None => config_dir.join(DEFAULT_TOKEN_FILENAME),
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct RawConfig {
    schema_version: u32,
    #[serde(default)]
    trusted_issuers: Vec<RawIssuer>,
    #[serde(default)]
    organization_id: Option<String>,
    #[serde(default)]
    device_id: Option<String>,
    #[serde(default)]
    token_file: Option<String>,
    #[serde(default)]
    brand_theme: Option<RawThemeBundle>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct RawIssuer {
    key_id: String,
    public_key: String,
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

/// Parses and validates one entitlement configuration JSON document.
pub fn parse_entitlement_config_json(
    bytes: &[u8],
) -> Result<EntitlementConfigFile, EntitlementConfigLoadError> {
    let raw: RawConfig = serde_json::from_slice(bytes)
        .map_err(|error| EntitlementConfigLoadError::Json(error.to_string()))?;
    if raw.schema_version != ENTITLEMENT_CONFIG_SCHEMA_VERSION {
        return Err(EntitlementConfigLoadError::field(
            "schema_version",
            format!("must be {ENTITLEMENT_CONFIG_SCHEMA_VERSION}"),
        ));
    }
    let mut trusted_issuers = Vec::with_capacity(raw.trusted_issuers.len());
    for (index, entry) in raw.trusted_issuers.iter().enumerate() {
        let prefix = format!("trusted_issuers[{index}]");
        let key_id = hex::decode_fixed::<16>(entry.key_id.trim()).ok_or_else(|| {
            EntitlementConfigLoadError::field(
                format!("{prefix}.key_id"),
                "must be 32 hex characters",
            )
        })?;
        let public_key = hex::decode_fixed::<32>(entry.public_key.trim()).ok_or_else(|| {
            EntitlementConfigLoadError::field(
                format!("{prefix}.public_key"),
                "must be 64 hex characters",
            )
        })?;
        let key_id = KeyId::from_bytes(key_id);
        let public_key = PublicKey::from_bytes(public_key);
        let derived = derive_key_id(&Ed25519Crypto, &public_key);
        if derived != key_id {
            return Err(EntitlementConfigLoadError::field(
                format!("{prefix}.key_id"),
                "does not match SHA-256 of the issuer public key",
            ));
        }
        if trusted_issuers
            .iter()
            .any(|existing: &TrustedIssuer| existing.key_id == key_id)
        {
            return Err(EntitlementConfigLoadError::field(
                format!("{prefix}.key_id"),
                "duplicates another trusted issuer key ID",
            ));
        }
        trusted_issuers.push(TrustedIssuer::from_parts(key_id, public_key));
    }
    let organization_id = match raw.organization_id {
        Some(raw) => Some(OrgId::from_bytes(
            hex::decode_fixed::<16>(raw.trim()).ok_or_else(|| {
                EntitlementConfigLoadError::field(
                    "organization_id",
                    "must be 32 hex characters",
                )
            })?,
        )),
        None => None,
    };
    let device_id = match raw.device_id {
        Some(raw) => Some(DeviceId::from_bytes(
            hex::decode_fixed::<16>(raw.trim()).ok_or_else(|| {
                EntitlementConfigLoadError::field("device_id", "must be 32 hex characters")
            })?,
        )),
        None => None,
    };
    let token_file = match raw.token_file {
        Some(raw) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                return Err(EntitlementConfigLoadError::field(
                    "token_file",
                    "must not be empty",
                ));
            }
            if trimmed.len() > 512 {
                return Err(EntitlementConfigLoadError::field(
                    "token_file",
                    "must be at most 512 bytes",
                ));
            }
            if trimmed.chars().any(char::is_control) {
                return Err(EntitlementConfigLoadError::field(
                    "token_file",
                    "must not contain control characters",
                ));
            }
            Some(trimmed.to_owned())
        }
        None => None,
    };
    let brand_theme = match raw.brand_theme {
        Some(theme) => {
            let bundle = ThemeBundle {
                light: map_palette(theme.light),
                dark: map_palette(theme.dark),
            };
            bundle.validate_with_prefix("brand_theme")?;
            Some(bundle)
        }
        None => None,
    };
    Ok(EntitlementConfigFile {
        trusted_issuers,
        organization_id,
        device_id,
        token_file,
        brand_theme,
    })
}

/// Loads and validates one entitlement configuration file from disk.
pub fn load_entitlement_config(
    path: &Path,
) -> Result<EntitlementConfigFile, EntitlementConfigLoadError> {
    let bytes = read_bounded_regular_file(path, MAX_ENTITLEMENT_CONFIG_BYTES)?;
    parse_entitlement_config_json(&bytes)
}

fn map_palette(raw: RawPalette) -> ThemePalette {
    ThemePalette {
        accent: raw.accent,
        background: raw.background,
        foreground: raw.foreground,
        surface: raw.surface,
        on_accent: raw.on_accent,
        danger: raw.danger,
    }
}

fn read_bounded_regular_file(path: &Path, max_bytes: u64) -> Result<Vec<u8>, EntitlementConfigLoadError> {
    let metadata = std::fs::metadata(path)?;
    if !metadata.is_file() {
        return Err(EntitlementConfigLoadError::Io(io::Error::new(
            io::ErrorKind::InvalidInput,
            "entitlement configuration path is not a regular file",
        )));
    }
    if metadata.len() > max_bytes {
        return Err(EntitlementConfigLoadError::TooLarge);
    }
    let file = File::open(path)?;
    let metadata = file.metadata()?;
    if !metadata.is_file() {
        return Err(EntitlementConfigLoadError::Io(io::Error::new(
            io::ErrorKind::InvalidInput,
            "entitlement configuration path is not a regular file",
        )));
    }
    if metadata.len() > max_bytes {
        return Err(EntitlementConfigLoadError::TooLarge);
    }
    let mut bytes = Vec::new();
    file.take(max_bytes.saturating_add(1))
        .read_to_end(&mut bytes)?;
    if bytes.len() as u64 > max_bytes {
        return Err(EntitlementConfigLoadError::TooLarge);
    }
    Ok(bytes)
}
