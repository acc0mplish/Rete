//! M4 brand update key separation and asset binding with real Ed25519 keys.

use rete_entitlement::Ed25519Crypto;
use rete_entitlement::signer::TokenSigner;
use rete_module::entitlement::{
    BrandUpdateError, BrandUpdateKey, BrandUpdateTrust, ThemeBundle, ThemePalette, UpdateArtifact,
    WHITE_LABEL_SCHEMA_VERSION, WhiteLabelConfig,
};
use rete_module::identity::{IdentityCrypto, KeyId};
use rete_module::profile::Profile;

fn palette() -> ThemePalette {
    ThemePalette {
        accent: "#3366ff".to_owned(),
        background: "#ffffff".to_owned(),
        foreground: "#111111".to_owned(),
        surface: "#f5f5f5".to_owned(),
        on_accent: "#ffffff".to_owned(),
        danger: "#cc0000".to_owned(),
    }
}

fn config_for(brand_id: &str, profile: Profile, key_id: KeyId) -> WhiteLabelConfig {
    WhiteLabelConfig {
        schema_version: WHITE_LABEL_SCHEMA_VERSION,
        brand_id: brand_id.to_owned(),
        profile,
        display_name: format!("{brand_id} Remote"),
        icon_asset: format!("assets/brand/{brand_id}-icon.png"),
        logo_asset: None,
        theme: ThemeBundle {
            light: palette(),
            dark: palette(),
        },
        bundle_id: format!("com.{brand_id}.remote"),
        application_id: format!("com.{brand_id}.remote.android"),
        data_path: format!("{brand_id}_remote"),
        service_identifier: format!("{brand_id}_remote_service"),
        virtual_device_identifier: format!("{brand_id}_remote_display"),
        update_channel: format!("stable-{brand_id}-{}", profile.as_str()),
        update_asset_name: format!(
            "{brand_id}_Update_{{version}}_{{profile}}_{{brand}}_{{target}}"
        ),
        update_signing_key_id: key_id,
        default_server: format!("relay.{brand_id}.example:4433"),
    }
}

fn artifact_for(brand_id: &str, profile: Profile, key_id: KeyId) -> UpdateArtifact {
    UpdateArtifact {
        brand_id: brand_id.to_owned(),
        profile,
        channel: format!("stable-{brand_id}-{}", profile.as_str()),
        asset_name: format!(
            "{brand_id}_Update_1.2.3_{}_{brand_id}_macos-arm64.dmg",
            profile.as_str()
        ),
        version: "1.2.3".to_owned(),
        target: "macos-arm64.dmg".to_owned(),
        signing_key_id: key_id,
    }
}

const UPDATE_BINDING_DOMAIN: &str = "rete-update-v1";
const LEGACY_UPDATE_BINDING_DOMAIN: &str = "airhand-update-v1";

fn update_binding_payload_with_domain(artifact: &UpdateArtifact, domain: &str) -> Vec<u8> {
    format!(
        "{domain}\0{}\0{}\0{}\0{}\0{}\0{}",
        artifact.brand_id,
        artifact.profile.as_str(),
        artifact.channel,
        artifact.version,
        artifact.target,
        artifact.asset_name
    )
    .into_bytes()
}

fn update_binding_payload(artifact: &UpdateArtifact) -> Vec<u8> {
    update_binding_payload_with_domain(artifact, UPDATE_BINDING_DOMAIN)
}

