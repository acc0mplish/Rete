//! PRD-723: join the M2-02 registration surface to M2-04 capability judgments.

#[path = "registered_capabilities/gate.rs"]
mod gate;
#[path = "registered_capabilities/matrix.rs"]
mod matrix;
#[path = "registered_capabilities/wire.rs"]
mod wire;

use std::collections::BTreeSet;

use rete_module::manifest::seeds::seed_manifests;
use rete_module::manifest::{ModuleKind, ModuleManifest, Platform, Role};
use rete_module::optional::{existing_optional_registrations, runtime_toggle_mapping};
use rete_module::profile::{SeedUnit, Stage, compute_seed};

use gate::{Scenario, assert_decision, check_gate, request};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Coverage {
    UndeclaredRole,
    UnsupportedPlatform,
    ExcludedSeed,
    Included,
}

fn coverage(manifest: &ModuleManifest, role: Role, platform: Platform, seeded: bool) -> Coverage {
    if !manifest.roles.contains(&role) {
        Coverage::UndeclaredRole
    } else if !manifest.platforms.for_role(role).contains(&platform) {
        Coverage::UnsupportedPlatform
    } else if !seeded {
        Coverage::ExcludedSeed
    } else {
        Coverage::Included
    }
}

#[test]
fn registered_optional_capabilities_follow_all_m2_cells() {
    let manifests = seed_manifests();
    let registrations = existing_optional_registrations(&manifests);
    assert_eq!(registrations.len(), 20);
    let mut extensions = BTreeSet::new();
    let registered: Vec<_> = registrations
        .iter()
        .map(|row| {
            let module = manifests
                .iter()
                .find(|item| item.id.as_str() == row.module.as_str())
                .unwrap_or_else(|| panic!("missing manifest for {}", row.module));
            assert_eq!(module.kind, ModuleKind::Optional);
            assert!(module.default_enabled);
            assert!(runtime_toggle_mapping(module.id.as_str()).is_some());
            let extension = module
                .protocol
                .as_ref()
                .map(|protocol| protocol.extension_id)
                .or(module.tombstone_extension_id)
                .expect("wire id or tombstone");
            assert!(
                extensions.insert(extension),
                "duplicate extension {extension}"
            );
            module
        })
        .collect();
    assert_eq!(extensions, (1..=20).collect());
    assert_eq!(
        registered
            .iter()
            .filter(|item| item.protocol.is_none())
            .count(),
        7
    );

    let cells = matrix::cells();
    assert_eq!(cells.len(), 19);
    assert_eq!(
        cells
            .iter()
            .map(|cell| &cell.id)
            .collect::<BTreeSet<_>>()
            .len(),
        19
    );
    let mut totals = [0; 4];
    let mut included_roles = [0; 6];
    let mut core_checks = 0;
    let mut wire_checks = 0;
    let mut snapshot_checks = 0;
    let mut representative_checks = 0;
    for cell in cells {
        let expected = cell.expected_seed();
        let seed = compute_seed(
            &manifests,
            cell.profile,
            &cell.platforms,
            Stage(2),
            cell.exclusion,
        )
        .unwrap_or_else(|error| panic!("{}: {error}", cell.id));
        assert_eq!(seed, expected, "{}", cell.id);
        for platform in cell.platforms {
            for scenario in Scenario::ALL {
                for (advertiser, role) in wire::SIDES {
                    let items = wire::advertisement(
                        advertiser, role, platform, &manifests, &seed, scenario,
                    );
                    for module in &registered {
                        let id = module.id.as_str();
                        let included = expected.contains(&SeedUnit::new(id, role));
                        let here = coverage(module, role, platform, included) == Coverage::Included;
                        let context =
                            format!("{}/{platform:?}/{role:?}/{id}/{scenario:?}", cell.id);
                        wire_checks += wire::assert_item(
                            &items,
                            module,
                            role,
                            here,
                            scenario.expected_denial(id).is_some(),
                            &context,
                        ) as usize;
                    }
                }
                for core in manifests
                    .iter()
                    .filter(|module| module.kind == ModuleKind::Core)
                {
                    for &role in &core.roles {
                        let unit = SeedUnit::new(core.id.as_str(), role);
                        if coverage(core, role, platform, expected.contains(&unit))
                            == Coverage::Included
                        {
                            let context = format!(
                                "{}/{platform:?}/{role:?}/{}/{scenario:?}",
                                cell.id, core.id
                            );
                            assert_decision(
                                &request(
                                    core,
                                    role,
                                    platform,
                                    seed.contains(&unit),
                                    scenario.inputs(core.id.as_str()),
                                ),
                                None,
                                &context,
                            );
                            core_checks += 1;
                        }
                    }
                }
            }
            for module in &registered {
                for role in Role::ALL {
                    let id = module.id.as_str();
                    let unit = SeedUnit::new(id, role);
                    let scope = coverage(module, role, platform, expected.contains(&unit));
                    totals[scope as usize] += 1;
                    representative_checks +=
                        matrix::assert_representative(&cell.id, platform, role, id, scope) as usize;
                    match scope {
                        Coverage::UndeclaredRole | Coverage::UnsupportedPlatform => continue,
                        Coverage::Included => included_roles[role.index()] += 1,
                        Coverage::ExcludedSeed => {}
                    }
                    snapshot_checks += check_gate(
                        module,
                        role,
                        platform,
                        seed.contains(&unit),
                        scope == Coverage::Included,
                        &cell.id,
                    ) as usize;
                }
            }
        }
    }
    assert_eq!(totals, [1700, 186, 190, 324]);
    assert_eq!(included_roles, [117, 177, 0, 3, 27, 0]);
    assert_eq!(wire_checks, 200 * Scenario::ALL.len());
    assert_eq!(core_checks, 159 * Scenario::ALL.len());
    assert_eq!(snapshot_checks, 297);
    assert_eq!(representative_checks, 11);
}
