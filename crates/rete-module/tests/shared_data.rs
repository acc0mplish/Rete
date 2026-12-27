//! M2 shared-data consumer contract tests (PRD-1 section 7).

use rete_module::manifest::{ModuleId, SharedDataId, seeds::seed_manifests};
use rete_module::shared_data::{
    M2_SHARED_DATA_CONSUMERS, ResolvedSharedData, SharedDataError, SharedDataVersionStatus,
    resolve_m2_consumers, shared_data_version_status,
};

fn manifest_index(manifests: &[rete_module::manifest::ModuleManifest], id: &str) -> usize {
    manifests
        .iter()
        .position(|manifest| manifest.id.as_str() == id)
        .unwrap_or_else(|| panic!("missing seed {id}"))
}

#[test]
fn seeds_declare_exactly_the_m2_shared_data_consumers() {
    let manifests = seed_manifests();
    assert_eq!(M2_SHARED_DATA_CONSUMERS.len(), 2);
    assert_eq!(
        resolve_m2_consumers(&manifests).expect("seed shared_data declarations are valid"),
        vec![
            ResolvedSharedData {
                id: "address-book".to_owned(),
                consumer: ModuleId::new("devices.address-book"),
                version: 1,
            },
            ResolvedSharedData {
                id: "layout".to_owned(),
                consumer: ModuleId::new("core.controller"),
                version: 1,
            },
        ]
    );

    for manifest in &manifests {
        let declared: Vec<&str> = manifest
            .shared_data
            .iter()
            .map(SharedDataId::as_str)
            .collect();
        match manifest.id.as_str() {
            "devices.address-book" => assert_eq!(declared, vec!["address-book"]),
            "core.controller" => assert_eq!(declared, vec!["layout"]),
            _ => assert!(
                declared.is_empty(),
                "{} must not declare M2 shared_data: {declared:?}",
                manifest.id
            ),
        }
    }
}

#[test]
fn m1_pairing_boundary_is_not_touched() {
    let mut manifests = seed_manifests();
    let index = manifest_index(&manifests, "core.identity");
    manifests[index].shared_data = vec![SharedDataId::new("pairing")];
    let resolved =
        resolve_m2_consumers(&manifests).expect("M1 pairing does not affect M2 consumers");
    assert_eq!(resolved.len(), 2);
    assert_eq!(resolved[0].id, "address-book");
    assert_eq!(resolved[1].id, "layout");
}

#[test]
fn missing_unexpected_and_duplicate_declarations_are_rejected() {
    let mut manifests = seed_manifests();
    let index = manifest_index(&manifests, "devices.address-book");
    manifests[index].shared_data.clear();
    assert_eq!(
        resolve_m2_consumers(&manifests),
        Err(SharedDataError::MissingConsumer {
            id: "address-book",
            module: "devices.address-book",
        })
    );

    let mut manifests = seed_manifests();
    let index = manifest_index(&manifests, "core.controller");
    manifests[index]
        .shared_data
        .push(SharedDataId::new("address-book"));
    assert!(matches!(
        resolve_m2_consumers(&manifests),
        Err(SharedDataError::UnexpectedConsumer { id, module })
            if id == "address-book" && module.as_str() == "core.controller"
    ));

    let mut manifests = seed_manifests();
    let index = manifest_index(&manifests, "core.controller");
    manifests[index]
        .shared_data
        .push(SharedDataId::new("layout"));
    assert_eq!(
        resolve_m2_consumers(&manifests),
        Err(SharedDataError::DuplicateDeclaration {
            id: "layout".to_owned(),
            module: ModuleId::new("core.controller"),
        })
    );
}

#[test]
fn version_sources_must_exist_and_agree() {
    let mut manifests = seed_manifests();
    let index = manifest_index(&manifests, "devices.address-book");
    manifests[index].shared_fields[0].version = 2;
    assert!(matches!(
        resolve_m2_consumers(&manifests),
        Err(SharedDataError::InconsistentVersion { id, .. }) if id == "address-book"
    ));

    let mut manifests = seed_manifests();
    let index = manifest_index(&manifests, "display.virtual");
    manifests[index]
        .shared_fields
        .retain(|field| field.field != "virtual_layout");
    assert!(matches!(
        resolve_m2_consumers(&manifests),
        Err(SharedDataError::MissingVersionSource { id, .. }) if id == "layout"
    ));
}

#[test]
fn shared_data_version_contract_reports_current_migration_and_downgrade() {
    let resolved = ResolvedSharedData {
        id: "address-book".to_owned(),
        consumer: ModuleId::new("devices.address-book"),
        version: 1,
    };
    assert_eq!(
        shared_data_version_status(&resolved, 1),
        SharedDataVersionStatus::Current
    );
    assert_eq!(
        shared_data_version_status(&resolved, 0),
        SharedDataVersionStatus::MigrationRequired { from: 0, to: 1 }
    );
    assert_eq!(
        shared_data_version_status(&resolved, 2),
        SharedDataVersionStatus::Downgrade { from: 2, to: 1 }
    );
}
