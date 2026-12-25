//! M4 per-brand update key separation and asset binding tests
//! (PRD-rest appendix F, G2).

mod common;

use airhand_module::entitlement::{
    BrandUpdateError, BrandUpdateKey, BrandUpdateTrust, ThemeBundle, ThemePalette, UpdateArtifact,
    WHITE_LABEL_SCHEMA_VERSION, WhiteLabelConfig, WhiteLabelError, WhiteLabelRule,
    accept_brand_update,
};
use airhand_module::identity::{KeyId, derive_key_id};
use airhand_module::profile::Profile;
use common::{FixtureCrypto, pk_a, pk_b, pk_c};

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
        update_asset_name: "Brand_{version}_{profile}_{brand}_{target}".to_owned(),
        update_signing_key_id: key_id,
        default_server: format!("relay.{brand_id}.example:4433"),
    }
}

fn acme_key() -> BrandUpdateKey {
    BrandUpdateKey::new(&FixtureCrypto, "acme", pk_a())
}

fn beta_key() -> BrandUpdateKey {
    BrandUpdateKey::new(&FixtureCrypto, "beta", pk_b())
}

fn artifact_for(brand: &str, profile: Profile, signing_key_id: KeyId) -> UpdateArtifact {
    UpdateArtifact {
        brand_id: brand.to_owned(),
        profile,
        channel: format!("stable-{brand}-{}", profile.as_str()),
        asset_name: format!("Brand_1.2.3_{}_{brand}_macos-arm64.dmg", profile.as_str()),
        version: "1.2.3".to_owned(),
        target: "macos-arm64.dmg".to_owned(),
        signing_key_id,
    }
}

fn acme_artifact(profile: Profile) -> UpdateArtifact {
    artifact_for("acme", profile, acme_key().key_id)
}

#[test]
fn brand_update_keys_must_be_unique_per_brand() {
    let acme = acme_key();
    let beta = beta_key();
    assert_ne!(acme.key_id, beta.key_id);
    assert_ne!(acme.public_key, beta.public_key);

    let trust =
        BrandUpdateTrust::from_entries(&FixtureCrypto, vec![acme.clone(), beta.clone()]).unwrap();
    assert_eq!(trust.entries().len(), 2);
    assert_eq!(trust.key_for("acme"), Some(&acme));
    assert_eq!(trust.key_for("beta"), Some(&beta));
    assert!(trust.key_for("gamma").is_none());

    let mut duplicate_brand = BrandUpdateTrust::new();
    duplicate_brand
        .insert(&FixtureCrypto, acme.clone())
        .unwrap();
    assert_eq!(
        duplicate_brand.insert(
            &FixtureCrypto,
            BrandUpdateKey::new(&FixtureCrypto, "acme", pk_c())
        ),
        Err(BrandUpdateError::DuplicateBrand {
            brand_id: "acme".to_owned()
        })
    );

    // Key ID must be derived from the registered public key.
    let mismatched_key_id = BrandUpdateKey {
        brand_id: "beta".to_owned(),
        key_id: acme.key_id,
        public_key: pk_c(),
    };
    let mut mismatched = BrandUpdateTrust::new();
    mismatched.insert(&FixtureCrypto, acme.clone()).unwrap();
    assert_eq!(
        mismatched.insert(&FixtureCrypto, mismatched_key_id),
        Err(BrandUpdateError::KeyIdMismatch {
            expected: derive_key_id(&FixtureCrypto, &pk_c()),
            actual: acme.key_id
        })
    );

    // Same public key (and therefore same key ID) under another brand.
    let shared_public_key = BrandUpdateKey::new(&FixtureCrypto, "beta", acme.public_key);
    let mut shared_public = BrandUpdateTrust::new();
    shared_public.insert(&FixtureCrypto, acme.clone()).unwrap();
    assert_eq!(
        shared_public.insert(&FixtureCrypto, shared_public_key),
        Err(BrandUpdateError::SharedPublicKey)
    );

    for brand in ["Acme", "acme-", ""] {
        let mut trust = BrandUpdateTrust::new();
        assert_eq!(
            trust.insert(
                &FixtureCrypto,
                BrandUpdateKey::new(&FixtureCrypto, brand, pk_c())
            ),
            Err(BrandUpdateError::InvalidBrandId {
                brand_id: brand.to_owned()
            })
        );
    }
    for reserved in ["airhand", "rete", "base", "default"] {
        let mut trust = BrandUpdateTrust::new();
        assert_eq!(
            trust.insert(
                &FixtureCrypto,
                BrandUpdateKey::new(&FixtureCrypto, reserved, pk_c())
            ),
            Err(BrandUpdateError::InvalidBrandId {
                brand_id: reserved.to_owned()
            })
        );
    }
}

