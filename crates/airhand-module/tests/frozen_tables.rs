//! Independent frozen-table assertions.
//!
//! These expectations are written directly from PRD-1 section 7 and PRD-2
//! appendices C/G/I instead of deriving from `catalog.rs`, so any drift in the
//! catalog tables or the shared fixture builder fails here.

use airhand_module::manifest::catalog;
use airhand_module::manifest::*;

const FNV_OFFSET: u64 = 0xcbf2_9ce4_8422_2325;
const FNV_PRIME: u64 = 0x0000_0100_0000_01b3;

fn fnv_update(mut hash: u64, bytes: &[u8]) -> u64 {
    for &byte in bytes {
        hash ^= u64::from(byte);
        hash = hash.wrapping_mul(FNV_PRIME);
    }
    hash
}

fn role_key(role: Role) -> &'static str {
    match role {
        Role::Host => "host",
        Role::Controller => "controller",
        Role::Relay => "relay",
        Role::Agent => "agent",
        Role::Local => "local",
        Role::Server => "server",
    }
}

fn kind_name(kind: ModuleKind) -> &'static str {
    match kind {
        ModuleKind::Core => "Core",
        ModuleKind::Shared => "Shared",
        ModuleKind::Optional => "Optional",
        ModuleKind::Platform => "Platform",
        ModuleKind::Server => "Server",
    }
}

fn platforms_csv(platforms: &[Platform]) -> String {
    platforms
        .iter()
        .map(|platform| platform.as_str())
        .collect::<Vec<_>>()
        .join(",")
}

fn module_spec_digest() -> u64 {
    let mut hash = FNV_OFFSET;
    for spec in catalog::module_specs() {
        let roles = spec
            .roles
            .iter()
            .map(|role| role_key(*role))
            .collect::<Vec<_>>()
            .join(",");
        let line = format!(
            "{}|{}|{}|{}|{}|{}|{}|{}|{}\n",
            spec.id,
            kind_name(spec.kind),
            roles,
            platforms_csv(spec.platforms.host),
            platforms_csv(spec.platforms.controller),
            platforms_csv(spec.platforms.relay),
            platforms_csv(spec.platforms.agent),
            platforms_csv(spec.platforms.local),
            platforms_csv(spec.platforms.server),
        );
        hash = fnv_update(hash, line.as_bytes());
    }
    hash
}

#[test]
fn all_61_module_specs_match_independent_prd_digest() {
    assert_eq!(catalog::module_specs().len(), 61);
    // FNV-1a 64 digest of PRD-1 section 7's 61-row kind/roles/platforms table.
    assert_eq!(module_spec_digest(), 0xe8c9_16e5_0a4d_6264);
}

struct ExpectedProtocol {
    id: &'static str,
    extension_id: u16,
    lanes: &'static [Lane],
    max_frame_bytes: u32,
    queue_bytes: u32,
    drop_policy: DropPolicy,
    max_subsessions: u8,
}

