//! Manifest validation tests: PRD-1 section 7 validation table rows, design
//! decision enforcement, residual field rules, and catalog fixtures.

mod common;

use airhand_module::audit::AuditEventKind;
use airhand_module::manifest::catalog;
use airhand_module::manifest::*;
use common::{assert_rule, valid_manifest};

#[test]
fn frozen_catalog_counts_and_invariants() {
    let specs = catalog::module_specs();
    assert_eq!(specs.len(), 61);
    let mut ids: Vec<&str> = specs.iter().map(|spec| spec.id).collect();
    ids.sort_unstable();
    ids.dedup();
    assert_eq!(ids.len(), 61);

    let advertised: Vec<&catalog::ModuleSpec> = specs
        .iter()
        .filter(|spec| catalog::is_advertised(spec.id))
        .collect();
    assert_eq!(advertised.len(), 18);
    let tombstones: Vec<&catalog::ModuleSpec> = specs
        .iter()
        .filter(|spec| catalog::is_tombstone(spec.id))
        .collect();
    assert_eq!(tombstones.len(), 14);
    for spec in specs {
        assert!(
            catalog::extension_id(spec.id).is_none()
                || catalog::tombstone_extension_id(spec.id).is_none(),
            "{} cannot be both advertised and tombstone",
            spec.id
        );
    }
    assert_eq!(
        catalog::module_spec("ui.branding").unwrap().kind,
        ModuleKind::Optional
    );
    assert_eq!(catalog::extension_id("ui.branding"), None);
    assert_eq!(catalog::tombstone_extension_id("ui.branding"), None);
}

#[test]
fn every_catalog_module_has_a_valid_fixture() {
    for spec in catalog::module_specs() {
        let manifest = valid_manifest(spec.id);
        manifest
            .validate()
            .unwrap_or_else(|error| panic!("{} valid fixture rejected: {error}", spec.id));
    }
}

#[test]
fn all_61_valid_manifests_pass_batch_validation() {
    let manifests: Vec<ModuleManifest> = catalog::module_specs()
        .iter()
        .map(|spec| valid_manifest(spec.id))
        .collect();
    validate_manifests(&manifests).expect("61 catalog fixtures should pass");
}

#[test]
fn validation_table_row_advertised_actions_length() {
    assert!(valid_manifest("terminal").validate().is_ok());
    let mut manifest = valid_manifest("terminal");
    manifest.advertised_actions.host.push("extra".to_owned());
    assert_rule(&manifest, ManifestRule::AdvertisedActionsLength);

    let mut manifest = valid_manifest("terminal");
    manifest.advertised_actions.controller.clear();
    assert_rule(&manifest, ManifestRule::AdvertisedActionsLength);

    let mut manifest = valid_manifest("terminal");
    manifest.advertised_actions.host[0] = "wrong-name".to_owned();
    assert_rule(&manifest, ManifestRule::AdvertisedActionsValue);

    let mut manifest = valid_manifest("terminal");
    manifest.advertised_actions.host = vec![
        "open-shell".to_owned(),
        "open-shell".to_owned(),
        "resize".to_owned(),
    ];
    assert_rule(&manifest, ManifestRule::AdvertisedActionsValue);
}

#[test]
fn validation_table_row_advertised_actions_exception() {
    assert!(valid_manifest("session.view-only").validate().is_ok());
    assert!(valid_manifest("ui.branding").validate().is_ok());
    for priority in [0u8, 2, 255] {
        let mut manifest = valid_manifest("terminal");
        manifest.advertise_priority = priority;
        assert_rule(&manifest, ManifestRule::AdvertisedActionsException);
    }
    let mut manifest = valid_manifest("session.view-only");
    manifest.advertised_actions.host = vec!["open-shell".to_owned()];
    assert_rule(&manifest, ManifestRule::AdvertisedActionsException);

    let mut manifest = valid_manifest("session.view-only");
    manifest.advertise_priority = 1;
    assert_rule(&manifest, ManifestRule::AdvertisedActionsException);

    let mut manifest = valid_manifest("ui.branding");
    manifest.advertised_actions.controller = vec!["x".to_owned()];
    assert_rule(&manifest, ManifestRule::AdvertisedActionsException);

    let mut manifest = valid_manifest("core.proto");
    manifest.advertise_priority = 1;
    assert_rule(&manifest, ManifestRule::AdvertisedActionsException);
}

#[test]
fn validation_table_row_roles_platforms_table() {
    assert!(valid_manifest("core.proto").validate().is_ok());
    assert!(valid_manifest("core.host").validate().is_ok());
    let mut manifest = valid_manifest("core.proto");
    manifest.platforms.host.pop();
    assert_rule(&manifest, ManifestRule::RolesPlatformsTable);

    let mut manifest = valid_manifest("core.host");
    manifest.roles.push(Role::Controller);
    manifest.platforms.controller.push(Platform::Windows);
    assert_rule(&manifest, ManifestRule::RolesPlatformsTable);

    let mut manifest = valid_manifest("media.mic");
    manifest.platforms.controller.pop();
    assert_rule(&manifest, ManifestRule::RolesPlatformsTable);
}

#[test]
fn validation_table_row_read_only_semantics() {
    assert!(valid_manifest("terminal").validate().is_ok());
    let mut manifest = valid_manifest("terminal");
    manifest.read_only_semantics = Some(ReadOnlyKind::ViewOnly);
    assert_rule(&manifest, ManifestRule::ReadOnlySemantics);

    let mut manifest = valid_manifest("terminal");
    manifest.read_only_semantics = None;
    assert_rule(&manifest, ManifestRule::ReadOnlySemantics);

    let mut manifest = valid_manifest("core.proto");
    manifest.read_only_semantics = Some(ReadOnlyKind::OutputOnly);
    assert_rule(&manifest, ManifestRule::ReadOnlySemantics);
}

