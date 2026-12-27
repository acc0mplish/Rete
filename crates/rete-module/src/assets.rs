//! M2 asset and OS service lifecycle planning (PRD-1 section 7).
//!
//! Manifests declare installable `assets` (driver, helper, installer) and
//! `services` (accessibility, foreground, broadcast, system service). This
//! module computes the install/remove set for a profile switch:
//!
//! * assets and services owned by modules present in the previous profile but
//!   absent from the next profile are removals (report leftovers, PRD-1
//!   section 7);
//! * assets and services owned by newly included modules are installs;
//! * declarations of modules present in both profiles are left unchanged;
//! * only declarations matching the target platform set participate.
//!
//! The planner is pure and deterministic; the host module loader passes the
//! resulting actions to its installer adapter. OS-specific installation is
//! owned by the installer/packaging path.

use std::collections::{BTreeMap, BTreeSet};

use crate::manifest::{
    AssetKind, AssetRef, ModuleId, ModuleManifest, Platform, ServiceKind, ServiceRef,
};

/// One asset declaration scoped to the target platform set.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct AssetDescriptor {
    /// Owning module.
    pub module: ModuleId,
    /// Asset name.
    pub name: String,
    /// Asset kind.
    pub kind: AssetKind,
    /// Matching target platforms, in manifest declaration order.
    pub platforms: Vec<Platform>,
}

/// One OS service declaration scoped to the target platform set.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct ServiceDescriptor {
    /// Owning module.
    pub module: ModuleId,
    /// OS service name.
    pub name: String,
    /// Service kind.
    pub kind: ServiceKind,
    /// Matching target platforms, in manifest declaration order.
    pub platforms: Vec<Platform>,
}

/// One install or remove action emitted by a profile switch.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum LifecycleAction {
    /// Install an asset.
    InstallAsset(AssetDescriptor),
    /// Remove an asset.
    RemoveAsset(AssetDescriptor),
    /// Install an OS service.
    InstallService(ServiceDescriptor),
    /// Remove an OS service.
    RemoveService(ServiceDescriptor),
}

/// Internal key used to match declarations across profiles by owner and name.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
enum DeclKey {
    Asset {
        module: ModuleId,
        name: String,
        kind: AssetKind,
    },
    Service {
        module: ModuleId,
        name: String,
        kind: ServiceKind,
    },
}

fn matching_platforms(declared: &[Platform], targets: &[Platform]) -> Vec<Platform> {
    declared
        .iter()
        .copied()
        .filter(|platform| targets.contains(platform))
        .collect()
}

fn collect_declarations<'a>(
    manifests: &'a [ModuleManifest],
    modules: &BTreeSet<ModuleId>,
    platforms: &[Platform],
) -> (
    BTreeMap<DeclKey, AssetDescriptor>,
    BTreeMap<DeclKey, ServiceDescriptor>,
) {
    let mut assets = BTreeMap::new();
    let mut services = BTreeMap::new();
    for manifest in manifests {
        if !modules.contains(&manifest.id) {
            continue;
        }
        for asset in &manifest.assets {
            let matching = matching_platforms(&asset.platforms, platforms);
            if matching.is_empty() {
                continue;
            }
            let descriptor = AssetDescriptor {
                module: manifest.id.clone(),
                name: asset.name.clone(),
                kind: asset.kind,
                platforms: matching,
            };
            assets.insert(asset_key(manifest, asset), descriptor);
        }
        for service in &manifest.services {
            let matching = matching_platforms(&service.platforms, platforms);
            if matching.is_empty() {
                continue;
            }
            let descriptor = ServiceDescriptor {
                module: manifest.id.clone(),
                name: service.name.clone(),
                kind: service.kind,
                platforms: matching,
            };
            services.insert(service_key(manifest, service), descriptor);
        }
    }
    (assets, services)
}

fn asset_key(manifest: &ModuleManifest, asset: &AssetRef) -> DeclKey {
    DeclKey::Asset {
        module: manifest.id.clone(),
        name: asset.name.clone(),
        kind: asset.kind,
    }
}

