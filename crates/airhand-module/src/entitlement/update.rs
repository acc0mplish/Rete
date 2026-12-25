//! Per-brand update signing key separation and update asset binding.
//!
//! PRD-rest appendix F (G2) requires:
//!
//! * update signing keys are separated per brand; a brand's key is never
//!   shared with another brand;
//! * update asset names bind both the brand ID and the profile ID so one
//!   brand's (or profile's) update cannot install onto another;
//! * the update channel and app identifiers bind the brand ID.
//!
//! [`BrandUpdateTrust`] records the brand-to-update-key mapping and rejects a
//! key ID or public key shared between brands. [`BrandUpdateTrust::accept`]
//! checks an [`UpdateArtifact`] against the local [`WhiteLabelConfig`]:
//! brand, profile, channel, signing key ID and rendered asset name must all
//! match. Cryptographic verification of the update manifest stays with the
//! update adapter; this module fixes the trust separation and binding rules.

use std::fmt;

use crate::identity::{IdentityCrypto, KeyId, PublicKey, derive_key_id};
use crate::profile::Profile;

use super::white_label::{
    RESERVED_BRAND_IDS, WhiteLabelConfig, WhiteLabelError, brand_id_is_valid,
};

/// Update signing key assigned to one brand.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BrandUpdateKey {
    /// Brand ID this key signs updates for.
    pub brand_id: String,
    /// Key ID; must equal the first 16 bytes of SHA-256 of `public_key`.
    pub key_id: KeyId,
    /// Update signing public key.
    pub public_key: PublicKey,
}

impl BrandUpdateKey {
    /// Creates a brand update key and derives its key ID from the public key.
    pub fn new(
        crypto: &impl IdentityCrypto,
        brand_id: impl Into<String>,
        public_key: PublicKey,
    ) -> Self {
        Self {
            brand_id: brand_id.into(),
            key_id: derive_key_id(crypto, &public_key),
            public_key,
        }
    }
}

/// Metadata of one update artifact as presented to a branded installation.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct UpdateArtifact {
    /// Brand that produced the artifact.
    pub brand_id: String,
    /// Build profile the artifact targets.
    pub profile: Profile,
    /// Update channel the artifact is published on.
    pub channel: String,
    /// Asset name (must match the brand's rendered asset template).
    pub asset_name: String,
    /// Artifact version string.
    pub version: String,
    /// Platform target suffix used in the asset name.
    pub target: String,
    /// Key ID that signed the update manifest.
    pub signing_key_id: KeyId,
}

/// Brand update trust or artifact binding rejection.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum BrandUpdateError {
    /// Brand ID format or reservation is invalid.
    InvalidBrandId {
        /// Offending brand ID.
        brand_id: String,
    },
    /// The brand already has a registered update key.
    DuplicateBrand {
        /// Duplicate brand ID.
        brand_id: String,
    },
    /// The same update key ID is registered for two different brands.
    SharedKeyId {
        /// Shared key ID.
        key_id: KeyId,
    },
    /// The update key ID is not derived from its public key.
    KeyIdMismatch {
        /// Expected key ID derived from the public key.
        expected: KeyId,
        /// Key ID carried by the key entry.
        actual: KeyId,
    },
    /// The same update public key is registered for two different brands.
    SharedPublicKey,
    /// The local brand has no registered update key.
    UnknownBrand {
        /// Brand ID without a registered key.
        brand_id: String,
    },
    /// The update signing key ID differs from the brand's registered key.
    UntrustedKey {
        /// Registered key ID for the brand.
        expected: KeyId,
        /// Key ID carried by the update artifact.
        actual: KeyId,
    },
    /// The white-label config's update key ID differs from the registered key.
    ConfigKeyMismatch {
        /// Registered key ID for the brand.
        expected: KeyId,
        /// Key ID in the white-label config.
        actual: KeyId,
    },
    /// Artifact was produced for another brand.
    OtherBrand {
        /// Locally installed brand ID.
        expected: String,
        /// Brand ID carried by the artifact.
        actual: String,
    },
    /// Artifact targets another profile.
    ProfileMismatch {
        /// Locally installed profile.
        expected: Profile,
        /// Profile targeted by the artifact.
        actual: Profile,
    },
    /// Artifact uses another update channel.
    ChannelMismatch {
        /// Locally configured channel.
        expected: String,
        /// Channel carried by the artifact.
        actual: String,
    },
    /// Asset name does not match the rendered brand/profile/version/target.
    AssetNameMismatch {
        /// Asset name rendered from the local config.
        expected: String,
        /// Asset name carried by the artifact.
        actual: String,
    },
    /// Artifact version or target cannot be rendered into an asset name.
    InvalidAssetComponent {
        /// Artifact version string.
        version: String,
        /// Artifact platform target suffix.
        target: String,
    },
    /// The local white-label config failed validation.
    InvalidConfig(WhiteLabelError),
}