#[test]
fn validation_table_row_platforms_times_roles() {
    assert!(valid_manifest("terminal").validate().is_ok());
    let mut manifest = valid_manifest("terminal");
    manifest.platforms.relay.push(Platform::Server);
    assert_rule(&manifest, ManifestRule::PlatformsRoles);

    let mut manifest = valid_manifest("terminal");
    manifest.platforms.host.clear();
    assert_rule(&manifest, ManifestRule::PlatformsRoles);

    let mut manifest = valid_manifest("core.proto");
    manifest.roles.retain(|role| *role != Role::Host);
    assert_rule(&manifest, ManifestRule::PlatformsRoles);
}

#[test]
fn validation_table_row_depends_on_for_role() {
    assert!(valid_manifest("terminal").validate().is_ok());
    let mut manifest = valid_manifest("terminal");
    manifest.depends_on.push(Dependency {
        module: ModuleId::new("core.identity"),
        for_role: Role::Host,
        target_role: Role::Host,
        build_when: BuildWhen {
            platforms: Vec::new(),
            roles: Vec::new(),
            for_role: Role::Controller,
        },
        runtime_when: None,
    });
    assert_rule(&manifest, ManifestRule::DependsOnForRole);

    let mut manifest = valid_manifest("terminal");
    manifest.depends_on.push(Dependency {
        module: ModuleId::new("core.identity"),
        for_role: Role::Agent,
        target_role: Role::Agent,
        build_when: BuildWhen {
            platforms: Vec::new(),
            roles: vec![Role::Agent],
            for_role: Role::Agent,
        },
        runtime_when: None,
    });
    assert!(
        manifest.validate().is_ok(),
        "matching build_when.for_role must pass"
    );
}

#[test]
fn entitlement_is_some_only_for_ui_branding() {
    let ui = valid_manifest("ui.branding");
    assert_eq!(ui.entitlement, Some(GrantId::ui_branding()));
    assert!(ui.validate().is_ok());

    let mut manifest = valid_manifest("ui.branding");
    manifest.entitlement = None;
    assert_rule(&manifest, ManifestRule::Entitlement);

    let mut manifest = valid_manifest("ui.branding");
    manifest.entitlement = Some(GrantId::new("ui.theme"));
    assert_rule(&manifest, ManifestRule::Entitlement);

    let mut functional_count = 0;
    for spec in catalog::module_specs() {
        if spec.id == "ui.branding" {
            continue;
        }
        functional_count += 1;
        let manifest = valid_manifest(spec.id);
        assert_eq!(manifest.entitlement, None, "{} must be free", spec.id);

        let mut bad = manifest.clone();
        bad.entitlement = Some(GrantId::ui_branding());
        assert_rule(&bad, ManifestRule::Entitlement);

        let mut bad = manifest;
        bad.entitlement = Some(GrantId::new("ui.other"));
        assert_rule(&bad, ManifestRule::Entitlement);
    }
    assert_eq!(functional_count, 60);
}

#[test]
fn ops_wall_accepts_only_control_lane_and_never_drop_policy() {
    let manifest = valid_manifest("ops.wall");
    let protocol = manifest.protocol.as_ref().expect("ops.wall is advertised");
    assert_eq!(protocol.lanes, vec![Lane::Control]);
    assert_eq!(protocol.drop_policy, DropPolicy::Never);
    assert_eq!(protocol.extension_id, 1008);
    assert!(manifest.validate().is_ok());

    for policy in [DropPolicy::DropOldest, DropPolicy::CoalesceLatest] {
        let mut bad = manifest.clone();
        bad.protocol.as_mut().unwrap().drop_policy = policy;
        assert_rule(&bad, ManifestRule::ProtocolDesignDecision);
    }

    let mut bad = manifest.clone();
    bad.protocol.as_mut().unwrap().lanes = vec![Lane::Control, Lane::Bulk];
    assert_rule(&bad, ManifestRule::ProtocolDesignDecision);

    let mut bad = manifest.clone();
    bad.protocol.as_mut().unwrap().lanes = vec![Lane::Bulk];
    assert_rule(&bad, ManifestRule::ProtocolDesignDecision);

    let mut bad = manifest.clone();
    bad.protocol.as_mut().unwrap().drop_policy = DropPolicy::DropOldest;
    bad.protocol.as_mut().unwrap().lanes = vec![Lane::Control, Lane::Bulk];
    assert_rule(&bad, ManifestRule::ProtocolDesignDecision);

    let mut bad = manifest;
    bad.protocol.as_mut().unwrap().max_frame_bytes += 1;
    assert_rule(&bad, ManifestRule::ProtocolNumbers);

    let mut terminal = valid_manifest("terminal");
    terminal.protocol.as_mut().unwrap().drop_policy = DropPolicy::DropOldest;
    assert_rule(&terminal, ManifestRule::ProtocolDesignDecision);
}

#[test]
fn module_standalone_session_modes_are_restricted_and_forced() {
    let standalone_ids: Vec<&str> = catalog::module_specs()
        .iter()
        .filter(|spec| catalog::session_modes(spec.id).contains(&SessionMode::ModuleStandalone))
        .map(|spec| spec.id)
        .collect();
    assert_eq!(standalone_ids, vec!["files.manager", "net.port-forward"]);

    for id in ["files.manager", "net.port-forward"] {
        let manifest = valid_manifest(id);
        assert!(
            manifest
                .session_modes
                .contains(&SessionMode::ModuleStandalone)
        );
        assert!(manifest.protocol.is_some());
        assert!(manifest.validate().is_ok());
    }

    let mut bad = valid_manifest("terminal");
    bad.session_modes = vec![SessionMode::Desktop, SessionMode::ModuleStandalone];
    assert_rule(&bad, ManifestRule::SessionModes);

    let mut bad = valid_manifest("files.manager");
    bad.session_modes = vec![SessionMode::ModuleStandalone];
    assert_rule(&bad, ManifestRule::SessionModes);

    let mut bad = valid_manifest("files.manager");
    bad.session_modes = vec![SessionMode::Desktop];
    assert_rule(&bad, ManifestRule::SessionModes);

    let mut bad = valid_manifest("files.manager");
    bad.session_modes = vec![
        SessionMode::Desktop,
        SessionMode::ModuleStandalone,
        SessionMode::ModuleStandalone,
    ];
    assert_rule(&bad, ManifestRule::SessionModes);

    let mut bad = valid_manifest("files.manager");
    bad.protocol = None;
    assert_rule(&bad, ManifestRule::SessionModes);

    let mut bad = valid_manifest("media.mic");
    bad.session_modes = vec![SessionMode::Desktop];
    assert_rule(&bad, ManifestRule::SessionModes);
}

