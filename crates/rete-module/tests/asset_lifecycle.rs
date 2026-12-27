//! M2 asset/service lifecycle planning tests for profile switches
//! (PRD-1 section 7).

use std::collections::BTreeSet;

use rete_module::assets::{
    AssetDescriptor, LifecycleAction, ServiceDescriptor, is_empty, plan_profile_switch,
};
use rete_module::manifest::{
    AssetKind, AssetRef, ModuleId, ModuleManifest, Platform, ServiceKind, ServiceRef,
    seeds::seed_manifests,
};
use rete_module::profile::{Profile, Stage, compute_seed};

fn with_assets_and_services(mut manifests: Vec<ModuleManifest>) -> Vec<ModuleManifest> {
    for manifest in &mut manifests {
        match manifest.id.as_str() {
            "host.winsvc" => {
                manifest.services.push(ServiceRef {
                    name: "Rete".to_owned(),
                    kind: ServiceKind::SystemService,
                    platforms: vec![Platform::Windows],
                });
            }
            "system.awdl" => {
                manifest.assets.push(AssetRef {
                    name: "rete-awdl".to_owned(),
                    kind: AssetKind::Helper,
                    platforms: vec![Platform::Macos],
                });
            }
            "display.virtual" => {
                manifest.assets.push(AssetRef {
                    name: "rete-virtual-display".to_owned(),
                    kind: AssetKind::Driver,
                    platforms: vec![Platform::Windows, Platform::Macos],
                });
            }
            _ => {}
        }
    }
    manifests
}

fn profile_modules(
    manifests: &[ModuleManifest],
    profile: Profile,
    platform: Platform,
) -> Vec<ModuleId> {
    let units: BTreeSet<_> =
        compute_seed(manifests, profile, &[platform], Stage(1), None).expect("profile seed");
    let mut modules: Vec<ModuleId> = units.into_iter().map(|unit| unit.module).collect();
    modules.sort();
    modules.dedup();
    modules
}

#[test]
fn profile_switch_removes_leftover_services_and_assets() {
    let manifests = with_assets_and_services(seed_manifests());
    let full_windows = profile_modules(&manifests, Profile::Full, Platform::Windows);
    let controller_windows = profile_modules(&manifests, Profile::Controller, Platform::Windows);

    let actions = plan_profile_switch(
        &manifests,
        &full_windows,
        &controller_windows,
        &[Platform::Windows],
    );
    assert_eq!(
        actions,
        vec![LifecycleAction::RemoveService(ServiceDescriptor {
            module: ModuleId::new("host.winsvc"),
            name: "Rete".to_owned(),
            kind: ServiceKind::SystemService,
            platforms: vec![Platform::Windows],
        })],
        "full -> controller on Windows removes the host service and keeps display.virtual"
    );

    let full_macos = profile_modules(&manifests, Profile::Full, Platform::Macos);
    let controller_macos = profile_modules(&manifests, Profile::Controller, Platform::Macos);
    let actions = plan_profile_switch(
        &manifests,
        &full_macos,
        &controller_macos,
        &[Platform::Macos],
    );
    assert_eq!(
        actions,
        vec![LifecycleAction::RemoveAsset(AssetDescriptor {
            module: ModuleId::new("system.awdl"),
            name: "rete-awdl".to_owned(),
            kind: AssetKind::Helper,
            platforms: vec![Platform::Macos],
        })],
        "full -> controller on macOS removes the AWDL helper"
    );
    assert!(!is_empty(&actions));
}

#[test]
fn profile_switch_installs_assets_for_newly_included_modules() {
    let manifests = with_assets_and_services(seed_manifests());
    let full_windows = profile_modules(&manifests, Profile::Full, Platform::Windows);
    let controller_windows = profile_modules(&manifests, Profile::Controller, Platform::Windows);

    let actions = plan_profile_switch(
        &manifests,
        &controller_windows,
        &full_windows,
        &[Platform::Windows],
    );
    assert_eq!(
        actions,
        vec![LifecycleAction::InstallService(ServiceDescriptor {
            module: ModuleId::new("host.winsvc"),
            name: "Rete".to_owned(),
            kind: ServiceKind::SystemService,
            platforms: vec![Platform::Windows],
        })]
    );
}

#[test]
fn overlapping_modules_and_other_platforms_emit_no_actions() {
    let manifests = with_assets_and_services(seed_manifests());
    let full_windows = profile_modules(&manifests, Profile::Full, Platform::Windows);
    assert!(is_empty(&plan_profile_switch(
        &manifests,
        &full_windows,
        &full_windows,
        &[Platform::Windows],
    )));

    // system.awdl is macOS-only, so a Windows switch never removes its helper.
    let previous = vec![ModuleId::new("system.awdl")];
    assert!(is_empty(&plan_profile_switch(
        &manifests,
        &previous,
        &[],
        &[Platform::Windows],
    )));
    assert_eq!(
        plan_profile_switch(&manifests, &previous, &[], &[Platform::Macos]),
        vec![LifecycleAction::RemoveAsset(AssetDescriptor {
            module: ModuleId::new("system.awdl"),
            name: "rete-awdl".to_owned(),
            kind: AssetKind::Helper,
            platforms: vec![Platform::Macos],
        })]
    );
}
