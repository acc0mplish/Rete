//! 发布者在 CI 签名（.github/scripts/sign-update.mjs）。GitHub API 只用于发现候选版本。
//! 不信任镜像给出的链接、大小或摘要；验签后从仓库、版本和本机平台重建下载地址。
//!
//! White-label builds add optional signed brand fields to the same P-256 JSON
//! envelope (`brand_id`, `profile`, `channel`, `signing_key_id`). The new
//! manifest format is `rete-update-v1`; legacy `airhand-update-v1` envelopes
//! are still accepted for one major. Base manifests keep the original shape
//! and the update asset template from `client/build-identity.json`
//! (`Rete_<version>_<profile>_<target>`; legacy `Rete_<version>_<target>`
//! and `Airhand_<version>_<profile|profile-less>_<target>` aliases remain
//! accepted for the compiled profile and `full`); branded manifests must match
//! the embedded white-label build setting and the brand's registered update key.

use std::collections::HashMap;

use rete_module::entitlement::UpdateArtifact;
use rete_module::identity::KeyId;
use rete_module::profile::Profile;
use base64::{Engine, engine::general_purpose::STANDARD};
use ring::signature::{ECDSA_P256_SHA256_ASN1, UnparsedPublicKey};
use serde::Deserialize;

use super::brand::{self, BrandTrust, BrandTrustError, p256_point_from_spki};
use super::{Asset, Release};

pub(super) const PUBLIC_KEY: Option<&str> = crate::env_compat::pick_build(
    option_env!("RETE_UPDATE_PUBLIC_KEY"),
    option_env!("AIRHAND_UPDATE_PUBLIC_KEY"),
);

#[derive(Deserialize)]
struct Envelope {
    payload: String,
    signature: String,
}

#[derive(Deserialize)]
struct Manifest {
    format: String,
    repo: String,
    version: String,
    prerelease: bool,
    assets: HashMap<String, File>,
    /// White-label brand ID; absent on base manifests.
    #[serde(default)]
    brand_id: Option<String>,
    /// White-label build profile; absent on base manifests.
    #[serde(default)]
    profile: Option<String>,
    /// White-label update channel (`{stable|prerelease}-{brand}-{profile}`).
    #[serde(default)]
    channel: Option<String>,
    /// Brand update signing key ID (32 hex chars); absent on base manifests.
    #[serde(default)]
    signing_key_id: Option<String>,
}

#[derive(Deserialize)]
struct File {
    size: u64,
    sha256: String,
}

/// Resolves the embedded white-label build setting and update key, if this is
/// a white-label build. Fails closed with `Manifest` when the embedded config
/// or key is inconsistent.
pub(super) fn brand_trust() -> Result<Option<BrandTrust>, BrandTrustError> {
    let Some(config_json) = brand::embedded_config_json() else {
        return Ok(None);
    };
    let key = PUBLIC_KEY.ok_or(BrandTrustError::InvalidUpdateKey)?;
    BrandTrust::from_config_json(config_json, key).map(Some)
}

/// Base-compatible verifier used by tests: resolves the embedded brand trust
/// (none for base builds) and delegates to [`verify_with`].
#[cfg(test)]
pub(super) fn verify(
    text: &str,
    key: &str,
    repo: &str,
    candidate: &Release,
    suffix: &str,
    proxy: &str,
) -> Option<Release> {
    let brand = brand_trust().ok()?;
    verify_with(text, key, repo, candidate, suffix, proxy, brand.as_ref())
}

/// `candidate` 来自 pick，只用它的语义化版本和预发布标记。签名覆盖 payload 原始 UTF-8，不重新序列化。
pub(super) fn verify_with(
    text: &str,
    key: &str,
    repo: &str,
    candidate: &Release,
    suffix: &str,
    proxy: &str,
    brand: Option<&BrandTrust>,
) -> Option<Release> {
    let envelope: Envelope = serde_json::from_str(text).ok()?;
    // Node / Android 用 X.509 SPKI，ring 接受其中的未压缩 SEC1 公钥。只认 id-ecPublicKey + prime256v1。
    let point = p256_point_from_spki(key)?;
    let signature = STANDARD.decode(envelope.signature).ok()?;
    UnparsedPublicKey::new(&ECDSA_P256_SHA256_ASN1, &point)
        .verify(envelope.payload.as_bytes(), &signature)
        .ok()?;
    let signed: Manifest = serde_json::from_str(&envelope.payload).ok()?;
    if !matches!(signed.format.as_str(), "rete-update-v1" | "airhand-update-v1")
        || signed.repo != repo
        || signed.version != candidate.version
        || signed.prerelease != candidate.prerelease
    {
        return None;
    }
    let version = signed.version.clone();
    let (name, file) = match brand {
        Some(trust) => {
            let brand_id = signed.brand_id.as_deref()?;
            let profile = Profile::parse(signed.profile.as_deref()?).ok()?;
            let channel = signed.channel.as_deref()?;
            let signing_key_id =
                rete_entitlement::hex::decode_fixed::<16>(signed.signing_key_id.as_deref()?)
                    .map(KeyId::from_bytes)?;
            let name = trust.render_asset_name(&version, suffix)?;
            let file = signed.assets.get(&name)?;
            let artifact = UpdateArtifact {
                brand_id: brand_id.to_owned(),
                profile,
                channel: channel.to_owned(),
                asset_name: name.clone(),
                version: version.clone(),
                target: suffix.to_owned(),
                signing_key_id,
            };
            if trust.accept(&artifact).is_err() {
                return None;
            }
            (name, file)
        }
        None => {
            // Base builds only accept unchanged base manifests; a branded
            // artifact cannot install onto the base product.
            if signed.brand_id.is_some()
                || signed.profile.is_some()
                || signed.channel.is_some()
                || signed.signing_key_id.is_some()
            {
                return None;
            }
            let names = crate::build_info::update_asset_names(&version, suffix);
            let name = names
                .iter()
                .find(|name| **name == candidate.asset.name && signed.assets.contains_key(*name))
                .cloned()
                .or_else(|| {
                    names
                        .into_iter()
                        .find(|name| signed.assets.contains_key(name))
                })?;
            let file = signed.assets.get(&name)?;
            (name, file)
        }
    };
    if !(1..=super::install::MAX_SIZE).contains(&file.size) {
        return None;
    }
    let releases = format!("https://github.com/{repo}/releases");
    Some(Release {
        page: format!("{releases}/tag/v{version}"),
        asset: Asset {
            url: format!("{proxy}{releases}/download/v{version}/{name}"),
            name,
            size: file.size,
            sha256: Some(rete_link::secure::unhex32(&file.sha256)?),
            sums: None,
        },
        version,
        prerelease: signed.prerelease,
    })
}