fn service_key(manifest: &ModuleManifest, service: &ServiceRef) -> DeclKey {
    DeclKey::Service {
        module: manifest.id.clone(),
        name: service.name.clone(),
        kind: service.kind,
    }
}

/// Plans asset and service actions for switching from `previous_modules` to
/// `next_modules` on `platforms`.
///
/// Removals come first (so leftovers from the previous profile are cleaned up
/// before new installs), then installs. Within each group actions are ordered
/// by owner module, name and kind.
pub fn plan_profile_switch(
    manifests: &[ModuleManifest],
    previous_modules: &[ModuleId],
    next_modules: &[ModuleId],
    platforms: &[Platform],
) -> Vec<LifecycleAction> {
    let previous: BTreeSet<ModuleId> = previous_modules.iter().cloned().collect();
    let next: BTreeSet<ModuleId> = next_modules.iter().cloned().collect();
    let removed: BTreeSet<ModuleId> = previous.difference(&next).cloned().collect();
    let added: BTreeSet<ModuleId> = next.difference(&previous).cloned().collect();

    let (previous_assets, previous_services) =
        collect_declarations(manifests, &previous, platforms);
    let (next_assets, next_services) = collect_declarations(manifests, &next, platforms);

    let mut actions = Vec::new();

    // Remove declarations that were installed for the previous profile and are
    // no longer part of the next profile.
    for manifest in manifests {
        if !removed.contains(&manifest.id) {
            continue;
        }
        for asset in &manifest.assets {
            let key = asset_key(manifest, asset);
            if let Some(descriptor) = previous_assets.get(&key)
                && !next_assets.contains_key(&key)
            {
                actions.push(LifecycleAction::RemoveAsset(descriptor.clone()));
            }
        }
        for service in &manifest.services {
            let key = service_key(manifest, service);
            if let Some(descriptor) = previous_services.get(&key)
                && !next_services.contains_key(&key)
            {
                actions.push(LifecycleAction::RemoveService(descriptor.clone()));
            }
        }
    }

    // Install declarations of modules newly added to the profile.
    for manifest in manifests {
        if !added.contains(&manifest.id) {
            continue;
        }
        for asset in &manifest.assets {
            let key = asset_key(manifest, asset);
            if let Some(descriptor) = next_assets.get(&key)
                && !previous_assets.contains_key(&key)
            {
                actions.push(LifecycleAction::InstallAsset(descriptor.clone()));
            }
        }
        for service in &manifest.services {
            let key = service_key(manifest, service);
            if let Some(descriptor) = next_services.get(&key)
                && !previous_services.contains_key(&key)
            {
                actions.push(LifecycleAction::InstallService(descriptor.clone()));
            }
        }
    }

    // `manifests` iteration order is catalog order; sort removals by module,
    // kind and name for deterministic output independent of manifest order.
    let mut removals: Vec<LifecycleAction> = actions
        .iter()
        .filter(|action| {
            matches!(
                action,
                LifecycleAction::RemoveAsset(_) | LifecycleAction::RemoveService(_)
            )
        })
        .cloned()
        .collect();
    let mut installs: Vec<LifecycleAction> = actions
        .into_iter()
        .filter(|action| {
            matches!(
                action,
                LifecycleAction::InstallAsset(_) | LifecycleAction::InstallService(_)
            )
        })
        .collect();
    let key_of = |action: &LifecycleAction| match action {
        LifecycleAction::RemoveAsset(asset) | LifecycleAction::InstallAsset(asset) => (
            0u8,
            asset.module.as_str().to_owned(),
            asset.name.clone(),
            format!("{:?}", asset.kind),
        ),
        LifecycleAction::RemoveService(service) | LifecycleAction::InstallService(service) => (
            1u8,
            service.module.as_str().to_owned(),
            service.name.clone(),
            format!("{:?}", service.kind),
        ),
    };
    removals.sort_by_key(key_of);
    installs.sort_by_key(key_of);
    removals.extend(installs);
    removals
}

/// Returns whether a profile switch declaration set is empty.
pub fn is_empty(actions: &[LifecycleAction]) -> bool {
    actions.is_empty()
}
