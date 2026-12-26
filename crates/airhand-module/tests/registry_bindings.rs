//! M0-03 registry binding tests: the generated Rust registry must match all
//! 61 seed manifests field by field, use compile-time module identifiers, and
//! expose an explicit compile-time app registry list.

use airhand_module::manifest::{
    AdvertisedActions, AssetRef, BuildWhen, Dependency, GrantId, ModuleId, ModuleKind,
    ModuleManifest, PermissionGrant, ProtocolSpec, RoleCodePaths, RolePlatforms, SemVer,
    ServiceRef, SettingKey, SettingKind, SettingsSchema, SharedDataId, SharedField, seeds,
};
use airhand_module::registry::{
    APP_REGISTRY, AppRegistry, ModuleId as RegistryModuleId, REGISTRY, RegistryAssetRef,
    RegistryDependency, RegistryEntry, RegistryMigrationRef, RegistryPermission, RegistryProtocol,
    RegistryRoleCodePaths, RegistryRolePlatforms, RegistryServiceRef, RegistrySettingKind,
    RegistrySettingsSchema, RegistrySharedField, entry,
};

fn strings(items: &'static [&'static str]) -> Vec<String> {
    items.iter().map(|value| (*value).to_owned()).collect()
}

fn manifest_ids(items: &'static [RegistryModuleId]) -> Vec<ModuleId> {
    items.iter().map(|id| ModuleId::new(id.as_str())).collect()
}

fn dependency(dep: &RegistryDependency) -> Dependency {
    Dependency {
        module: ModuleId::new(dep.module.as_str()),
        for_role: dep.for_role,
        target_role: dep.target_role,
        build_when: BuildWhen {
            platforms: dep.build_when.platforms.to_vec(),
            roles: dep.build_when.roles.to_vec(),
            for_role: dep.build_when.for_role,
        },
        runtime_when: dep.runtime_when,
    }
}

fn permission(grant: &RegistryPermission) -> PermissionGrant {
    PermissionGrant {
        permission: grant.permission,
        platforms: grant.platforms.to_vec(),
        roles: grant.roles.to_vec(),
    }
}

fn protocol(spec: &RegistryProtocol) -> ProtocolSpec {
    ProtocolSpec {
        extension_id: spec.extension_id,
        wire_min: spec.wire_min,
        wire_max: spec.wire_max,
        wire_security_floor: spec.wire_security_floor,
        lanes: spec.lanes.to_vec(),
        max_frame_bytes: spec.max_frame_bytes,
        queue_bytes: spec.queue_bytes,
        drop_policy: spec.drop_policy,
        max_subsessions: spec.max_subsessions,
    }
}

fn setting_kind(kind: RegistrySettingKind) -> SettingKind {
    match kind {
        RegistrySettingKind::Bool => SettingKind::Bool,
        RegistrySettingKind::Int { min, max } => SettingKind::Int { min, max },
        RegistrySettingKind::String { max_bytes } => SettingKind::String { max_bytes },
        RegistrySettingKind::Enum(values) => SettingKind::Enum(strings(values)),
    }
}

fn settings_schema(schema: &RegistrySettingsSchema) -> SettingsSchema {
    SettingsSchema {
        keys: schema
            .keys
            .iter()
            .map(|key| SettingKey {
                key: key.key.to_owned(),
                kind: setting_kind(key.kind),
            })
            .collect(),
    }
}

fn shared_field(field: &RegistrySharedField) -> SharedField {
    SharedField {
        record: field.record.to_owned(),
        field: field.field.to_owned(),
        version: field.version,
    }
}

fn migration(reference: &RegistryMigrationRef) -> airhand_module::manifest::MigrationRef {
    airhand_module::manifest::MigrationRef {
        from: reference.from,
        to: reference.to,
        path: reference.path.to_owned(),
    }
}

fn raw_platforms(platforms: &RegistryRolePlatforms) -> RolePlatforms {
    RolePlatforms {
        host: platforms.host.to_vec(),
        controller: platforms.controller.to_vec(),
        relay: platforms.relay.to_vec(),
        agent: platforms.agent.to_vec(),
        local: platforms.local.to_vec(),
        server: platforms.server.to_vec(),
    }
}

fn role_code_paths(paths: &RegistryRoleCodePaths) -> RoleCodePaths {
    RoleCodePaths {
        host: strings(paths.host),
        controller: strings(paths.controller),
        relay: strings(paths.relay),
        agent: strings(paths.agent),
        local: strings(paths.local),
        server: strings(paths.server),
    }
}

fn asset(item: &RegistryAssetRef) -> AssetRef {
    AssetRef {
        name: item.name.to_owned(),
        kind: item.kind,
        platforms: item.platforms.to_vec(),
    }
}

fn service(item: &RegistryServiceRef) -> ServiceRef {
    ServiceRef {
        name: item.name.to_owned(),
        kind: item.kind,
        platforms: item.platforms.to_vec(),
    }
}

