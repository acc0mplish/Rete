//! White-label brand update trust for the desktop updater.
//!
//! A white-label build embeds one white-label build setting
//! (`AIRHAND_WHITE_LABEL_CONFIG` at build time) and the brand's registered
//! ECDSA P-256 update public key (`AIRHAND_UPDATE_PUBLIC_KEY`). The trust
//! binding is the key ID contract for the existing P-256 updater:
//!
//! * the key ID is the first 16 bytes of `SHA-256` over the raw uncompressed
//!   SEC1 public key point (`0x04 || x || y`, 65 bytes) carried by the SPKI
//!   public key;
//! * the key ID must equal `update_signing_key_id` in the white-label build
//!   setting and `signing_key_id` in the signed update manifest.
//!
//! Base builds have no embedded white-label setting and use the update asset
//! template from `client/build-identity.json`
//! (`Airhand_<version>_<profile>_<target>`).

use std::fmt;

use airhand_entitlement::parse_white_label_config_json;
use airhand_entitlement::white_label::WhiteLabelLoadError;
use airhand_module::entitlement::{
    BrandUpdateError, UpdateArtifact, WhiteLabelConfig, accept_brand_update,
};
use airhand_module::identity::KeyId;
use base64::{Engine, engine::general_purpose::STANDARD};
use sha2::{Digest, Sha256};

/// DER prefix of an X.509 SubjectPublicKeyInfo for an uncompressed P-256 point.
pub(super) const P256_SPKI_PREFIX: &[u8] = b"\x30\x59\x30\x13\x06\x07\x2a\x86\x48\xce\x3d\x02\x01\x06\x08\x2a\x86\x48\xce\x3d\x03\x01\x07\x03\x42\x00";

#[cfg(airhand_white_label)]
const EMBEDDED_CONFIG_JSON: Option<&str> =
    Some(include_str!(concat!(env!("OUT_DIR"), "/white-label.json")));
#[cfg(not(airhand_white_label))]
const EMBEDDED_CONFIG_JSON: Option<&str> = None;

/// Returns the embedded white-label build setting for white-label builds and
/// `None` for base builds.
pub(super) fn embedded_config_json() -> Option<&'static str> {
    EMBEDDED_CONFIG_JSON
}

/// Updates fail closed when the embedded brand configuration or key is bad.
#[derive(Debug)]
pub(super) enum BrandTrustError {
    /// The embedded white-label build setting did not parse or validate.
    Config(WhiteLabelLoadError),
    /// The embedded update public key is not a P-256 SPKI public key.
    InvalidUpdateKey,
    /// The embedded update public key ID differs from the build setting.
    ConfigKeyMismatch {
        /// Key ID derived from the embedded update public key.
        expected: KeyId,
        /// Key ID declared by the white-label build setting.
        actual: KeyId,
    },
}

impl fmt::Display for BrandTrustError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Config(error) => write!(f, "white-label build setting: {error}"),
            Self::InvalidUpdateKey => f.write_str("invalid brand update public key"),
            Self::ConfigKeyMismatch { expected, actual } => write!(
                f,
                "brand update config key {actual:?} does not match update key {expected:?}"
            ),
        }
    }
}

impl std::error::Error for BrandTrustError {}

/// Validated local brand update trust (config + registered update key ID).
#[derive(Clone, Debug)]
pub(super) struct BrandTrust {
    config: WhiteLabelConfig,
    key_id: KeyId,
}

impl BrandTrust {
    /// Parses the white-label build setting and binds it to `update_public_key`
    /// (Base64 SPKI, the same value embedded from `AIRHAND_UPDATE_PUBLIC_KEY`).
    pub(super) fn from_config_json(
        config_json: &str,
        update_public_key: &str,
    ) -> Result<Self, BrandTrustError> {
        let config = parse_white_label_config_json(config_json.as_bytes())
            .map_err(BrandTrustError::Config)?;
        let point =
            p256_point_from_spki(update_public_key).ok_or(BrandTrustError::InvalidUpdateKey)?;
        let key_id = key_id_from_point(&point);
        if config.update_signing_key_id != key_id {
            return Err(BrandTrustError::ConfigKeyMismatch {
                expected: key_id,
                actual: config.update_signing_key_id,
            });
        }
        Ok(Self { config, key_id })
    }

    /// Renders the asset name bound to this brand, profile, version and target.
    pub(super) fn render_asset_name(&self, version: &str, target: &str) -> Option<String> {
        self.config.render_update_asset_name(version, target)
    }

    /// Checks brand, profile, channel, key ID and asset binding against the
    /// local white-label build setting.
    pub(super) fn accept(&self, artifact: &UpdateArtifact) -> Result<(), BrandUpdateError> {
        accept_brand_update(&self.config, artifact, self.key_id)
    }
}

/// Extracts the uncompressed SEC1 point from a Base64 P-256 SPKI public key.
pub(super) fn p256_point_from_spki(key: &str) -> Option<Vec<u8>> {
    let der = STANDARD.decode(key).ok()?;
    let point = der.strip_prefix(P256_SPKI_PREFIX)?;
    (point.len() == 65 && point[0] == 0x04).then(|| point.to_vec())
}

/// Derives the brand update key ID: first 16 bytes of SHA-256 of `point`.
pub(super) fn key_id_from_point(point: &[u8]) -> KeyId {
    let digest = Sha256::digest(point);
    let mut key_id = [0u8; 16];
    key_id.copy_from_slice(&digest[..16]);
    KeyId::from_bytes(key_id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fixture_public_key_derives_key_id_from_raw_point() {
        // Public key from .github/scripts/test-update.json; the same vector is
        // asserted by the publisher signing script tests.
        let fixture: serde_json::Value =
            serde_json::from_str(include_str!("../../../../.github/scripts/test-update.json"))
                .unwrap();
        let key = fixture["key"].as_str().unwrap();
        let point = p256_point_from_spki(key).unwrap();
        assert_eq!(point.len(), 65);
        assert_eq!(point[0], 0x04);
        assert_eq!(
            airhand_entitlement::hex::encode(key_id_from_point(&point).as_bytes()),
            "739634a4b02963ce80428bb5c9f186ef"
        );
    }

    #[test]
    fn malformed_public_keys_are_rejected() {
        assert!(p256_point_from_spki("not base64!").is_none());
        assert!(p256_point_from_spki("").is_none());
        let bad = STANDARD.encode(b"short");
        assert!(p256_point_from_spki(&bad).is_none());
    }
}
