//! M0-04 seed tests: all 61 full-field seeds must pass M0-02 validation and
//! match the appendix C extension assignment and PRD-3 section 10 product
//! catalog.

use std::fs;
use std::path::Path;

use rete_module::manifest::{catalog, seeds, *};

const SCHEMA_FIELDS: [&str; 40] = [
    "schema_version",
    "id",
    "version",
    "kind",
    "depends_on",
    "conflicts_with",
    "platforms",
    "roles",
    "entitlement",
    "sharing",
    "permissions",
    "protocol",
    "tombstone_extension_id",
    "protocol_variants",
    "commands",
    "config_keys",
    "actions",
    "advertised_actions",
    "notice_kinds",
    "shared_fields",
    "provisional_declarations",
    "read_only_semantics",
    "advertise_priority",
    "session_modes",
    "coalesce_key",
    "role_code_paths",
    "policy_tags",
    "default_enabled",
    "settings_schema",
    "settings_version",
    "data_version",
    "migration",
    "data_retention",
    "shared_data",
    "assets",
    "services",
    "ui_surfaces",
    "audit_events",
    "lifecycle_hooks",
    "max_datagram_rate_per_sec",
];

const EXPECTED_ADVERTISED: [(&str, u16); 18] = [
    ("media.audio", 1),
    ("media.mic", 2),
    ("media.camera", 3),
    ("input.gamepad", 4),
    ("display.virtual", 5),
    ("display.privacy", 6),
    ("display.extension", 7),
    ("app.remote", 8),
    ("session.annotation", 9),
    ("clipboard.text-image", 10),
    ("clipboard.files", 11),
    ("terminal", 12),
    ("session.direct", 16),
    ("files.manager", 1003),
    ("net.port-forward", 1006),
    ("session.recording", 1007),
    ("ops.wall", 1008),
    ("ops.power", 1009),
];