const EXPECTED_PROTOCOLS: &[ExpectedProtocol] = &[
    ExpectedProtocol {
        id: "media.audio",
        extension_id: 1,
        lanes: &[],
        max_frame_bytes: 0,
        queue_bytes: 0,
        drop_policy: DropPolicy::Never,
        max_subsessions: 0,
    },
    ExpectedProtocol {
        id: "media.mic",
        extension_id: 2,
        lanes: &[],
        max_frame_bytes: 0,
        queue_bytes: 0,
        drop_policy: DropPolicy::Never,
        max_subsessions: 0,
    },
    ExpectedProtocol {
        id: "media.camera",
        extension_id: 3,
        lanes: &[],
        max_frame_bytes: 0,
        queue_bytes: 0,
        drop_policy: DropPolicy::Never,
        max_subsessions: 0,
    },
    ExpectedProtocol {
        id: "input.gamepad",
        extension_id: 4,
        lanes: &[],
        max_frame_bytes: 0,
        queue_bytes: 0,
        drop_policy: DropPolicy::Never,
        max_subsessions: 0,
    },
    ExpectedProtocol {
        id: "display.virtual",
        extension_id: 5,
        lanes: &[],
        max_frame_bytes: 0,
        queue_bytes: 0,
        drop_policy: DropPolicy::Never,
        max_subsessions: 0,
    },
    ExpectedProtocol {
        id: "display.privacy",
        extension_id: 6,
        lanes: &[],
        max_frame_bytes: 0,
        queue_bytes: 0,
        drop_policy: DropPolicy::Never,
        max_subsessions: 0,
    },
    ExpectedProtocol {
        id: "display.extension",
        extension_id: 7,
        lanes: &[],
        max_frame_bytes: 0,
        queue_bytes: 0,
        drop_policy: DropPolicy::Never,
        max_subsessions: 0,
    },
    ExpectedProtocol {
        id: "app.remote",
        extension_id: 8,
        lanes: &[],
        max_frame_bytes: 0,
        queue_bytes: 0,
        drop_policy: DropPolicy::Never,
        max_subsessions: 0,
    },
    ExpectedProtocol {
        id: "session.annotation",
        extension_id: 9,
        lanes: &[],
        max_frame_bytes: 0,
        queue_bytes: 0,
        drop_policy: DropPolicy::Never,
        max_subsessions: 0,
    },
    ExpectedProtocol {
        id: "clipboard.text-image",
        extension_id: 10,
        lanes: &[],
        max_frame_bytes: 0,
        queue_bytes: 0,
        drop_policy: DropPolicy::Never,
        max_subsessions: 0,
    },
    ExpectedProtocol {
        id: "clipboard.files",
        extension_id: 11,
        lanes: &[],
        max_frame_bytes: 0,
        queue_bytes: 0,
        drop_policy: DropPolicy::Never,
        max_subsessions: 0,
    },
    ExpectedProtocol {
        id: "terminal",
        extension_id: 12,
        lanes: &[],
        max_frame_bytes: 0,
        queue_bytes: 0,
        drop_policy: DropPolicy::Never,
        max_subsessions: 0,
    },
    ExpectedProtocol {
        id: "session.direct",
        extension_id: 16,
        lanes: &[],
        max_frame_bytes: 0,
        queue_bytes: 0,
        drop_policy: DropPolicy::Never,
        max_subsessions: 0,
    },
    ExpectedProtocol {
        id: "files.manager",
        extension_id: 1003,
        lanes: &[Lane::Control, Lane::Bulk],
        max_frame_bytes: 2_097_152,
        queue_bytes: 8_388_608,
        drop_policy: DropPolicy::Never,
        max_subsessions: 4,
    },
    ExpectedProtocol {
        id: "net.port-forward",
        extension_id: 1006,
        lanes: &[Lane::Control, Lane::Bulk],
        max_frame_bytes: 2_097_152,
        queue_bytes: 4_194_304,
        drop_policy: DropPolicy::Never,
        max_subsessions: 16,
    },
    ExpectedProtocol {
        id: "session.recording",
        extension_id: 1007,
        lanes: &[Lane::Control, Lane::Bulk],
        max_frame_bytes: 2_097_152,
        queue_bytes: 8_388_608,
        drop_policy: DropPolicy::Never,
        max_subsessions: 2,
    },
    ExpectedProtocol {
        id: "ops.wall",
        extension_id: 1008,
        lanes: &[Lane::Control],
        max_frame_bytes: 65_536,
        queue_bytes: 262_144,
        drop_policy: DropPolicy::Never,
        max_subsessions: 1,
    },
    ExpectedProtocol {
        id: "ops.power",
        extension_id: 1009,
        lanes: &[Lane::Control],
        max_frame_bytes: 65_536,
        queue_bytes: 65_536,
        drop_policy: DropPolicy::Never,
        max_subsessions: 1,
    },
];