#[test]
fn protocol_numbers_and_tombstone_rules() {
    let mut bad = valid_manifest("terminal");
    bad.protocol.as_mut().unwrap().extension_id = 13;
    assert_rule(&bad, ManifestRule::ProtocolNumbers);

    let mut bad = valid_manifest("terminal");
    bad.protocol.as_mut().unwrap().lanes = vec![Lane::Control];
    assert_rule(&bad, ManifestRule::ProtocolNumbers);

    let mut bad = valid_manifest("terminal");
    bad.protocol.as_mut().unwrap().max_frame_bytes = 1;
    assert_rule(&bad, ManifestRule::ProtocolNumbers);

    let mut bad = valid_manifest("terminal");
    bad.protocol.as_mut().unwrap().wire_min = 2;
    assert_rule(&bad, ManifestRule::ProtocolNumbers);

    let mut bad = valid_manifest("terminal");
    bad.protocol = None;
    assert_rule(&bad, ManifestRule::ProtocolNumbers);

    let mut bad = valid_manifest("terminal");
    bad.tombstone_extension_id = Some(12);
    assert_rule(&bad, ManifestRule::TombstoneExtensionId);

    let mut bad = valid_manifest("session.view-only");
    bad.tombstone_extension_id = None;
    assert_rule(&bad, ManifestRule::TombstoneExtensionId);

    let mut bad = valid_manifest("session.view-only");
    bad.protocol = Some(catalog::protocol_spec("terminal").unwrap());
    assert_rule(&bad, ManifestRule::ProtocolNumbers);

    let mut bad = valid_manifest("ui.branding");
    bad.protocol = Some(catalog::protocol_spec("terminal").unwrap());
    assert_rule(&bad, ManifestRule::ProtocolNumbers);

    let mut bad = valid_manifest("files.manager");
    bad.coalesce_key = Some("synthetic-coalesce".to_owned());
    assert_rule(&bad, ManifestRule::ProtocolNumbers);
}

#[test]
fn permission_rules_and_host_only_permissions() {
    let mut bad = valid_manifest("core.capture-encode");
    bad.permissions = vec![PermissionGrant {
        permission: Permission::ScreenCapture,
        platforms: vec![Platform::Windows],
        roles: vec![Role::Controller],
    }];
    assert_rule(&bad, ManifestRule::Permissions);

    let mut bad = valid_manifest("core.input");
    bad.permissions = vec![PermissionGrant {
        permission: Permission::InputInjection,
        platforms: vec![Platform::Windows],
        roles: vec![Role::Controller],
    }];
    assert_rule(&bad, ManifestRule::Permissions);

    let mut bad = valid_manifest("media.mic");
    bad.permissions.pop();
    assert_rule(&bad, ManifestRule::Permissions);

    let mut bad = valid_manifest("media.mic");
    bad.permissions.swap(0, 1);
    assert_rule(&bad, ManifestRule::Permissions);

    let mut bad = valid_manifest("media.mic");
    bad.permissions[0].roles = vec![Role::Host, Role::Controller];
    assert_rule(&bad, ManifestRule::Permissions);

    let mut bad = valid_manifest("media.mic");
    bad.permissions[0].platforms.clear();
    assert_rule(&bad, ManifestRule::Permissions);

    let mut bad = valid_manifest("media.camera");
    bad.permissions[0].platforms.push(Platform::Web);
    assert_rule(&bad, ManifestRule::Permissions);

    let mut bad = valid_manifest("terminal");
    bad.permissions.push(PermissionGrant {
        permission: Permission::FileAccess,
        platforms: vec![Platform::Windows],
        roles: vec![Role::Host],
    });
    assert_rule(&bad, ManifestRule::Permissions);

    let expected = catalog::permissions("core.input");
    assert_eq!(expected.len(), 2);
    assert_eq!(expected[0].permission, Permission::Accessibility);
    assert_eq!(expected[1].permission, Permission::InputInjection);
    assert_eq!(
        expected[0].platforms,
        vec![
            Platform::Windows,
            Platform::Macos,
            Platform::Linux,
            Platform::Android
        ]
    );
}

#[test]
fn role_code_paths_declaration_format() {
    let mut manifest = valid_manifest("terminal");
    manifest.role_code_paths.host = vec![
        "client/src-tauri/src/host/session.rs".to_owned(),
        "client/src-tauri/src/host/terminal/".to_owned(),
        "client/src-tauri/src/host/**".to_owned(),
    ];
    assert!(manifest.validate().is_ok());

    for invalid in [
        "client/src-tauri/src/host/{a,b}.rs",
        "/absolute/path.rs",
        "host/../secret.rs",
        "host\\session.rs",
        "host/session::Name",
        "host/with space.rs",
        "host//double.rs",
        "./host/session.rs",
    ] {
        let mut bad = valid_manifest("terminal");
        bad.role_code_paths.host = vec![invalid.to_owned()];
        assert_rule(&bad, ManifestRule::RoleCodePaths);
    }

    let mut bad = valid_manifest("terminal");
    bad.role_code_paths.local = vec!["client/src/host/session.rs".to_owned()];
    assert_rule(&bad, ManifestRule::RoleCodePaths);

    let mut bad = valid_manifest("terminal");
    bad.role_code_paths.host = vec![
        "client/src-tauri/src/host/session.rs".to_owned(),
        "client/src-tauri/src/host/session.rs".to_owned(),
    ];
    assert_rule(&bad, ManifestRule::RoleCodePaths);
}