fn to_manifest(entry: &RegistryEntry) -> ModuleManifest {
    ModuleManifest {
        schema_version: entry.schema_version,
        id: ModuleId::new(entry.id.as_str()),
        version: SemVer::new(entry.version),
        kind: entry.kind,
        depends_on: entry.depends_on.iter().map(dependency).collect(),
        conflicts_with: manifest_ids(entry.conflicts_with),
        platforms: raw_platforms(&entry.platforms),
        roles: entry.roles.to_vec(),
        entitlement: entry.entitlement.map(GrantId::new),
        sharing: entry.sharing,
        permissions: entry.permissions.iter().map(permission).collect(),
        protocol: entry.protocol.as_ref().map(protocol),
        tombstone_extension_id: entry.tombstone_extension_id,
        protocol_variants: strings(entry.protocol_variants),
        commands: strings(entry.commands),
        config_keys: strings(entry.config_keys),
        actions: strings(entry.actions),
        advertised_actions: AdvertisedActions {
            host: strings(entry.advertised_actions.host),
            controller: strings(entry.advertised_actions.controller),
        },
        notice_kinds: strings(entry.notice_kinds),
        shared_fields: entry.shared_fields.iter().map(shared_field).collect(),
        provisional_declarations: strings(entry.provisional_declarations),
        read_only_semantics: entry.read_only_semantics,
        advertise_priority: entry.advertise_priority,
        session_modes: entry.session_modes.to_vec(),
        coalesce_key: entry.coalesce_key.map(str::to_owned),
        role_code_paths: role_code_paths(&entry.role_code_paths),
        policy_tags: strings(entry.policy_tags),
        default_enabled: entry.default_enabled,
        settings_schema: entry.settings_schema.as_ref().map(settings_schema),
        settings_version: entry.settings_version,
        data_version: entry.data_version,
        migration: entry.migration.as_ref().map(migration),
        data_retention: entry.data_retention,
        shared_data: entry
            .shared_data
            .iter()
            .map(|value| SharedDataId::new(*value))
            .collect(),
        assets: entry.assets.iter().map(asset).collect(),
        services: entry.services.iter().map(service).collect(),
        ui_surfaces: entry.ui_surfaces.to_vec(),
        audit_events: entry.audit_events.to_vec(),
        lifecycle_hooks: entry.lifecycle_hooks.to_vec(),
        max_datagram_rate_per_sec: entry.max_datagram_rate_per_sec,
    }
}

#[test]
fn generated_registry_matches_all_61_seed_manifests() {
    let seeds = seeds::seed_manifests();
    assert_eq!(airhand_module::registry::SCHEMA_VERSION, 1);
    assert_eq!(airhand_module::registry::MODULE_COUNT, 61);
    assert_eq!(REGISTRY.len(), airhand_module::registry::MODULE_COUNT);
    assert_eq!(REGISTRY.len(), seeds.len());
    for (index, (entry, seed)) in REGISTRY.iter().zip(seeds.iter()).enumerate() {
        assert_eq!(entry.id.as_str(), seed.id.as_str(), "id at index {index}");
        assert_eq!(
            &to_manifest(entry),
            seed,
            "generated registry entry differs from seed {}",
            seed.id
        );
    }
}

#[test]
fn module_id_enum_round_trips_in_declaration_order() {
    let seeds = seeds::seed_manifests();
    let expected: Vec<&str> = seeds.iter().map(|manifest| manifest.id.as_str()).collect();
    let actual: Vec<&str> = RegistryModuleId::ALL.iter().map(|id| id.as_str()).collect();
    assert_eq!(actual, expected);

    let registry_ids: Vec<&str> = REGISTRY.iter().map(|entry| entry.id.as_str()).collect();
    assert_eq!(registry_ids, expected);

    let mut unique = actual.clone();
    unique.sort_unstable();
    unique.dedup();
    assert_eq!(unique.len(), 61);

    for id in RegistryModuleId::ALL {
        assert_eq!(RegistryModuleId::parse(id.as_str()), Some(id));
        let found = entry(id).unwrap_or_else(|| panic!("missing registry entry for {id:?}"));
        assert_eq!(found.id, id);
    }
    assert_eq!(RegistryModuleId::parse("unknown.module"), None);
    assert_eq!(RegistryModuleId::parse(""), None);
}

#[test]
fn app_registry_is_an_explicit_compile_time_list() {
    assert_eq!(APP_REGISTRY.entries().len(), 61);
    let declared: Vec<RegistryModuleId> = APP_REGISTRY.entries().to_vec();
    assert_eq!(declared, RegistryModuleId::ALL.to_vec());

    let mut unique = declared.clone();
    unique.sort();
    unique.dedup();
    assert_eq!(unique.len(), 61);

    for id in RegistryModuleId::ALL {
        assert!(APP_REGISTRY.contains(id), "app registry omits {id:?}");
    }

    const CUSTOM_ENTRIES: [RegistryModuleId; 2] =
        [RegistryModuleId::CoreProto, RegistryModuleId::Terminal];
    const CUSTOM: AppRegistry = AppRegistry::new(&CUSTOM_ENTRIES);
    assert_eq!(CUSTOM.entries(), &CUSTOM_ENTRIES);
    assert!(CUSTOM.contains(RegistryModuleId::CoreProto));
    assert!(CUSTOM.contains(RegistryModuleId::Terminal));
    assert!(!CUSTOM.contains(RegistryModuleId::CoreLink));
}

#[test]
fn generated_registry_covers_catalog_metadata() {
    let seeds = seeds::seed_manifests();
    let supported = |kind: ModuleKind| seeds.iter().filter(|m| m.kind == kind).count();
    assert_eq!(
        REGISTRY
            .iter()
            .filter(|e| e.kind == ModuleKind::Core)
            .count(),
        supported(ModuleKind::Core)
    );
    assert_eq!(
        REGISTRY
            .iter()
            .filter(|e| e.protocol.as_ref().is_some_and(|p| p.extension_id > 0))
            .count(),
        18
    );
    assert_eq!(
        REGISTRY
            .iter()
            .filter(|e| e.tombstone_extension_id.is_some())
            .count(),
        14
    );
}