#[test]
fn protocols_extensions_and_priorities_match_independent_tables() {
    assert_eq!(EXPECTED_PROTOCOLS.len(), 18);
    let advertised_ids: Vec<&str> = catalog::module_specs()
        .iter()
        .filter(|spec| catalog::is_advertised(spec.id))
        .map(|spec| spec.id)
        .collect();
    assert_eq!(advertised_ids.len(), EXPECTED_PROTOCOLS.len());

    for expected in EXPECTED_PROTOCOLS {
        let protocol = catalog::protocol_spec(expected.id)
            .unwrap_or_else(|| panic!("{} missing", expected.id));
        assert_eq!(
            protocol.extension_id, expected.extension_id,
            "{}",
            expected.id
        );
        assert_eq!(
            (
                protocol.wire_min,
                protocol.wire_max,
                protocol.wire_security_floor
            ),
            (1, 1, 1),
            "{}",
            expected.id
        );
        assert_eq!(protocol.lanes, expected.lanes, "{}", expected.id);
        assert_eq!(
            protocol.max_frame_bytes, expected.max_frame_bytes,
            "{}",
            expected.id
        );
        assert_eq!(
            protocol.queue_bytes, expected.queue_bytes,
            "{}",
            expected.id
        );
        assert_eq!(
            protocol.drop_policy, expected.drop_policy,
            "{}",
            expected.id
        );
        assert_eq!(
            protocol.max_subsessions, expected.max_subsessions,
            "{}",
            expected.id
        );
        assert_eq!(
            catalog::extension_id(expected.id),
            Some(expected.extension_id)
        );
        assert_eq!(catalog::advertise_priority(expected.id), 1);
    }

    for spec in catalog::module_specs() {
        if !catalog::is_advertised(spec.id) {
            assert_eq!(catalog::protocol_spec(spec.id), None, "{}", spec.id);
            assert_eq!(catalog::advertise_priority(spec.id), 0, "{}", spec.id);
        }
    }
}

struct ExpectedActions {
    id: &'static str,
    host: &'static [&'static str],
    controller: &'static [&'static str],
}

const EXPECTED_ACTIONS: &[ExpectedActions] = &[
    ExpectedActions {
        id: "terminal",
        host: &["open-shell", "send-input", "resize"],
        controller: &["", "", ""],
    },
    ExpectedActions {
        id: "media.mic",
        host: &["receive", ""],
        controller: &["", "send"],
    },
    ExpectedActions {
        id: "media.camera",
        host: &["send", ""],
        controller: &["", "receive"],
    },
    ExpectedActions {
        id: "clipboard.text-image",
        host: &["read", "write"],
        controller: &["read", "write"],
    },
    ExpectedActions {
        id: "clipboard.files",
        host: &["read", "write"],
        controller: &["read", "write"],
    },
    ExpectedActions {
        id: "app.remote",
        host: &["launch", "terminate"],
        controller: &["", ""],
    },
    ExpectedActions {
        id: "display.virtual",
        host: &["create", "remove"],
        controller: &["", ""],
    },
    ExpectedActions {
        id: "input.gamepad",
        host: &["input", ""],
        controller: &["", "rumble"],
    },
    ExpectedActions {
        id: "media.audio",
        host: &["", "send"],
        controller: &["play", ""],
    },
    ExpectedActions {
        id: "display.privacy",
        host: &["apply", "release"],
        controller: &["", ""],
    },
    ExpectedActions {
        id: "display.extension",
        host: &["connect", "release"],
        controller: &["", ""],
    },
    ExpectedActions {
        id: "session.annotation",
        host: &["draw", "erase"],
        controller: &["draw", "erase"],
    },
    ExpectedActions {
        id: "session.direct",
        host: &["direct", "relay"],
        controller: &["direct", "relay"],
    },
    ExpectedActions {
        id: "files.manager",
        host: &["list", "transfer", "delete"],
        controller: &["", "", ""],
    },
    ExpectedActions {
        id: "net.port-forward",
        host: &["open", "close"],
        controller: &["", ""],
    },
    ExpectedActions {
        id: "session.recording",
        host: &["start", "stop"],
        controller: &["start", "stop"],
    },
    ExpectedActions {
        id: "ops.wall",
        host: &["", ""],
        controller: &["view", "control"],
    },
    ExpectedActions {
        id: "ops.power",
        host: &["restart", "shutdown", "sleep"],
        controller: &["", "", ""],
    },
];