#[test]
fn schema_identity_and_catalog_rules() {
    let mut bad = valid_manifest("terminal");
    bad.schema_version = 2;
    assert_rule(&bad, ManifestRule::SchemaVersion);

    let mut bad = valid_manifest("terminal");
    bad.id = ModuleId::new("Bad.Id");
    assert_rule(&bad, ManifestRule::ModuleId);

    let mut bad = valid_manifest("terminal");
    bad.id = ModuleId::new("unknown.module");
    assert_rule(&bad, ManifestRule::ModuleId);

    let mut bad = valid_manifest("terminal");
    bad.version = SemVer::new("1.2");
    assert_rule(&bad, ManifestRule::SemVer);

    let mut bad = valid_manifest("terminal");
    bad.kind = ModuleKind::Core;
    assert_rule(&bad, ManifestRule::Kind);

    let duplicate = vec![valid_manifest("terminal"), valid_manifest("terminal")];
    let error = validate_manifests(&duplicate).expect_err("duplicate IDs must fail");
    assert_eq!(error.rule, ManifestRule::ModuleIdDuplicate);
}

#[test]
fn residual_field_rules() {
    let mut bad = valid_manifest("media.mic");
    bad.sharing = Sharing::Shared;
    assert_rule(&bad, ManifestRule::Sharing);

    let mut bad = valid_manifest("terminal");
    bad.default_enabled = false;
    assert_rule(&bad, ManifestRule::DefaultEnabled);

    let mut bad = valid_manifest("ui.branding");
    bad.default_enabled = true;
    assert_rule(&bad, ManifestRule::DefaultEnabled);

    let mut bad = valid_manifest("terminal");
    bad.policy_tags.clear();
    assert_rule(&bad, ManifestRule::PolicyTags);

    let mut bad = valid_manifest("core.proto");
    bad.policy_tags = vec!["shell".to_owned()];
    assert_rule(&bad, ManifestRule::PolicyTags);

    let mut bad = valid_manifest("terminal");
    bad.policy_tags = vec!["shell".to_owned(), "shell".to_owned()];
    assert_rule(&bad, ManifestRule::PolicyTags);
}

#[test]
fn migration_settings_and_retention_rules() {
    let mut bad = valid_manifest("terminal");
    bad.settings_version = 1;
    assert_rule(&bad, ManifestRule::Migration);

    let mut bad = valid_manifest("terminal");
    bad.data_version = 1;
    bad.migration = Some(MigrationRef {
        from: 1,
        to: 1,
        path: "client/src-tauri/src/config.rs".to_owned(),
    });
    assert_rule(&bad, ManifestRule::Migration);

    for path in [
        "/absolute/path.rs",
        "client/../secret.rs",
        "client\\\\config.rs",
    ] {
        let mut bad = valid_manifest("terminal");
        bad.settings_version = 1;
        bad.migration = Some(MigrationRef {
            from: 0,
            to: 1,
            path: path.to_owned(),
        });
        assert_rule(&bad, ManifestRule::Migration);
    }

    let mut bad = valid_manifest("terminal");
    bad.settings_version = 1;
    bad.migration = Some(MigrationRef {
        from: 0,
        to: 99,
        path: "client/src-tauri/src/config.rs".to_owned(),
    });
    assert_rule(&bad, ManifestRule::Migration);

    let mut bad = valid_manifest("terminal");
    bad.data_version = 2;
    bad.migration = Some(MigrationRef {
        from: 0,
        to: 99,
        path: "client/src-tauri/src/config.rs".to_owned(),
    });
    assert_rule(&bad, ManifestRule::Migration);

    let mut bad_both_versions = valid_manifest("terminal");
    bad_both_versions.settings_version = 1;
    bad_both_versions.data_version = 2;
    bad_both_versions.migration = Some(MigrationRef {
        from: 0,
        to: 1,
        path: "client/src-tauri/src/config.rs".to_owned(),
    });
    assert_rule(&bad_both_versions, ManifestRule::Migration);

    let mut good = valid_manifest("terminal");
    good.settings_version = 1;
    good.migration = Some(MigrationRef {
        from: 0,
        to: 1,
        path: "client/src-tauri/src/config.rs".to_owned(),
    });
    assert!(good.validate().is_ok());

    let mut good = valid_manifest("terminal");
    good.settings_version = 1;
    good.data_version = 2;
    good.migration = Some(MigrationRef {
        from: 0,
        to: 2,
        path: "client/src-tauri/src/config.rs".to_owned(),
    });
    assert!(good.validate().is_ok());

    let mut bad = valid_manifest("terminal");
    bad.data_retention = DataRetention::KeepDays(0);
    assert_rule(&bad, ManifestRule::DataRetention);

    let mut good = valid_manifest("terminal");
    good.data_retention = DataRetention::DeleteOnDisable;
    assert!(good.validate().is_ok());

    let mut bad = valid_manifest("terminal");
    bad.settings_schema = Some(SettingsSchema { keys: Vec::new() });
    assert_rule(&bad, ManifestRule::SettingsSchema);

    let mut bad = valid_manifest("terminal");
    bad.settings_schema = Some(SettingsSchema {
        keys: vec![
            SettingKey {
                key: "a".to_owned(),
                kind: SettingKind::Bool,
            },
            SettingKey {
                key: "a".to_owned(),
                kind: SettingKind::Bool,
            },
        ],
    });
    assert_rule(&bad, ManifestRule::SettingsSchema);

    let mut bad = valid_manifest("terminal");
    bad.settings_schema = Some(SettingsSchema {
        keys: vec![SettingKey {
            key: "a".to_owned(),
            kind: SettingKind::Int { min: 10, max: 1 },
        }],
    });
    assert_rule(&bad, ManifestRule::SettingsSchema);

    let mut bad = valid_manifest("terminal");
    bad.settings_schema = Some(SettingsSchema {
        keys: vec![SettingKey {
            key: "a".to_owned(),
            kind: SettingKind::Enum(Vec::new()),
        }],
    });
    assert_rule(&bad, ManifestRule::SettingsSchema);

    let mut bad = valid_manifest("terminal");
    bad.settings_schema = Some(SettingsSchema {
        keys: vec![SettingKey {
            key: "remote_terminal".to_owned(),
            kind: SettingKind::Bool,
        }],
    });
    assert_rule(&bad, ManifestRule::SettingsSchema);

    let mut bad = valid_manifest("terminal");
    bad.config_keys = vec!["remote_terminal".to_owned()];
    assert_rule(&bad, ManifestRule::SettingsSchema);

    let mut bad = valid_manifest("terminal");
    bad.config_keys = vec!["remote_terminal".to_owned(), "theme".to_owned()];
    bad.settings_schema = Some(SettingsSchema {
        keys: vec![SettingKey {
            key: "remote_terminal".to_owned(),
            kind: SettingKind::Bool,
        }],
    });
    assert_rule(&bad, ManifestRule::SettingsSchema);

    let mut good = valid_manifest("terminal");
    good.config_keys = vec![
        "remote_terminal".to_owned(),
        "terminal_shell".to_owned(),
        "relay".to_owned(), // section owned elsewhere in a shared catalog
    ];
    good.settings_schema = Some(SettingsSchema {
        keys: vec![
            SettingKey {
                key: "remote_terminal".to_owned(),
                kind: SettingKind::Bool,
            },
            SettingKey {
                key: "terminal_shell".to_owned(),
                kind: SettingKind::String { max_bytes: 256 },
            },
        ],
    });
    assert!(good.validate().is_ok());
}