#[test]
fn brand_update_rejects_cross_brand_profile_key_and_asset() {
    let acme = acme_key();
    let beta = beta_key();
    let trust =
        BrandUpdateTrust::from_entries(&FixtureCrypto, vec![acme.clone(), beta.clone()]).unwrap();
    let acme_config = config_for("acme", Profile::Full, acme.key_id);
    let beta_config = config_for("beta", Profile::Controller, beta.key_id);
    acme_config.validate().unwrap();
    beta_config.validate().unwrap();

    // Matching update is accepted and returns the brand key.
    let artifact = acme_artifact(Profile::Full);
    assert_eq!(trust.accept(&acme_config, &artifact), Ok(&acme));
    assert_eq!(
        trust.accept(
            &beta_config,
            &artifact_for("beta", Profile::Controller, beta.key_id)
        ),
        Ok(&beta)
    );

    // Another brand's update does not install on this brand.
    assert!(matches!(
        trust.accept(&acme_config, &acme_artifact(Profile::Controller)),
        Err(BrandUpdateError::ProfileMismatch { .. })
    ));
    assert!(matches!(
        trust.accept(
            &acme_config,
            &UpdateArtifact {
                brand_id: "beta".to_owned(),
                ..acme_artifact(Profile::Full)
            }
        ),
        Err(BrandUpdateError::OtherBrand { .. })
    ));

    // Channel must match the local brand + profile channel.
    assert!(matches!(
        trust.accept(
            &acme_config,
            &UpdateArtifact {
                channel: "stable-beta-full".to_owned(),
                ..acme_artifact(Profile::Full)
            }
        ),
        Err(BrandUpdateError::ChannelMismatch { .. })
    ));

    // Signing key ID must be the local brand's registered update key.
    assert!(matches!(
        trust.accept(&acme_config, &UpdateArtifact {
            signing_key_id: beta.key_id,
            ..acme_artifact(Profile::Full)
        }),
        Err(BrandUpdateError::UntrustedKey { expected, actual })
            if expected == acme.key_id && actual == beta.key_id
    ));

    // Asset name from another brand/profile is rejected even if metadata is
    // spoofed to look local.
    let wrong_asset = UpdateArtifact {
        asset_name: "Brand_1.2.3_controller_acme_macos-arm64.dmg".to_owned(),
        ..acme_artifact(Profile::Full)
    };
    assert!(matches!(
        trust.accept(&acme_config, &wrong_asset),
        Err(BrandUpdateError::AssetNameMismatch { .. })
    ));
    let cross_brand_asset = UpdateArtifact {
        asset_name: "Brand_1.2.3_full_beta_macos-arm64.dmg".to_owned(),
        ..acme_artifact(Profile::Full)
    };
    assert!(matches!(
        trust.accept(&acme_config, &cross_brand_asset),
        Err(BrandUpdateError::AssetNameMismatch { .. })
    ));

    // Unregistered brand, config key mismatch and invalid config are rejected.
    let gamma_key = BrandUpdateKey::new(&FixtureCrypto, "gamma", pk_c());
    let gamma_config = config_for("gamma", Profile::Full, gamma_key.key_id);
    assert_eq!(
        trust.accept(
            &gamma_config,
            &artifact_for("gamma", Profile::Full, gamma_key.key_id)
        ),
        Err(BrandUpdateError::UnknownBrand {
            brand_id: "gamma".to_owned()
        })
    );
    let mismatched_config = config_for("acme", Profile::Full, beta.key_id);
    assert_eq!(
        trust.accept(&mismatched_config, &acme_artifact(Profile::Full)),
        Err(BrandUpdateError::ConfigKeyMismatch {
            expected: acme.key_id,
            actual: beta.key_id
        })
    );
    let mut invalid_config = acme_config.clone();
    invalid_config.display_name.clear();
    assert_eq!(
        trust.accept(&invalid_config, &acme_artifact(Profile::Full)),
        Err(BrandUpdateError::InvalidConfig(WhiteLabelError {
            field: "display_name".to_owned(),
            rule: WhiteLabelRule::Empty
        }))
    );

    // Asset name is rendered for the artifact version and target.
    let bad_version = UpdateArtifact {
        version: "1.2.3/bad".to_owned(),
        ..acme_artifact(Profile::Full)
    };
    assert!(matches!(
        trust.accept(&acme_config, &bad_version),
        Err(BrandUpdateError::InvalidAssetComponent { .. })
    ));

    // A build config's update key must differ from every other brand's key.
    let key_ids = [acme.key_id, beta.key_id, gamma_key.key_id];
    assert_ne!(key_ids[0], key_ids[1]);
    assert_ne!(key_ids[1], key_ids[2]);
    assert_ne!(key_ids[0], key_ids[2]);
}

#[test]
fn key_material_agnostic_accept_checks_registered_key_id() {
    let acme = acme_key();
    let beta = beta_key();
    let config = config_for("acme", Profile::Full, acme.key_id);
    let artifact = acme_artifact(Profile::Full);
    assert_eq!(accept_brand_update(&config, &artifact, acme.key_id), Ok(()));
    assert!(matches!(
        accept_brand_update(&config, &artifact, beta.key_id),
        Err(BrandUpdateError::ConfigKeyMismatch { .. })
    ));
    let config_beta = config_for("acme", Profile::Full, beta.key_id);
    let beta_artifact = UpdateArtifact {
        signing_key_id: beta.key_id,
        ..artifact.clone()
    };
    assert_eq!(
        accept_brand_update(&config_beta, &beta_artifact, beta.key_id),
        Ok(())
    );
    assert!(matches!(
        accept_brand_update(&config, &beta_artifact, acme.key_id),
        Err(BrandUpdateError::UntrustedKey { .. })
    ));
}
