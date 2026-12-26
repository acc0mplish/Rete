//! Schema-type tests for the manifest contract frozen by PRD-1 section 7.

use airhand_module::audit::AuditEventKind;
use airhand_module::manifest::*;

#[test]
fn module_id_format_accepts_catalog_style_ids_only() {
    for valid in [
        "core.proto",
        "media.metal-decode",
        "session.view-only",
        "ui.branding",
        "host.winsvc",
    ] {
        assert!(
            ModuleId::new(valid).is_valid_format(),
            "{valid} should be a valid ModuleId"
        );
    }
    for invalid in [
        "",
        "Media.Mic",
        ".media",
        "media.",
        "media..mic",
        "media.mic-",
        "-media.mic",
        "media/mic",
    ] {
        assert!(
            !ModuleId::new(invalid).is_valid_format(),
            "{invalid} should not be a valid ModuleId"
        );
    }
}

#[test]
fn grant_id_has_one_frozen_value() {
    let grant = GrantId::ui_branding();
    assert_eq!(grant.as_str(), "ui.branding");
    assert!(grant.is_valid());
    assert_eq!(grant, GrantId::new("ui.branding"));
    assert!(!GrantId::new("ui.theme").is_valid());
}

#[test]
fn semver_requires_three_numeric_components() {
    for valid in ["0.1.0", "0.5.7", "1.2.3", "10.0.9"] {
        assert!(SemVer::new(valid).is_valid(), "{valid} should be SemVer");
    }
    for invalid in [
        "", "1", "1.2", "1.2.3.4", "1.2.x", "01.2.3", "1.02.3", "1.2.03", "v1.2.3",
    ] {
        assert!(
            !SemVer::new(invalid).is_valid(),
            "{invalid} should not be SemVer"
        );
    }
}

#[test]
fn enum_order_and_wire_details_match_the_schema() {
    assert_eq!(
        Platform::ALL.map(Platform::as_str),
        [
            "Windows", "Macos", "Linux", "Android", "Ios", "Web", "Server"
        ]
    );
    assert_eq!(
        Role::ALL.map(Role::key),
        ["host", "controller", "relay", "agent", "local", "server"]
    );
    assert_eq!(Role::ALL.map(Role::index), [0, 1, 2, 3, 4, 5]);
    assert_eq!(Permission::ALL.len(), 9);
    assert_eq!(
        Permission::ALL,
        [
            Permission::Microphone,
            Permission::Camera,
            Permission::Accessibility,
            Permission::ScreenCapture,
            Permission::InputInjection,
            Permission::DriverInstall,
            Permission::Autostart,
            Permission::FileAccess,
            Permission::NetworkListen,
        ]
    );
    assert_eq!(
        SessionMode::ALL,
        [
            SessionMode::Desktop,
            SessionMode::Terminal,
            SessionMode::Application,
            SessionMode::ViewOnly,
            SessionMode::Extension,
            SessionMode::DeviceAction,
            SessionMode::ModuleStandalone,
        ]
    );
    assert_eq!(ReadOnlyKind::OutputOnly.as_u8(), 0);
    assert_eq!(ReadOnlyKind::DownloadOnly.as_u8(), 1);
    assert_eq!(ReadOnlyKind::InjectBlocked.as_u8(), 2);
    assert_eq!(ReadOnlyKind::ViewOnly.as_u8(), 3);
    assert_eq!(ReadOnlyKind::from_u8(1), Some(ReadOnlyKind::DownloadOnly));
    assert_eq!(ReadOnlyKind::from_u8(4), None);

    assert_eq!(
        AuditEventKind::ALL.map(AuditEventKind::as_str),
        ["session", "module", "policy", "approval"]
    );
}

#[test]
fn role_keyed_maps_return_each_role_slice() {
    let platforms = RolePlatforms {
        host: vec![Platform::Windows, Platform::Linux],
        controller: vec![Platform::Web],
        ..RolePlatforms::default()
    };
    assert_eq!(
        platforms.for_role(Role::Host),
        &[Platform::Windows, Platform::Linux]
    );
    assert_eq!(platforms.for_role(Role::Controller), &[Platform::Web]);
    assert!(platforms.for_role(Role::Agent).is_empty());
    assert_eq!(
        platforms.union_sorted(),
        vec![Platform::Windows, Platform::Linux, Platform::Web]
    );

    let paths = RoleCodePaths {
        host: vec!["host/session.rs".to_owned()],
        ..RoleCodePaths::default()
    };
    assert_eq!(paths.for_role(Role::Host), &["host/session.rs".to_owned()]);
    assert!(paths.for_role(Role::Local).is_empty());
}