impl fmt::Display for BrandUpdateError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidBrandId { brand_id } => write!(f, "invalid brand id {brand_id}"),
            Self::DuplicateBrand { brand_id } => write!(f, "duplicate brand {brand_id}"),
            Self::SharedKeyId { key_id } => write!(f, "shared update key id {key_id:?}"),
            Self::KeyIdMismatch { expected, actual } => {
                write!(f, "update key id {actual:?}, expected {expected:?}")
            }
            Self::SharedPublicKey => f.write_str("shared update public key"),
            Self::UnknownBrand { brand_id } => write!(f, "unknown brand {brand_id}"),
            Self::UntrustedKey { expected, actual } => {
                write!(f, "untrusted update key {actual:?}, expected {expected:?}")
            }
            Self::ConfigKeyMismatch { expected, actual } => {
                write!(f, "config update key {actual:?}, expected {expected:?}")
            }
            Self::OtherBrand { expected, actual } => {
                write!(f, "update for brand {actual}, installed brand {expected}")
            }
            Self::ProfileMismatch { expected, actual } => {
                write!(
                    f,
                    "update for profile {}, installed profile {expected}",
                    actual.as_str()
                )
            }
            Self::ChannelMismatch { expected, actual } => {
                write!(f, "update channel {actual}, expected {expected}")
            }
            Self::AssetNameMismatch { expected, actual } => {
                write!(f, "update asset {actual}, expected {expected}")
            }
            Self::InvalidAssetComponent { version, target } => {
                write!(
                    f,
                    "invalid update asset component: version {version}, target {target}"
                )
            }
            Self::InvalidConfig(error) => write!(f, "white-label config: {error}"),
        }
    }
}

impl std::error::Error for BrandUpdateError {}

/// Brand-to-update-key registry that enforces per-brand key separation.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct BrandUpdateTrust {
    entries: Vec<BrandUpdateKey>,
}

impl BrandUpdateTrust {
    /// Creates an empty registry.
    pub fn new() -> Self {
        Self::default()
    }

    /// Registers every key in `entries`; duplicate, shared or unbound keys fail.
    pub fn from_entries(
        crypto: &impl IdentityCrypto,
        entries: Vec<BrandUpdateKey>,
    ) -> Result<Self, BrandUpdateError> {
        let mut trust = Self::new();
        for entry in entries {
            trust.insert(crypto, entry)?;
        }
        Ok(trust)
    }

    /// Registers one brand update key.
    ///
    /// Rejects an invalid or reserved brand ID, a key ID that is not derived
    /// from its public key, a duplicate brand, a key ID already registered for
    /// another brand, and a public key already registered for another brand.
    pub fn insert(
        &mut self,
        crypto: &impl IdentityCrypto,
        key: BrandUpdateKey,
    ) -> Result<(), BrandUpdateError> {
        if !brand_id_is_valid(&key.brand_id) || RESERVED_BRAND_IDS.contains(&key.brand_id.as_str())
        {
            return Err(BrandUpdateError::InvalidBrandId {
                brand_id: key.brand_id,
            });
        }
        let expected = derive_key_id(crypto, &key.public_key);
        if expected != key.key_id {
            return Err(BrandUpdateError::KeyIdMismatch {
                expected,
                actual: key.key_id,
            });
        }
        if self
            .entries
            .iter()
            .any(|entry| entry.brand_id == key.brand_id)
        {
            return Err(BrandUpdateError::DuplicateBrand {
                brand_id: key.brand_id,
            });
        }
        if self
            .entries
            .iter()
            .any(|entry| entry.public_key == key.public_key)
        {
            return Err(BrandUpdateError::SharedPublicKey);
        }
        if self.entries.iter().any(|entry| entry.key_id == key.key_id) {
            return Err(BrandUpdateError::SharedKeyId { key_id: key.key_id });
        }
        self.entries.push(key);
        Ok(())
    }