const EXPECTED_TOMBSTONES: [(&str, u16); 14] = [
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

#[test]
fn all_61_seed_manifests_pass_m0_02_validation() {
    let manifests = seeds::seed_manifests();
    assert_eq!(manifests.len(), 61);
    assert_eq!(seeds::SEED_MANIFEST_COUNT, 61);

    let expected_ids: Vec<&str> = catalog::module_specs().iter().map(|spec| spec.id).collect();
    let actual_ids: Vec<&str> = manifests.iter().map(|m| m.id.as_str()).collect();
    assert_eq!(actual_ids, expected_ids);

    validate_manifests(&manifests).expect("all 61 manifest seeds must pass M0-02 validation");
    for manifest in &manifests {
        manifest
            .validate()
            .unwrap_or_else(|error| panic!("{} seed rejected: {error}", manifest.id));
    }
}

#[test]
fn seed_actions_have_exact_owners() {
    let manifests = seeds::seed_manifests();
    let mut actual = Vec::new();
    for manifest in &manifests {
        for action in &manifest.actions {
            actual.push((action.as_str(), manifest.id.as_str()));
        }
    }
    actual.sort_unstable();
    let expected = [
        ("DropOtpAccess", "core.ui-shell"),
        #[cfg(not(feature = "test-no-terminal"))]
        ("EndTerminal", "terminal"),
        ("ForgetPaired", "core.identity"),
        ("KickAll", "core.host"),
        ("NewCode", "core.identity"),
        ("NewPairing", "core.identity"),
        ("OpenOtpPanel", "core.ui-shell"),
        ("OpenPermission", "core.ui-shell"),
        ("PrepareOtpAccess", "core.ui-shell"),
        ("Quit", "core.ui-shell"),
        ("RefreshAutostart", "system.autostart"),
        ("RepairAwdl", "system.awdl"),
        ("SetAutostart", "system.autostart"),
        ("SetLockOnEnd", "core.host"),
        ("SetPauseAwdl", "system.awdl"),
        ("SetPreventSleep", "system.power"),
        ("SetPrivacySettings", "display.privacy"),
        #[cfg(not(feature = "test-no-terminal"))]
        ("SetRemoteTerminal", "terminal"),
        ("SetUsbKeyboardMouse", "usb.dock"),
        ("SetViewOnly", "session.view-only"),
        ("SetVirtualDisplayGpu", "display.virtual"),
        ("SetWaylandMode", "platform.capture-backends"),
        ("StartService", "host.winsvc"),
        ("Uninstall", "system.maintenance"),
    ];
    assert_eq!(actual, expected);
}

#[test]
fn seed_declarations_are_complete_and_new_modules_stay_empty() {
    let manifests = seeds::seed_manifests();
    let count = |field: &str| -> usize {
        manifests
            .iter()
            .map(|m| match field {
                "protocol_variants" => m.protocol_variants.len(),
                "commands" => m.commands.len(),
                "config_keys" => m.config_keys.len(),
                "notice_kinds" => m.notice_kinds.len(),
                "shared_fields" => m.shared_fields.len(),
                "provisional_declarations" => m.provisional_declarations.len(),
                "depends_on" => m.depends_on.len(),
                "permissions" => m.permissions.len(),
                other => panic!("unknown field {other}"),
            })
            .sum()
    };
    assert_eq!(count("protocol_variants"), 93);
    assert_eq!(count("commands"), 47);
    assert_eq!(count("config_keys"), 32);
    assert_eq!(count("notice_kinds"), 9);
    assert_eq!(count("shared_fields"), 16);
    assert_eq!(count("provisional_declarations"), 4);
    assert_eq!(count("depends_on"), 38);
    assert_eq!(count("permissions"), 20);

    let advertised_modules = manifests
        .iter()
        .filter(|m| {
            !m.advertised_actions.host.is_empty() || !m.advertised_actions.controller.is_empty()
        })
        .count();
    assert_eq!(advertised_modules, 18);

    for manifest in &manifests {
        let id = manifest.id.as_str();
        if catalog::is_new_module(id) {
            assert!(manifest.depends_on.is_empty(), "{id} depends_on");
            if id == "files.manager" || id == "net.port-forward" {
                assert_eq!(
                    manifest.protocol_variants,
                    vec!["SessionMode::ModuleStandalone".to_owned()],
                    "{id} protocol_variants"
                );
            } else {
                assert!(
                    manifest.protocol_variants.is_empty(),
                    "{id} protocol_variants"
                );
            }
            assert!(manifest.commands.is_empty(), "{id} commands");
            assert!(manifest.config_keys.is_empty(), "{id} config_keys");
            assert!(manifest.actions.is_empty(), "{id} actions");
            assert!(manifest.notice_kinds.is_empty(), "{id} notice_kinds");
            assert!(manifest.shared_fields.is_empty(), "{id} shared_fields");
            assert!(
                manifest.provisional_declarations.is_empty(),
                "{id} provisional_declarations"
            );
            assert!(manifest.settings_schema.is_none(), "{id} settings_schema");
            for role in Role::ALL {
                assert!(
                    manifest.role_code_paths.for_role(role).is_empty(),
                    "{id} role_code_paths for {role:?}"
                );
            }
        }
        for field in &manifest.shared_fields {
            assert_eq!(field.record, "device");
            assert_eq!(field.version, 1);
        }
    }

    for id in ["session.diagnostics", "session.view-only"] {
        let manifest = manifests
            .iter()
            .find(|m| m.id.as_str() == id)
            .expect("pathless module present");
        for role in Role::ALL {
            assert!(manifest.role_code_paths.for_role(role).is_empty());
        }
        assert!(
            !manifest.protocol_variants.is_empty(),
            "{id} must declare its non-path identifiers"
        );
    }
}

#[test]
fn extension_ids_match_appendix_c_and_synthetic_entries() {
    let manifests = seeds::seed_manifests();

    for (id, expected_ext) in EXPECTED_ADVERTISED {
        let manifest = manifests
            .iter()
            .find(|m| m.id.as_str() == id)
            .unwrap_or_else(|| panic!("missing advertised module {id}"));
        let protocol = manifest
            .protocol
            .as_ref()
            .unwrap_or_else(|| panic!("{id} must have protocol Some"));
        assert_eq!(protocol.extension_id, expected_ext, "{id} extension_id");
        assert_eq!(manifest.tombstone_extension_id, None, "{id} tombstone id");
        assert_eq!(manifest.advertise_priority, 1, "{id} priority");
        assert!(
            !manifest.advertised_actions.host.is_empty()
                || !manifest.advertised_actions.controller.is_empty(),
            "{id} advertised actions"
        );
    }
    for (id, expected_ext) in EXPECTED_TOMBSTONES {
        let manifest = manifests
            .iter()
            .find(|m| m.id.as_str() == id)
            .unwrap_or_else(|| panic!("missing tombstone module {id}"));
        assert!(manifest.protocol.is_none(), "{id} protocol must be None");
        assert_eq!(
            manifest.tombstone_extension_id,
            Some(expected_ext),
            "{id} tombstone_extension_id"
        );
        assert_eq!(manifest.advertise_priority, 0, "{id} priority");
        assert!(manifest.advertised_actions.host.is_empty());
        assert!(manifest.advertised_actions.controller.is_empty());
    }

    let advertised: Vec<&str> = EXPECTED_ADVERTISED.iter().map(|(id, _)| *id).collect();
    let tombstones: Vec<&str> = EXPECTED_TOMBSTONES.iter().map(|(id, _)| *id).collect();
    let assigned: Vec<&str> = advertised
        .iter()
        .chain(tombstones.iter())
        .copied()
        .collect();
    assert_eq!(assigned.len(), 32);
    let unassigned: Vec<&str> = manifests
        .iter()
        .map(|m| m.id.as_str())
        .filter(|id| !assigned.contains(id))
        .collect();
    assert_eq!(unassigned.len(), 29);
    assert!(unassigned.contains(&"ui.branding"));
    for id in &unassigned {
        let manifest = manifests.iter().find(|m| m.id.as_str() == *id).unwrap();
        assert!(manifest.protocol.is_none(), "{id} protocol must be None");
        assert_eq!(
            manifest.tombstone_extension_id, None,
            "{id} tombstone_extension_id"
        );
        assert_eq!(manifest.advertise_priority, 0, "{id} priority");
    }
    assert_eq!(advertised.len() + tombstones.len() + unassigned.len(), 61);

    // Appendix C synthetic test entries are test-build only and not catalog seeds.
    for extension_id in [60_000u16, 60_001, 60_002] {
        let spec = catalog::synthetic_protocol_spec(extension_id)
            .expect("synthetic extension id from appendix C/G");
        assert_eq!(spec.extension_id, extension_id);
    }
    assert_eq!(catalog::synthetic_coalesce_key(60_000), Some(None));
    assert_eq!(catalog::synthetic_coalesce_key(60_001), Some(None));
    assert_eq!(
        catalog::synthetic_coalesce_key(60_002),
        Some(Some("synthetic-coalesce"))
    );
}

#[test]
fn entitlement_is_ui_branding_only_and_product_catalog_matches_prd3() {
    let manifests = seeds::seed_manifests();
    let granted: Vec<(&str, &GrantId)> = manifests
        .iter()
        .filter_map(|m| m.entitlement.as_ref().map(|grant| (m.id.as_str(), grant)))
        .collect();
    assert_eq!(granted.len(), 1);
    assert_eq!(granted[0].0, "ui.branding");
    assert_eq!(granted[0].1, &GrantId::new("ui.branding"));
    assert!(granted[0].1.is_valid());

    let free = manifests.iter().filter(|m| m.entitlement.is_none()).count();
    assert_eq!(free, 60);
    for manifest in &manifests {
        if manifest.id.as_str() != "ui.branding" {
            assert_eq!(
                manifest.entitlement, None,
                "{} must not carry an entitlement grant",
                manifest.id
            );
        }
    }

    // Product catalog generated from seed entitlement values; PRD-3 section 10
    // freezes 60 free functional modules and the single ui.branding grant.
    let product_catalog = seeds::entitlement_product_catalog();
    assert_eq!(product_catalog.len(), 1);
    assert_eq!(product_catalog[0].0, "ui.branding");
    assert_eq!(product_catalog[0].1, vec!["ui.branding"]);
    let derived_granted = manifests
        .iter()
        .filter_map(|m| m.entitlement.as_ref().map(|_| m.id.as_str()))
        .collect::<Vec<_>>();
    assert_eq!(derived_granted, product_catalog[0].1);
}

#[test]
fn shared_fields_owner_mapping_follows_prd1_section4_rule() {
    let manifests = seeds::seed_manifests();
    let expected: [(&str, &[&str]); 5] = [
        (
            "devices.address-book",
            &[
                "server",
                "code",
                "alias",
                "name",
                "os",
                "resume",
                "host_key",
                "last_used",
                "quality",
                "mouse",
                "swap_ctrl_command",
                "view_style",
            ],
        ),
        ("core.controller", &[]),
        ("display.privacy", &["auto_privacy"]),
        ("session.host-mute", &["auto_host_mute"]),
        ("display.virtual", &["virtual_display", "virtual_layout"]),
    ];
    for (id, fields) in expected {
        let manifest = manifests
            .iter()
            .find(|m| m.id.as_str() == id)
            .unwrap_or_else(|| panic!("missing module {id}"));
        let actual: Vec<&str> = manifest
            .shared_fields
            .iter()
            .map(|field| field.field.as_str())
            .collect();
        assert_eq!(actual, fields, "{id} shared_fields ownership");
        for field in &manifest.shared_fields {
            assert_eq!(field.record, "device", "{id} shared field record");
            assert_eq!(field.version, 1, "{id} shared field version");
        }
    }
    for manifest in &manifests {
        if !expected.iter().any(|(id, _)| *id == manifest.id.as_str()) {
            assert!(
                manifest.shared_fields.is_empty(),
                "{} must not declare shared_fields",
                manifest.id
            );
        }
    }
    let mut declared: Vec<&str> = manifests
        .iter()
        .flat_map(|manifest| {
            manifest
                .shared_fields
                .iter()
                .map(|field| field.field.as_str())
        })
        .collect();
    declared.sort_unstable();
    let mut unique = declared.clone();
    unique.dedup();
    assert_eq!(declared.len(), 16);
    assert_eq!(unique.len(), 16);

    let core_controller = manifests
        .iter()
        .find(|m| m.id.as_str() == "core.controller")
        .unwrap();
    assert!(core_controller.shared_fields.is_empty());
    assert_eq!(
        core_controller.provisional_declarations,
        vec![
            "quality".to_owned(),
            "mouse".to_owned(),
            "swap_ctrl_command".to_owned(),
            "view_style".to_owned()
        ]
    );

    // PRD-1 section 4 line 118: devices.address-book declares the four
    // provisional fields in shared_fields[], while core.controller only
    // records them in provisional_declarations[].
    let prd1_path =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../../docs/prd/PRD-1-module-foundation.md");
    let prd1 = fs::read_to_string(&prd1_path)
        .unwrap_or_else(|error| panic!("failed to read {}: {error}", prd1_path.display()));
    let found = prd1
        .lines()
        .enumerate()
        .find(|(_, line)| {
            line.contains("`devices.address-book`")
                && line.contains("`shared_fields[]`로 선언하되")
                && line.contains("소유 모듈은 `core.controller`")
                && line.contains("`provisional_declarations[]`에")
        })
        .expect("PRD-1 section 4 provisional shared_fields rule");
    assert_eq!(found.0 + 1, 118, "PRD-1 section 4 provisional rule line");
}

#[test]
fn field_source_table_covers_all_40_fields_without_empty_rows() {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../docs/prd/M0-04-seed-sources.md");
    let document = fs::read_to_string(&path)
        .unwrap_or_else(|error| panic!("failed to read {}: {error}", path.display()));
    let lines: Vec<&str> = document.lines().collect();
    let header = "| 필드 | Basis | 값 원본 | 적용 규칙 | Seed coverage |";
    let start = lines
        .iter()
        .position(|line| *line == header)
        .expect("field source table header present")
        + 2;
    let mut fields = Vec::new();
    for line in &lines[start..] {
        if !line.starts_with('|') {
            break;
        }
        let cells: Vec<&str> = line.trim_matches('|').split('|').map(str::trim).collect();
        assert_eq!(cells.len(), 5, "field source row must have 5 cells");
        let field = cells[0].trim_matches('`');
        assert!(!field.is_empty());
        assert!(
            matches!(
                cells[1],
                "value source"
                    | "E-03 default"
                    | "value source + E-03 default"
                    | "value source + assumption"
            ),
            "unexpected basis {:?} for {field}",
            cells[1]
        );
        assert!(!cells[2].is_empty(), "empty source for {field}");
        assert!(!cells[3].is_empty(), "empty rule for {field}");
        assert!(!cells[4].is_empty(), "empty coverage for {field}");
        fields.push(field);
    }
    assert_eq!(fields, SCHEMA_FIELDS);
    assert_eq!(fields.len(), 40);

    // Gate decisions and assumptions must be explicit for consumers.
    assert!(document.contains("## M0 gate decisions and assumptions"));
    assert!(
        document.contains(
            "| M0-04-1 | Existing monorepo workspace packages are not per-module packages"
        )
    );
    assert!(document.contains("is a monorepo package version"));
    assert!(document.contains("M0 gate assumption"));
    assert!(document.contains("| M0-04-2 | `shared_fields.record = \"device\"` and `shared_fields.version = 1` are frozen by M0. |"));
    assert!(document.contains("| M0-04-3 | Four provisional address-book fields"));
    assert!(document.contains("PRD-1 section 4 line 118 provisional declaration rule"));

    // Every non-empty declaration table row is present for core.controller's
    // provisional markers and the extension assignment totals are listed.
    assert!(document.contains("| `core.controller` | `provisional_declarations` | quality, mouse, swap_ctrl_command, view_style |"));
    assert!(document.contains("| `devices.address-book` | `shared_fields` | device.server@1; device.code@1; device.alias@1; device.name@1; device.os@1; device.resume@1; device.host_key@1; device.last_used@1; device.quality@1; device.mouse@1; device.swap_ctrl_command@1; device.view_style@1 |"));
    assert!(!document.contains("| `core.controller` | `shared_fields` |"));
    assert!(document.contains("| 광고 대상 (`protocol.extension_id`) | 18 |"));
    assert!(document.contains("| tombstone (`tombstone_extension_id`) | 14 |"));
    assert!(document.contains("| 배정 없음 (둘 다 null) | 29 |"));
    assert!(document.contains("| `ui.branding` | `ui.branding` | 유료 (4층 검사 대상) | 1 |"));
    assert!(document.contains("| 없음 (None) | 기능 모듈 60종 | 무료 (4층 항상 통과) | 60 |"));
}

#[test]
fn synthetic_test_build_modules_match_appendix_c_and_g_in_test_mode() {
    let core_proto = seeds::seed_manifests()
        .into_iter()
        .find(|m| m.id.as_str() == "core.proto")
        .expect("core.proto seed");
    for (extension_id, id, coalesce_key) in [
        (60_000u16, "synthetic.test.never", None),
        (60_001u16, "synthetic.test.drop-oldest", None),
        (
            60_002u16,
            "synthetic.test.coalesce",
            Some("synthetic-coalesce"),
        ),
    ] {
        let mut manifest = core_proto.clone();
        manifest.id = ModuleId::new(id);
        manifest.protocol = Some(
            catalog::synthetic_protocol_spec(extension_id)
                .expect("synthetic extension must exist in appendix C/G"),
        );
        manifest.tombstone_extension_id = None;
        manifest.advertise_priority = 0;
        manifest.advertised_actions = AdvertisedActions {
            host: Vec::new(),
            controller: Vec::new(),
        };
        manifest.coalesce_key = coalesce_key.map(str::to_owned);
        manifest.protocol_variants.clear();
        manifest.role_code_paths = RoleCodePaths::default();
        assert_eq!(
            manifest.protocol.as_ref().unwrap().extension_id,
            extension_id
        );
        manifest
            .validate_in(ValidationMode::Test)
            .unwrap_or_else(|error| panic!("{id} synthetic seed rejected: {error}"));
        assert!(
            manifest.validate().is_err(),
            "{id} must not validate in release mode"
        );
    }
}

#[test]
fn media_mic_declares_datagram_rate_cap_and_other_seeds_do_not() {
    let manifests = seeds::seed_manifests();
    let capped: Vec<(&str, u32)> = manifests
        .iter()
        .filter_map(|manifest| {
            manifest
                .max_datagram_rate_per_sec
                .map(|cap| (manifest.id.as_str(), cap))
        })
        .collect();
    assert_eq!(
        capped,
        vec![("media.mic", catalog::MEDIA_MIC_MAX_DATAGRAM_RATE_PER_SEC)]
    );
    assert_eq!(capped[0].1, 100);

    for manifest in &manifests {
        if manifest.id.as_str() != "media.mic" {
            assert_eq!(
                manifest.max_datagram_rate_per_sec, None,
                "{} must keep the datagram rate cap None",
                manifest.id
            );
        }
    }

    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../docs/prd/M0-04-seed-sources.md");
    let document = fs::read_to_string(&path)
        .unwrap_or_else(|error| panic!("failed to read {}: {error}", path.display()));
    assert!(document.contains("| M0-04-4 | `max_datagram_rate_per_sec` is an M1 schema errata"));
    assert!(document.contains("| `media.mic` | `max_datagram_rate_per_sec` | 100 | PRD-1 residual + PRD-3 section 15.2 errata |"));
}