#[test]
fn advertised_actions_match_independent_appendix_i() {
    assert_eq!(EXPECTED_ACTIONS.len(), 18);
    for expected in EXPECTED_ACTIONS {
        let actions = catalog::advertised_actions(expected.id)
            .unwrap_or_else(|| panic!("{} missing", expected.id));
        assert_eq!(
            actions.host.iter().map(String::as_str).collect::<Vec<_>>(),
            expected.host,
            "{} host",
            expected.id
        );
        assert_eq!(
            actions
                .controller
                .iter()
                .map(String::as_str)
                .collect::<Vec<_>>(),
            expected.controller,
            "{} controller",
            expected.id
        );
    }
    assert_eq!(
        catalog::advertised_actions("ui.branding"),
        None,
        "non-advertised modules have no appendix I row"
    );
}

#[test]
fn tombstones_match_independent_appendix_c() {
    let expected = [
        ("session.view-only", 13),
        ("session.device-action", 14),
        ("session.host-mute", 15),
        ("console.web", 17),
        ("console.tv", 18),
        ("devices.address-book", 19),
        ("system.update", 20),
        ("account.fleet", 1000),
        ("policy.org", 1001),
        ("audit.collect", 1002),
        ("automation.cli", 1004),
        ("automation.mcp", 1005),
        ("relay.managed", 1010),
        ("agent.headless", 1011),
    ];
    assert_eq!(expected.len(), 14);
    for (id, extension_id) in expected {
        assert_eq!(catalog::tombstone_extension_id(id), Some(extension_id));
        assert!(catalog::is_tombstone(id));
    }
    assert_eq!(
        catalog::module_specs()
            .iter()
            .filter(|spec| catalog::is_tombstone(spec.id))
            .count(),
        14
    );
    assert_eq!(catalog::tombstone_extension_id("ui.branding"), None);
}

#[test]
fn read_only_session_modes_policy_tags_sharing_entitlement_defaults_match_prd() {
    let read_only = [
        ("terminal", ReadOnlyKind::OutputOnly),
        ("media.mic", ReadOnlyKind::InjectBlocked),
        ("clipboard.files", ReadOnlyKind::DownloadOnly),
        ("files.manager", ReadOnlyKind::DownloadOnly),
        ("clipboard.text-image", ReadOnlyKind::DownloadOnly),
        ("app.remote", ReadOnlyKind::ViewOnly),
        ("display.virtual", ReadOnlyKind::ViewOnly),
        ("display.extension", ReadOnlyKind::ViewOnly),
        ("media.camera", ReadOnlyKind::ViewOnly),
        ("session.view-only", ReadOnlyKind::ViewOnly),
    ];
    let session_modes: &[(&str, &[SessionMode])] = &[
        ("terminal", &[SessionMode::Terminal]),
        ("app.remote", &[SessionMode::Application]),
        (
            "display.extension",
            &[SessionMode::Desktop, SessionMode::Extension],
        ),
        ("session.view-only", &[SessionMode::ViewOnly]),
        ("session.device-action", &[SessionMode::DeviceAction]),
        (
            "media.audio",
            &[
                SessionMode::Desktop,
                SessionMode::ViewOnly,
                SessionMode::Extension,
            ],
        ),
        (
            "session.direct",
            &[
                SessionMode::Desktop,
                SessionMode::Terminal,
                SessionMode::Application,
                SessionMode::ViewOnly,
                SessionMode::Extension,
            ],
        ),
        ("media.mic", &[SessionMode::Desktop, SessionMode::Extension]),
        (
            "input.gamepad",
            &[SessionMode::Desktop, SessionMode::Extension],
        ),
        (
            "session.host-mute",
            &[SessionMode::Desktop, SessionMode::Extension],
        ),
        (
            "files.manager",
            &[SessionMode::Desktop, SessionMode::ModuleStandalone],
        ),
        (
            "net.port-forward",
            &[SessionMode::Desktop, SessionMode::ModuleStandalone],
        ),
        (
            "clipboard.text-image",
            &[
                SessionMode::Desktop,
                SessionMode::Application,
                SessionMode::Extension,
            ],
        ),
        (
            "clipboard.files",
            &[
                SessionMode::Desktop,
                SessionMode::Application,
                SessionMode::Extension,
            ],
        ),
    ];
    let policy_tags: &[(&str, &[&str])] = &[
        ("terminal", &["shell"]),
        ("automation.cli", &["shell"]),
        ("automation.mcp", &["shell"]),
        ("clipboard.files", &["file-transfer"]),
        ("files.manager", &["file-transfer"]),
        ("net.port-forward", &["network"]),
        ("session.direct", &["network"]),
        ("media.camera", &["capture"]),
        ("media.mic", &["capture"]),
        ("session.recording", &["capture"]),
        ("input.gamepad", &["input"]),
        ("usb.dock", &["input"]),
    ];
    let exclusive = ["media.mic", "display.privacy", "display.virtual"];
    let default_disabled = [
        "files.manager",
        "automation.cli",
        "automation.mcp",
        "net.port-forward",
        "session.recording",
        "ops.wall",
        "ops.power",
        "agent.headless",
        "ui.branding",
        "server.relay",
        "server.codes",
        "server.limits",
        "server.web-console",
        "account.fleet",
        "policy.org",
        "audit.collect",
        "relay.managed",
    ];

    for spec in catalog::module_specs() {
        let expected_read_only = read_only
            .iter()
            .find(|(id, _)| *id == spec.id)
            .map(|(_, kind)| *kind);
        assert_eq!(catalog::read_only_semantics(spec.id), expected_read_only);

        let expected_modes = session_modes
            .iter()
            .find(|(id, _)| *id == spec.id)
            .map(|(_, modes)| *modes)
            .unwrap_or(&[]);
        assert_eq!(
            catalog::session_modes(spec.id),
            expected_modes,
            "{}",
            spec.id
        );

        let expected_tags = policy_tags
            .iter()
            .find(|(id, _)| *id == spec.id)
            .map(|(_, tags)| *tags)
            .unwrap_or(&[]);
        assert_eq!(catalog::policy_tags(spec.id), expected_tags, "{}", spec.id);

        let expected_sharing = if exclusive.contains(&spec.id) {
            Sharing::Exclusive
        } else {
            Sharing::Shared
        };
        assert_eq!(
            catalog::sharing(spec.id),
            Some(expected_sharing),
            "{}",
            spec.id
        );

        let expected_entitlement = if spec.id == "ui.branding" {
            Some(GrantId::ui_branding())
        } else {
            None
        };
        assert_eq!(
            catalog::entitlement(spec.id),
            expected_entitlement,
            "{}",
            spec.id
        );

        assert_eq!(
            catalog::default_enabled(spec.id),
            Some(!default_disabled.contains(&spec.id)),
            "{}",
            spec.id
        );
    }
}