    /// Returns the registered update key for `brand_id`.
    pub fn key_for(&self, brand_id: &str) -> Option<&BrandUpdateKey> {
        self.entries.iter().find(|entry| entry.brand_id == brand_id)
    }

    /// Returns all registered keys.
    pub fn entries(&self) -> &[BrandUpdateKey] {
        &self.entries
    }

    /// Checks that `artifact` may install into a build configured with
    /// `config` and returns the brand key that must verify its signature.
    pub fn accept<'a>(
        &'a self,
        config: &WhiteLabelConfig,
        artifact: &UpdateArtifact,
    ) -> Result<&'a BrandUpdateKey, BrandUpdateError> {
        check_artifact_header(config, artifact)?;
        let entry =
            self.key_for(&config.brand_id)
                .ok_or_else(|| BrandUpdateError::UnknownBrand {
                    brand_id: config.brand_id.clone(),
                })?;
        check_registered_key(config, artifact, entry.key_id)?;
        Ok(entry)
    }
}

/// Checks that `artifact` is bound to `config` and to the brand update key
/// `registered_key_id`.
///
/// This is the key-material-agnostic half of [`BrandUpdateTrust::accept`]:
/// adapters whose update signature keys are not represented by
/// [`BrandUpdateKey`] (for example the client's ECDSA P-256 update key) pass
/// the key ID derived from their registered key. The validation order matches
/// [`BrandUpdateTrust::accept`] after brand lookup.
pub fn accept_brand_update(
    config: &WhiteLabelConfig,
    artifact: &UpdateArtifact,
    registered_key_id: KeyId,
) -> Result<(), BrandUpdateError> {
    check_artifact_header(config, artifact)?;
    check_registered_key(config, artifact, registered_key_id)
}

fn check_artifact_header(
    config: &WhiteLabelConfig,
    artifact: &UpdateArtifact,
) -> Result<(), BrandUpdateError> {
    config.validate().map_err(BrandUpdateError::InvalidConfig)?;
    if artifact.brand_id != config.brand_id {
        return Err(BrandUpdateError::OtherBrand {
            expected: config.brand_id.clone(),
            actual: artifact.brand_id.clone(),
        });
    }
    if artifact.profile != config.profile {
        return Err(BrandUpdateError::ProfileMismatch {
            expected: config.profile,
            actual: artifact.profile,
        });
    }
    if artifact.channel != config.update_channel {
        return Err(BrandUpdateError::ChannelMismatch {
            expected: config.update_channel.clone(),
            actual: artifact.channel.clone(),
        });
    }
    Ok(())
}

fn check_registered_key(
    config: &WhiteLabelConfig,
    artifact: &UpdateArtifact,
    registered_key_id: KeyId,
) -> Result<(), BrandUpdateError> {
    if config.update_signing_key_id != registered_key_id {
        return Err(BrandUpdateError::ConfigKeyMismatch {
            expected: registered_key_id,
            actual: config.update_signing_key_id,
        });
    }
    if artifact.signing_key_id != registered_key_id {
        return Err(BrandUpdateError::UntrustedKey {
            expected: registered_key_id,
            actual: artifact.signing_key_id,
        });
    }
    let expected = config
        .render_update_asset_name(&artifact.version, &artifact.target)
        .ok_or_else(|| BrandUpdateError::InvalidAssetComponent {
            version: artifact.version.clone(),
            target: artifact.target.clone(),
        })?;
    if artifact.asset_name != expected {
        return Err(BrandUpdateError::AssetNameMismatch {
            expected,
            actual: artifact.asset_name.clone(),
        });
    }
    Ok(())
}