#[test]
fn brand_update_keys_are_separate_and_signatures_do_not_cross_verify() {
    let acme_signer = TokenSigner::from_seed([0x11; 32]);
    let beta_signer = TokenSigner::from_seed([0x22; 32]);
    let acme_key = BrandUpdateKey::new(&Ed25519Crypto, "acme", acme_signer.public_key());
    let beta_key = BrandUpdateKey::new(&Ed25519Crypto, "beta", beta_signer.public_key());

    assert_eq!(acme_key.key_id, acme_signer.key_id());
    assert_eq!(beta_key.key_id, beta_signer.key_id());
    assert_ne!(acme_key.key_id, beta_key.key_id);
    assert_ne!(acme_key.public_key, beta_key.public_key);

    let trust =
        BrandUpdateTrust::from_entries(&Ed25519Crypto, vec![acme_key.clone(), beta_key.clone()])
            .unwrap();
    let acme_config = config_for("acme", Profile::Full, acme_key.key_id);
    let beta_config = config_for("beta", Profile::Controller, beta_key.key_id);
    acme_config.validate().unwrap();
    beta_config.validate().unwrap();

    let acme_artifact = artifact_for("acme", Profile::Full, acme_key.key_id);
    let beta_artifact = artifact_for("beta", Profile::Controller, beta_key.key_id);
    assert_eq!(trust.accept(&acme_config, &acme_artifact), Ok(&acme_key));
    assert_eq!(trust.accept(&beta_config, &beta_artifact), Ok(&beta_key));

    // A brand-signed update verifies only under that brand's update key.
    let payload = update_binding_payload(&acme_artifact);
    assert!(payload.starts_with(b"rete-update-v1\0"));
    let acme_signature = acme_signer.sign_bytes(&payload);
    assert!(Ed25519Crypto.verify_ed25519(&acme_key.public_key, &payload, &acme_signature));
    assert!(!Ed25519Crypto.verify_ed25519(&beta_key.public_key, &payload, &acme_signature));

    // The legacy airhand-update-v1 binding domain remains distinct and is
    // still verifiable for the one-major compatibility window.
    let legacy_payload =
        update_binding_payload_with_domain(&acme_artifact, LEGACY_UPDATE_BINDING_DOMAIN);
    assert!(legacy_payload.starts_with(b"airhand-update-v1\0"));
    assert_ne!(legacy_payload, payload);
    let legacy_signature = acme_signer.sign_bytes(&legacy_payload);
    assert!(Ed25519Crypto.verify_ed25519(&acme_key.public_key, &legacy_payload, &legacy_signature));
    assert!(!Ed25519Crypto.verify_ed25519(&acme_key.public_key, &payload, &legacy_signature));

    let beta_payload = update_binding_payload(&beta_artifact);
    let beta_signature = beta_signer.sign_bytes(&beta_payload);
    assert!(Ed25519Crypto.verify_ed25519(&beta_key.public_key, &beta_payload, &beta_signature));
    assert!(!Ed25519Crypto.verify_ed25519(&acme_key.public_key, &beta_payload, &beta_signature));

    // Using the wrong brand's key ID on an otherwise local artifact is rejected.
    let mut cross_signed = acme_artifact.clone();
    cross_signed.signing_key_id = beta_key.key_id;
    assert!(matches!(
        trust.accept(&acme_config, &cross_signed),
        Err(BrandUpdateError::UntrustedKey { .. })
    ));

    // Cross-brand update installs are rejected.
    assert!(matches!(
        trust.accept(&acme_config, &beta_artifact),
        Err(BrandUpdateError::OtherBrand { .. })
    ));
    assert!(matches!(
        trust.accept(&beta_config, &acme_artifact),
        Err(BrandUpdateError::OtherBrand { .. })
    ));

    // Profile binding: an artifact for controller does not install on the full
    // profile even when brand and channel tokens are present.
    let mut controller_asset = artifact_for("acme", Profile::Full, acme_key.key_id);
    controller_asset.asset_name = "acme_Update_1.2.3_controller_acme_macos-arm64.dmg".to_owned();
    assert!(matches!(
        trust.accept(&acme_config, &controller_asset),
        Err(BrandUpdateError::AssetNameMismatch { .. })
    ));

    // Updating an installed brand config to point at another brand's key is
    // rejected against the trust registry.
    let mismatched = config_for("acme", Profile::Full, beta_key.key_id);
    assert!(matches!(
        trust.accept(&mismatched, &acme_artifact),
        Err(BrandUpdateError::ConfigKeyMismatch { .. })
    ));

    // The trust registry refuses key IDs not derived from the public key and
    // key pairs shared between brands.
    assert_eq!(
        BrandUpdateTrust::from_entries(
            &Ed25519Crypto,
            vec![
                acme_key.clone(),
                BrandUpdateKey {
                    brand_id: "beta".to_owned(),
                    key_id: acme_key.key_id,
                    public_key: beta_key.public_key,
                },
            ],
        ),
        Err(BrandUpdateError::KeyIdMismatch {
            expected: beta_key.key_id,
            actual: acme_key.key_id,
        })
    );
    assert_eq!(
        BrandUpdateTrust::from_entries(
            &Ed25519Crypto,
            vec![
                acme_key.clone(),
                BrandUpdateKey::new(&Ed25519Crypto, "beta", acme_key.public_key),
            ],
        ),
        Err(BrandUpdateError::SharedPublicKey)
    );
}