fn grant(permission: Permission, role: Role, platforms: &[Platform]) -> PermissionGrant {
    PermissionGrant {
        permission,
        platforms: platforms.to_vec(),
        roles: vec![role],
    }
}

#[test]
fn permissions_match_independent_permission_table() {
    use Permission::*;
    use Platform::{Android, Ios, Linux, Macos, Web, Windows};
    use Role::{Agent, Controller, Host, Local};

    let expected: Vec<(&str, Vec<PermissionGrant>)> = vec![
        (
            "media.mic",
            vec![
                grant(Microphone, Host, &[Windows, Macos, Linux, Android, Ios]),
                grant(
                    Microphone,
                    Controller,
                    &[Windows, Macos, Linux, Android, Ios],
                ),
            ],
        ),
        (
            "media.audio",
            vec![
                grant(Microphone, Host, &[Windows, Macos, Linux, Android, Ios]),
                grant(
                    Microphone,
                    Controller,
                    &[Windows, Macos, Linux, Android, Ios],
                ),
                grant(Microphone, Agent, &[Windows, Macos, Linux]),
            ],
        ),
        (
            "media.camera",
            vec![
                grant(Camera, Host, &[Windows, Linux]),
                grant(Camera, Controller, &[Windows, Macos, Linux]),
            ],
        ),
        (
            "core.capture-encode",
            vec![grant(
                ScreenCapture,
                Host,
                &[Windows, Macos, Linux, Android, Ios],
            )],
        ),
        (
            "core.input",
            vec![
                grant(Accessibility, Host, &[Windows, Macos, Linux, Android]),
                grant(InputInjection, Host, &[Windows, Macos, Linux, Android]),
            ],
        ),
        (
            "display.virtual",
            vec![grant(DriverInstall, Host, &[Windows, Macos])],
        ),
        (
            "system.autostart",
            vec![grant(Autostart, Local, &[Windows, Macos])],
        ),
        (
            "clipboard.files",
            vec![
                grant(FileAccess, Host, &[Windows, Macos, Linux, Ios]),
                grant(FileAccess, Controller, &[Windows, Macos, Linux, Ios, Web]),
            ],
        ),
        (
            "files.manager",
            vec![
                grant(FileAccess, Host, &[Windows, Macos, Linux, Ios]),
                grant(FileAccess, Controller, &[Windows, Macos, Linux, Ios, Web]),
                grant(FileAccess, Agent, &[Windows, Macos, Linux]),
            ],
        ),
        (
            "core.host",
            vec![
                grant(NetworkListen, Host, &[Windows, Macos, Linux, Ios]),
                grant(NetworkListen, Agent, &[Windows, Macos, Linux]),
            ],
        ),
        (
            "server.relay",
            vec![grant(NetworkListen, Role::Relay, &[Platform::Server])],
        ),
    ];

    for spec in catalog::module_specs() {
        let expected_grants = expected
            .iter()
            .find(|(id, _)| *id == spec.id)
            .map(|(_, grants)| grants.clone())
            .unwrap_or_default();
        assert_eq!(
            catalog::permissions(spec.id),
            expected_grants,
            "{}",
            spec.id
        );
    }
}