#[test]
fn manifest_shape_covers_every_schema_field() {
    let manifest = ModuleManifest {
        schema_version: 1,
        id: ModuleId::new("terminal"),
        version: SemVer::new("0.1.0"),
        kind: ModuleKind::Optional,
        depends_on: vec![Dependency {
            module: ModuleId::new("core.identity"),
            for_role: Role::Host,
            target_role: Role::Host,
            build_when: BuildWhen {
                platforms: vec![],
                roles: vec![],
                for_role: Role::Host,
            },
            runtime_when: None,
        }],
        conflicts_with: vec![],
        platforms: RolePlatforms {
            host: vec![Platform::Windows],
            ..RolePlatforms::default()
        },
        roles: vec![Role::Host],
        entitlement: None,
        sharing: Sharing::Shared,
        permissions: vec![PermissionGrant {
            permission: Permission::FileAccess,
            platforms: vec![Platform::Windows],
            roles: vec![Role::Host],
        }],
        protocol: Some(ProtocolSpec {
            extension_id: 12,
            wire_min: 1,
            wire_max: 1,
            wire_security_floor: 1,
            lanes: vec![],
            max_frame_bytes: 0,
            queue_bytes: 0,
            drop_policy: DropPolicy::Never,
            max_subsessions: 0,
        }),
        tombstone_extension_id: None,
        protocol_variants: vec!["HostMsg::Terminal".to_owned()],
        commands: vec![],
        config_keys: vec![],
        actions: vec![],
        advertised_actions: AdvertisedActions {
            host: vec![
                "open-shell".to_owned(),
                "send-input".to_owned(),
                "resize".to_owned(),
            ],
            controller: vec![String::new(), String::new(), String::new()],
        },
        notice_kinds: vec![],
        shared_fields: vec![SharedField {
            record: "device".to_owned(),
            field: "name".to_owned(),
            version: 1,
        }],
        provisional_declarations: vec![],
        read_only_semantics: Some(ReadOnlyKind::OutputOnly),
        advertise_priority: 1,
        session_modes: vec![SessionMode::Terminal],
        coalesce_key: None,
        role_code_paths: RoleCodePaths::default(),
        policy_tags: vec!["shell".to_owned()],
        default_enabled: true,
        settings_schema: Some(SettingsSchema {
            keys: vec![SettingKey {
                key: "remote_terminal".to_owned(),
                kind: SettingKind::Bool,
            }],
        }),
        settings_version: 0,
        data_version: 0,
        migration: Some(MigrationRef {
            from: 0,
            to: 1,
            path: "client/src-tauri/src/config.rs".to_owned(),
        }),
        data_retention: DataRetention::KeepOnDisable,
        shared_data: vec![SharedDataId::new("address-book")],
        assets: vec![AssetRef {
            name: "helper".to_owned(),
            kind: AssetKind::Helper,
            platforms: vec![Platform::Windows],
        }],
        services: vec![ServiceRef {
            name: "Rete Helper".to_owned(),
            kind: ServiceKind::SystemService,
            platforms: vec![Platform::Windows],
        }],
        ui_surfaces: vec![UiSurface::Settings],
        audit_events: vec![AuditEventKind::Session, AuditEventKind::Module],
        lifecycle_hooks: vec![LifecycleHook::OnEnable, LifecycleHook::OnDisable],
        max_datagram_rate_per_sec: None,
    };

    assert_eq!(manifest.id.as_str(), "terminal");
    assert_eq!(manifest.advertised_actions.host.len(), 3);
    assert_eq!(manifest.data_retention, DataRetention::KeepOnDisable);
    assert_eq!(
        manifest.audit_events,
        vec![AuditEventKind::Session, AuditEventKind::Module]
    );
}