#[test]
fn conflicts_and_declaration_list_rules() {
    let mut bad = valid_manifest("terminal");
    bad.conflicts_with = vec![ModuleId::new("terminal")];
    assert_rule(&bad, ManifestRule::ConflictsWith);

    let mut bad = valid_manifest("terminal");
    bad.conflicts_with = vec![ModuleId::new("core.proto"), ModuleId::new("core.proto")];
    assert_rule(&bad, ManifestRule::ConflictsWith);

    let mut bad = valid_manifest("terminal");
    bad.conflicts_with = vec![ModuleId::new("Bad.Id")];
    assert_rule(&bad, ManifestRule::ConflictsWith);

    let mut good = valid_manifest("terminal");
    good.conflicts_with = vec![ModuleId::new("core.proto")];
    assert!(good.validate().is_ok());

    for exclusive in ["media.mic", "display.privacy", "display.virtual"] {
        let mut bad = valid_manifest(exclusive);
        bad.conflicts_with = vec![ModuleId::new("terminal")];
        assert_rule(&bad, ManifestRule::ConflictsWith);
    }

    let mut good = valid_manifest("ops.wall");
    good.conflicts_with = vec![ModuleId::new("terminal")];
    assert!(good.validate().is_ok());

    let mut bad = valid_manifest("terminal");
    bad.shared_data = vec![SharedDataId::new("pairing"), SharedDataId::new("pairing")];
    assert_rule(&bad, ManifestRule::DuplicateDeclarations);

    let mut bad = valid_manifest("terminal");
    bad.ui_surfaces = vec![UiSurface::Settings, UiSurface::Settings];
    assert_rule(&bad, ManifestRule::DuplicateDeclarations);

    let mut bad = valid_manifest("terminal");
    bad.lifecycle_hooks = vec![LifecycleHook::OnEnable, LifecycleHook::OnEnable];
    assert_rule(&bad, ManifestRule::DuplicateDeclarations);

    let mut bad = valid_manifest("terminal");
    bad.shared_fields = vec![
        SharedField {
            record: "device".to_owned(),
            field: "name".to_owned(),
            version: 1,
        },
        SharedField {
            record: "device".to_owned(),
            field: "name".to_owned(),
            version: 1,
        },
    ];
    assert_rule(&bad, ManifestRule::DuplicateDeclarations);

    let mut bad = valid_manifest("terminal");
    bad.audit_events = vec![AuditEventKind::Module, AuditEventKind::Module];
    assert_rule(&bad, ManifestRule::AuditEvents);

    let mut good = valid_manifest("terminal");
    good.audit_events = AuditEventKind::ALL.to_vec();
    assert!(good.validate().is_ok());
}

#[test]
fn asset_and_service_rules() {
    let mut bad = valid_manifest("terminal");
    bad.assets = vec![AssetRef {
        name: "Bad_Name".to_owned(),
        kind: AssetKind::Helper,
        platforms: vec![Platform::Windows],
    }];
    assert_rule(&bad, ManifestRule::AssetOrService);

    let mut bad = valid_manifest("terminal");
    bad.assets = vec![AssetRef {
        name: "helper".to_owned(),
        kind: AssetKind::Helper,
        platforms: vec![Platform::Server],
    }];
    assert_rule(&bad, ManifestRule::AssetOrService);

    let mut good = valid_manifest("terminal");
    good.assets = vec![AssetRef {
        name: "helper-2".to_owned(),
        kind: AssetKind::Helper,
        platforms: vec![Platform::Windows],
    }];
    assert!(good.validate().is_ok());

    let mut bad = valid_manifest("terminal");
    bad.services = vec![ServiceRef {
        name: "  ".to_owned(),
        kind: ServiceKind::SystemService,
        platforms: vec![Platform::Windows],
    }];
    assert_rule(&bad, ManifestRule::AssetOrService);

    let mut bad = valid_manifest("terminal");
    bad.services = vec![ServiceRef {
        name: "Rete Helper".to_owned(),
        kind: ServiceKind::SystemService,
        platforms: vec![Platform::Server],
    }];
    assert_rule(&bad, ManifestRule::AssetOrService);

    let mut good = valid_manifest("terminal");
    good.services = vec![ServiceRef {
        name: "Rete Helper".to_owned(),
        kind: ServiceKind::SystemService,
        platforms: vec![Platform::Windows],
    }];
    assert!(good.validate().is_ok());
}