#[test]
fn independent_terminal_fixture_passes_without_catalog_oracle() {
    let manifest = ModuleManifest {
        schema_version: 1,
        id: ModuleId::new("terminal"),
        version: SemVer::new("0.1.0"),
        kind: ModuleKind::Optional,
        depends_on: Vec::new(),
        conflicts_with: Vec::new(),
        platforms: RolePlatforms {
            host: vec![Platform::Windows, Platform::Macos, Platform::Linux],
            controller: vec![
                Platform::Windows,
                Platform::Macos,
                Platform::Linux,
                Platform::Android,
                Platform::Ios,
                Platform::Web,
            ],
            relay: Vec::new(),
            agent: vec![Platform::Windows, Platform::Macos, Platform::Linux],
            local: Vec::new(),
            server: Vec::new(),
        },
        roles: vec![Role::Host, Role::Controller, Role::Agent],
        entitlement: None,
        sharing: Sharing::Shared,
        permissions: Vec::new(),
        protocol: Some(ProtocolSpec {
            extension_id: 12,
            wire_min: 1,
            wire_max: 1,
            wire_security_floor: 1,
            lanes: Vec::new(),
            max_frame_bytes: 0,
            queue_bytes: 0,
            drop_policy: DropPolicy::Never,
            max_subsessions: 0,
        }),
        tombstone_extension_id: None,
        protocol_variants: vec!["HostMsg::Terminal".to_owned()],
        commands: Vec::new(),
        config_keys: vec!["remote_terminal".to_owned()],
        actions: Vec::new(),
        advertised_actions: AdvertisedActions {
            host: vec![
                "open-shell".to_owned(),
                "send-input".to_owned(),
                "resize".to_owned(),
            ],
            controller: vec![String::new(), String::new(), String::new()],
        },
        notice_kinds: Vec::new(),
        shared_fields: Vec::new(),
        provisional_declarations: Vec::new(),
        read_only_semantics: Some(ReadOnlyKind::OutputOnly),
        advertise_priority: 1,
        session_modes: vec![SessionMode::Terminal],
        coalesce_key: None,
        role_code_paths: RoleCodePaths {
            host: vec!["client/src-tauri/src/host/terminal/".to_owned()],
            ..RoleCodePaths::default()
        },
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
        migration: None,
        data_retention: DataRetention::KeepOnDisable,
        shared_data: Vec::new(),
        assets: Vec::new(),
        services: Vec::new(),
        ui_surfaces: Vec::new(),
        audit_events: vec![
            airhand_module::audit::AuditEventKind::Session,
            airhand_module::audit::AuditEventKind::Module,
        ],
        lifecycle_hooks: Vec::new(),
        max_datagram_rate_per_sec: None,
    };

    manifest
        .validate()
        .expect("independent terminal fixture must pass");
}
