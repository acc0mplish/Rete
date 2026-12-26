//! Shared fixture builder for integration tests.
//!
//! Builds the minimal manifest that satisfies the frozen catalog tables for a
//! known module, so each validation test can mutate exactly one rule.

#![allow(dead_code)]

use airhand_module::manifest::catalog;
use airhand_module::manifest::*;

pub fn valid_manifest(id: &str) -> ModuleManifest {
    let spec = catalog::module_spec(id).expect("fixture id must be in the 61-module catalog");
    let advertised_actions = catalog::advertised_actions(id).unwrap_or(AdvertisedActions {
        host: Vec::new(),
        controller: Vec::new(),
    });
    let protocol = catalog::protocol_spec(id);
    let tombstone_extension_id = catalog::tombstone_extension_id(id);
    let roles = spec.roles.to_vec();
    let platforms = RolePlatforms {
        host: spec.platforms.host.to_vec(),
        controller: spec.platforms.controller.to_vec(),
        relay: spec.platforms.relay.to_vec(),
        agent: spec.platforms.agent.to_vec(),
        local: spec.platforms.local.to_vec(),
        server: spec.platforms.server.to_vec(),
    };
    ModuleManifest {
        schema_version: 1,
        id: ModuleId::new(id),
        version: SemVer::new("0.1.0"),
        kind: spec.kind,
        depends_on: Vec::new(),
        conflicts_with: Vec::new(),
        platforms,
        roles,
        entitlement: catalog::entitlement(id),
        sharing: catalog::sharing(id).expect("catalog module has sharing rule"),
        permissions: catalog::permissions(id),
        protocol,
        tombstone_extension_id,
        protocol_variants: Vec::new(),
        commands: Vec::new(),
        config_keys: Vec::new(),
        actions: Vec::new(),
        advertised_actions,
        notice_kinds: Vec::new(),
        shared_fields: Vec::new(),
        provisional_declarations: Vec::new(),
        read_only_semantics: catalog::read_only_semantics(id),
        advertise_priority: catalog::advertise_priority(id),
        session_modes: catalog::session_modes(id).to_vec(),
        coalesce_key: None,
        role_code_paths: RoleCodePaths::default(),
        policy_tags: catalog::policy_tags(id)
            .iter()
            .map(|tag| (*tag).to_owned())
            .collect(),
        default_enabled: catalog::default_enabled(id).expect("catalog module has default_enabled"),
        settings_schema: None,
        settings_version: 0,
        data_version: 0,
        migration: None,
        data_retention: DataRetention::KeepOnDisable,
        shared_data: Vec::new(),
        assets: Vec::new(),
        services: Vec::new(),
        ui_surfaces: Vec::new(),
        audit_events: Vec::new(),
        lifecycle_hooks: Vec::new(),
        max_datagram_rate_per_sec: catalog::max_datagram_rate_per_sec(id),
    }
}

pub fn assert_rule(manifest: &ModuleManifest, rule: ManifestRule) {
    let error = manifest
        .validate()
        .expect_err("manifest should have been rejected");
    assert_eq!(
        error.rule, rule,
        "expected {rule:?}, got {} ({:?})",
        error, error.rule
    );
}