#[test]
fn automation_mcp_two_item_declaration_rejects_mutations() {
    // R3-M1: PRD-1 section 7 no longer has `resource_classes`, so the two
    // automation.mcp items are its two surviving role/platform entries (Local
    // and Agent), while M0-04-seed-sources.md lists exactly two non-default
    // declarations for it: `tombstone_extension_id=1005` and
    // `policy_tags=["shell"]`. All of them, plus the new-Optional default
    // (`default_enabled=false`), are exercised below.
    let manifest = valid_manifest("automation.mcp");
    assert!(manifest.validate().is_ok());
    assert_eq!(manifest.roles, vec![Role::Local, Role::Agent]);
    assert_eq!(
        manifest.platforms.local,
        vec![Platform::Windows, Platform::Macos, Platform::Linux]
    );
    assert_eq!(
        manifest.platforms.agent,
        vec![Platform::Windows, Platform::Macos, Platform::Linux]
    );
    assert_eq!(manifest.tombstone_extension_id, Some(1005));
    assert!(manifest.protocol.is_none());
    assert_eq!(manifest.policy_tags, vec!["shell".to_owned()]);
    assert!(!manifest.default_enabled);

    // Item 1: the Local role/platform declaration.
    let mut bad = manifest.clone();
    bad.platforms.local.pop();
    assert_rule(&bad, ManifestRule::RolesPlatformsTable);

    let mut bad = manifest.clone();
    bad.platforms.local.push(Platform::Web);
    assert_rule(&bad, ManifestRule::RolesPlatformsTable);

    let mut bad = manifest.clone();
    bad.roles.retain(|role| *role != Role::Local);
    assert_rule(&bad, ManifestRule::PlatformsRoles);

    let mut bad = manifest.clone();
    bad.roles.retain(|role| *role != Role::Local);
    bad.platforms.local.clear();
    assert_rule(&bad, ManifestRule::RolesPlatformsTable);

    // Item 2: the Agent role/platform declaration.
    let mut bad = manifest.clone();
    bad.platforms.agent.pop();
    assert_rule(&bad, ManifestRule::RolesPlatformsTable);

    let mut bad = manifest.clone();
    bad.platforms.agent.push(Platform::Server);
    assert_rule(&bad, ManifestRule::RolesPlatformsTable);

    let mut bad = manifest.clone();
    bad.roles.retain(|role| *role != Role::Agent);
    assert_rule(&bad, ManifestRule::PlatformsRoles);

    let mut bad = manifest.clone();
    bad.roles.retain(|role| *role != Role::Agent);
    bad.platforms.agent.clear();
    assert_rule(&bad, ManifestRule::RolesPlatformsTable);

    // Tombstone/non-advertised declaration items.
    let mut bad = manifest.clone();
    bad.tombstone_extension_id = Some(1004);
    assert_rule(&bad, ManifestRule::TombstoneExtensionId);

    let mut bad = manifest.clone();
    bad.tombstone_extension_id = None;
    assert_rule(&bad, ManifestRule::TombstoneExtensionId);

    let mut bad = manifest.clone();
    bad.protocol = Some(catalog::protocol_spec("ops.wall").unwrap());
    assert_rule(&bad, ManifestRule::ProtocolNumbers);

    let mut bad = manifest.clone();
    bad.advertised_actions.host = vec!["open".to_owned()];
    assert_rule(&bad, ManifestRule::AdvertisedActionsException);

    let mut bad = manifest.clone();
    bad.advertise_priority = 1;
    assert_rule(&bad, ManifestRule::AdvertisedActionsException);

    // Frozen policy tag and new-Optional default.
    let mut bad = manifest.clone();
    bad.policy_tags.clear();
    assert_rule(&bad, ManifestRule::PolicyTags);

    let mut bad = manifest.clone();
    bad.policy_tags = vec!["file-transfer".to_owned()];
    assert_rule(&bad, ManifestRule::PolicyTags);

    let mut bad = manifest.clone();
    bad.default_enabled = true;
    assert_rule(&bad, ManifestRule::DefaultEnabled);

    // Local+Agent Optional modules are outside the Host/Controller
    // session-mode gate, so declaring a mode is rejected.
    let mut bad = manifest;
    bad.session_modes = vec![SessionMode::Desktop];
    assert_rule(&bad, ManifestRule::SessionModes);
}

