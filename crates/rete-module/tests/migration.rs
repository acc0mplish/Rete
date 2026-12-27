//! M2 settings/data migration and downgrade planning tests (PRD-1 section 7).

use rete_module::manifest::{MigrationRef, ModuleManifest, seeds::seed_manifests};
use rete_module::migration::{
    DowngradePolicy, MigrationBlockReason, ModuleLoadPlan, ModuleVersions, plan_module_load,
};

fn seed(id: &str) -> ModuleManifest {
    seed_manifests()
        .into_iter()
        .find(|manifest| manifest.id.as_str() == id)
        .unwrap_or_else(|| panic!("missing seed {id}"))
}

fn with_migration(
    mut manifest: ModuleManifest,
    settings_version: u32,
    data_version: u32,
    migration: Option<MigrationRef>,
) -> ModuleManifest {
    manifest.settings_version = settings_version;
    manifest.data_version = data_version;
    manifest.migration = migration;
    manifest
}

#[test]
fn fresh_and_current_modules_need_no_migration() {
    let manifest = seed("terminal");
    assert_eq!(
        plan_module_load(&manifest, None, DowngradePolicy::ReadOnly),
        ModuleLoadPlan::Initialize {
            versions: ModuleVersions::ZERO
        }
    );
    assert_eq!(
        plan_module_load(
            &manifest,
            Some(ModuleVersions::ZERO),
            DowngradePolicy::ReadOnly
        ),
        ModuleLoadPlan::Current {
            versions: ModuleVersions::ZERO
        }
    );
}

#[test]
fn version_bump_plans_the_manifest_migration() {
    let migration = MigrationRef {
        from: 0,
        to: 1,
        path: "client/src-tauri/src/config.rs".to_owned(),
    };
    let manifest = with_migration(seed("terminal"), 1, 0, Some(migration.clone()));
    manifest.validate().expect("fixture manifest is valid");

    assert_eq!(
        plan_module_load(
            &manifest,
            Some(ModuleVersions::ZERO),
            DowngradePolicy::ReadOnly
        ),
        ModuleLoadPlan::Migrate {
            from: ModuleVersions::ZERO,
            to: ModuleVersions::new(1, 0),
            migration,
        }
    );
}

#[test]
fn migration_target_uses_the_highest_of_settings_and_data_versions() {
    let migration = MigrationRef {
        from: 0,
        to: 2,
        path: "client/src-tauri/src/config.rs".to_owned(),
    };
    let manifest = with_migration(seed("terminal"), 1, 2, Some(migration.clone()));
    manifest.validate().expect("fixture manifest is valid");

    assert_eq!(
        plan_module_load(
            &manifest,
            Some(ModuleVersions::ZERO),
            DowngradePolicy::ReadOnly
        ),
        ModuleLoadPlan::Migrate {
            from: ModuleVersions::ZERO,
            to: ModuleVersions::new(1, 2),
            migration,
        }
    );
}

#[test]
fn missing_or_mismatched_migration_blocks_the_module() {
    let bumped = with_migration(seed("terminal"), 1, 0, None);
    assert_eq!(
        plan_module_load(
            &bumped,
            Some(ModuleVersions::ZERO),
            DowngradePolicy::ReadOnly
        ),
        ModuleLoadPlan::Unavailable {
            from: Some(ModuleVersions::ZERO),
            reason: MigrationBlockReason::MissingMigration { from: 0, to: 1 },
        }
    );

    let from_mismatch = with_migration(
        seed("terminal"),
        2,
        0,
        Some(MigrationRef {
            from: 0,
            to: 2,
            path: "client/src-tauri/src/config.rs".to_owned(),
        }),
    );
    assert_eq!(
        plan_module_load(
            &from_mismatch,
            Some(ModuleVersions::new(1, 0)),
            DowngradePolicy::ReadOnly
        ),
        ModuleLoadPlan::Unavailable {
            from: Some(ModuleVersions::new(1, 0)),
            reason: MigrationBlockReason::MigrationFromMismatch {
                stored: 1,
                migration_from: 0,
                to: 2,
            },
        }
    );

    let to_mismatch = with_migration(
        seed("terminal"),
        0,
        2,
        Some(MigrationRef {
            from: 0,
            to: 1,
            path: "client/src-tauri/src/config.rs".to_owned(),
        }),
    );
    assert_eq!(
        plan_module_load(
            &to_mismatch,
            Some(ModuleVersions::ZERO),
            DowngradePolicy::ReadOnly
        ),
        ModuleLoadPlan::Unavailable {
            from: Some(ModuleVersions::ZERO),
            reason: MigrationBlockReason::MigrationToMismatch {
                target: 2,
                migration_to: 1,
            },
        }
    );
}

#[test]
fn downgrade_selects_the_explicit_policy() {
    let manifest = with_migration(seed("terminal"), 1, 0, None);
    let stored = ModuleVersions::new(2, 0);

    assert_eq!(
        plan_module_load(&manifest, Some(stored), DowngradePolicy::ReadOnly),
        ModuleLoadPlan::Downgrade {
            from: stored,
            to: ModuleVersions::new(1, 0),
            policy: DowngradePolicy::ReadOnly,
        }
    );
    assert_eq!(
        plan_module_load(&manifest, Some(stored), DowngradePolicy::BackupAndReset),
        ModuleLoadPlan::Downgrade {
            from: stored,
            to: ModuleVersions::new(1, 0),
            policy: DowngradePolicy::BackupAndReset,
        }
    );
}