#[test]
fn module_standalone_rejection_denominator_covers_all_non_allowed_modules() {
    // R3-M1 denominator: the 61-module catalog minus the two allowed
    // declarers must each reject ModuleStandalone; the two allowed modules
    // must require it.
    let allowed = ["files.manager", "net.port-forward"];
    let allowed_catalog: Vec<&str> = catalog::module_specs()
        .iter()
        .filter(|spec| catalog::session_modes(spec.id).contains(&SessionMode::ModuleStandalone))
        .map(|spec| spec.id)
        .collect();
    assert_eq!(allowed_catalog, allowed);
    for id in allowed {
        assert!(catalog::module_standalone_allowed(id));
    }
    assert!(!catalog::module_standalone_allowed("synthetic.coalesce"));

    let mut rejected = Vec::new();
    for spec in catalog::module_specs() {
        let manifest = valid_manifest(spec.id);
        if allowed.contains(&spec.id) {
            assert!(
                manifest
                    .session_modes
                    .contains(&SessionMode::ModuleStandalone),
                "{} must declare ModuleStandalone",
                spec.id
            );
            let mut missing = manifest;
            missing
                .session_modes
                .retain(|mode| *mode != SessionMode::ModuleStandalone);
            assert_rule(&missing, ManifestRule::SessionModes);
        } else {
            assert!(
                !manifest
                    .session_modes
                    .contains(&SessionMode::ModuleStandalone),
                "{} must not declare ModuleStandalone",
                spec.id
            );
            let mut bad = manifest;
            bad.session_modes.push(SessionMode::ModuleStandalone);
            assert_rule(&bad, ManifestRule::SessionModes);
            rejected.push(spec.id);
        }
    }
    assert_eq!(rejected.len(), 59, "61 catalog modules minus the 2 allowed");
    assert!(rejected.contains(&"automation.mcp"));
    assert!(rejected.contains(&"ops.power"));
    assert!(rejected.contains(&"terminal"));
}

/// PRD-1 section 7 has no `tier` field: the 2026-12-23 pricing decision
/// removed `resource_classes`/`Tier` and made all 60 feature modules free,
/// leaving `entitlement: Option<GrantId>` as the only paid/free declaration.
/// The R3-M1 "automation tier" misdeclaration fixture therefore covers the
/// surviving automation declarations: free entitlement (`None`), frozen
/// `kind`, new-module `default_enabled=false`, and the `shell` policy tag.
#[test]
fn automation_tier_misdeclaration_is_rejected() {
    for id in ["automation.cli", "automation.mcp", "agent.headless"] {
        let manifest = valid_manifest(id);
        assert_eq!(catalog::entitlement(id), None, "{id} has no paid tier");
        assert_eq!(manifest.entitlement, None);
        assert!(!manifest.default_enabled, "{id} is a new Optional module");
        assert!(manifest.validate().is_ok());

        for grant in [
            "ui.branding",
            "automation",
            "grant:automation-automation.mcp",
            "pro",
        ] {
            let mut bad = manifest.clone();
            bad.entitlement = Some(GrantId::new(grant));
            assert_rule(&bad, ManifestRule::Entitlement);
        }

        let mut bad = manifest.clone();
        bad.kind = ModuleKind::Core;
        assert_rule(&bad, ManifestRule::Kind);

        let mut bad = manifest;
        bad.default_enabled = !bad.default_enabled;
        assert_rule(&bad, ManifestRule::DefaultEnabled);
    }

    // Automation modules that carry policy tags must keep the frozen `shell`
    // mapping; another tier-like grouping is a policy_tags failure.
    for id in ["automation.cli", "automation.mcp"] {
        let mut bad = valid_manifest(id);
        bad.policy_tags = vec!["pro".to_owned()];
        assert_rule(&bad, ManifestRule::PolicyTags);
    }
}

#[test]
fn ops_power_accepts_only_control_lane_and_never_drop_policy() {
    let manifest = valid_manifest("ops.power");
    let protocol = manifest.protocol.as_ref().expect("ops.power is advertised");
    assert_eq!(protocol.extension_id, 1009);
    assert_eq!(protocol.lanes, vec![Lane::Control]);
    assert_eq!(protocol.drop_policy, DropPolicy::Never);
    assert_eq!(protocol.max_frame_bytes, 65_536);
    assert_eq!(protocol.queue_bytes, 65_536);
    assert_eq!(protocol.max_subsessions, 1);
    assert!(manifest.validate().is_ok());

    for policy in [DropPolicy::DropOldest, DropPolicy::CoalesceLatest] {
        let mut bad = manifest.clone();
        bad.protocol.as_mut().unwrap().drop_policy = policy;
        assert_rule(&bad, ManifestRule::ProtocolDesignDecision);
    }

    // Adding a Bulk lane is a table mismatch; when Bulk is present the
    // generic Bulk-less rule no longer fires, so compare_protocol_numbers
    // rejects the declaration.
    let mut bad = manifest.clone();
    bad.protocol.as_mut().unwrap().lanes = vec![Lane::Control, Lane::Bulk];
    bad.protocol.as_mut().unwrap().drop_policy = DropPolicy::DropOldest;
    assert_rule(&bad, ManifestRule::ProtocolNumbers);

    let mut bad = manifest.clone();
    bad.protocol.as_mut().unwrap().lanes = vec![Lane::Bulk];
    bad.protocol.as_mut().unwrap().drop_policy = DropPolicy::CoalesceLatest;
    bad.coalesce_key = Some("ops-power".to_owned());
    assert_rule(&bad, ManifestRule::ProtocolNumbers);

    let mut bad = manifest;
    bad.protocol.as_mut().unwrap().max_frame_bytes += 1;
    assert_rule(&bad, ManifestRule::ProtocolNumbers);
}

#[test]
fn bulk_less_protocols_must_declare_never_and_bulk_present_modules_may_differ() {
    // General Bulk-less Never rule: every advertised catalog module whose
    // frozen lanes omit Bulk must reject both non-Never policies.
    let mut bulk_less = Vec::new();
    for spec in catalog::module_specs() {
        let Some(protocol) = catalog::protocol_spec(spec.id) else {
            continue;
        };
        if protocol.lanes.contains(&Lane::Bulk) {
            continue;
        }
        bulk_less.push(spec.id);
        for policy in [DropPolicy::DropOldest, DropPolicy::CoalesceLatest] {
            let mut bad = valid_manifest(spec.id);
            bad.protocol.as_mut().unwrap().drop_policy = policy;
            assert_rule(&bad, ManifestRule::ProtocolDesignDecision);
        }
    }
    assert!(bulk_less.contains(&"ops.wall"));
    assert!(bulk_less.contains(&"ops.power"));
    assert!(bulk_less.contains(&"terminal"));
    assert_eq!(bulk_less.len(), 15, "13 legacy plus ops.wall and ops.power");

    // A Bulk-capable module whose declaration omits Bulk still obeys the
    // general rule rather than an allowlist of module names.
    let mut mutated = valid_manifest("files.manager");
    mutated.protocol.as_mut().unwrap().lanes = vec![Lane::Control];
    mutated.protocol.as_mut().unwrap().drop_policy = DropPolicy::DropOldest;
    assert_rule(&mutated, ManifestRule::ProtocolDesignDecision);

    // The same generic rule applies to synthetic Test-mode modules.
    let mut synthetic = valid_manifest("ops.wall");
    synthetic.id = ModuleId::new("synthetic.bulkless");
    let mut protocol = catalog::synthetic_protocol_spec(60_000).unwrap();
    protocol.lanes = vec![Lane::Control];
    protocol.drop_policy = DropPolicy::DropOldest;
    synthetic.protocol = Some(protocol);
    synthetic.advertised_actions = AdvertisedActions {
        host: Vec::new(),
        controller: Vec::new(),
    };
    synthetic.advertise_priority = 0;
    synthetic.session_modes.clear();
    assert_eq!(
        synthetic
            .validate_in(ValidationMode::Test)
            .unwrap_err()
            .rule,
        ManifestRule::ProtocolDesignDecision
    );

    // Bulk-present modules may keep a non-Never policy (synthetic 60001).
    let mut bulk_present = valid_manifest("ops.wall");
    bulk_present.id = ModuleId::new("synthetic.bulk");
    bulk_present.protocol = Some(catalog::synthetic_protocol_spec(60_001).unwrap());
    bulk_present.advertised_actions = AdvertisedActions {
        host: Vec::new(),
        controller: Vec::new(),
    };
    bulk_present.advertise_priority = 0;
    bulk_present.session_modes.clear();
    bulk_present
        .validate_in(ValidationMode::Test)
        .expect("bulk-present synthetic module with DropOldest must pass");
}

#[test]
fn synthetic_test_modules_are_validated_by_extension_only_in_test_mode() {
    let synthetic =
        |extension_id: u16, drop_policy: Option<DropPolicy>, coalesce_key: Option<&str>| {
            let mut manifest = valid_manifest("ops.wall");
            manifest.id = ModuleId::new("synthetic.coalesce");
            let mut protocol = catalog::synthetic_protocol_spec(extension_id).unwrap();
            if let Some(policy) = drop_policy {
                protocol.drop_policy = policy;
            }
            manifest.protocol = Some(protocol);
            manifest.coalesce_key = coalesce_key.map(str::to_owned);
            manifest.advertised_actions = AdvertisedActions {
                host: Vec::new(),
                controller: Vec::new(),
            };
            manifest.advertise_priority = 0;
            manifest.session_modes.clear();
            manifest
        };

    for (extension_id, coalesce) in [
        (60_000, None),
        (60_001, None),
        (60_002, Some("synthetic-coalesce")),
    ] {
        let manifest = synthetic(extension_id, None, coalesce);
        manifest
            .validate_in(ValidationMode::Test)
            .unwrap_or_else(|error| panic!("synthetic {extension_id} rejected: {error}"));
        assert_eq!(
            manifest
                .validate_in(ValidationMode::Release)
                .unwrap_err()
                .rule,
            ManifestRule::ModuleId
        );
    }

    let bad_policy = synthetic(60_000, Some(DropPolicy::DropOldest), None);
    assert_eq!(
        bad_policy
            .validate_in(ValidationMode::Test)
            .unwrap_err()
            .rule,
        ManifestRule::ProtocolNumbers
    );

    let missing_key = synthetic(60_002, None, None);
    assert_eq!(
        missing_key
            .validate_in(ValidationMode::Test)
            .unwrap_err()
            .rule,
        ManifestRule::ProtocolNumbers
    );

    let wrong_key = synthetic(60_002, None, Some("other-key"));
    assert_eq!(
        wrong_key
            .validate_in(ValidationMode::Test)
            .unwrap_err()
            .rule,
        ManifestRule::ProtocolNumbers
    );

    let mut bad_mode = synthetic(60_000, None, None);
    bad_mode.session_modes = vec![SessionMode::Desktop, SessionMode::ModuleStandalone];
    assert_eq!(
        bad_mode.validate_in(ValidationMode::Test).unwrap_err().rule,
        ManifestRule::SessionModes
    );
}

#[test]
fn datagram_rate_cap_is_declared_only_by_media_mic() {
    let mic = valid_manifest("media.mic");
    assert_eq!(
        mic.max_datagram_rate_per_sec,
        Some(catalog::MEDIA_MIC_MAX_DATAGRAM_RATE_PER_SEC)
    );
    assert_eq!(mic.max_datagram_rate_per_sec, Some(100));
    assert!(mic.validate().is_ok());

    let mut missing = valid_manifest("media.mic");
    missing.max_datagram_rate_per_sec = None;
    assert_rule(&missing, ManifestRule::DatagramRateCap);

    for cap in [Some(0), Some(50), Some(99), Some(101), Some(u32::MAX)] {
        let mut wrong = valid_manifest("media.mic");
        wrong.max_datagram_rate_per_sec = cap;
        assert_rule(&wrong, ManifestRule::DatagramRateCap);
    }

    for spec in catalog::module_specs() {
        if spec.id == "media.mic" {
            continue;
        }
        let manifest = valid_manifest(spec.id);
        assert_eq!(
            manifest.max_datagram_rate_per_sec, None,
            "{} must not declare a datagram rate cap",
            spec.id
        );
        assert!(
            manifest.validate().is_ok(),
            "{} non-mic baseline must validate",
            spec.id
        );
        let mut bad = manifest;
        bad.max_datagram_rate_per_sec = Some(100);
        assert_rule(&bad, ManifestRule::DatagramRateCap);
    }
}
