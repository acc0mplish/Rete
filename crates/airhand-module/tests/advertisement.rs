//! M0-13 generation-side tests: seed comparison, role/platform filters,
//! toggle/policy zero bits, priority omission order and budget rules.

use airhand_module::advertisement::{
    AdvertiseBuildError, AdvertiseRole, AdvertisedItem, Advertisement, ModuleAdvertiseState,
    generate_advertisement, generate_seed_advertisement,
};
use airhand_module::manifest::seeds::seed_manifests;
use airhand_module::manifest::{
    AdvertisedActions, DropPolicy, ModuleManifest, Platform, ProtocolSpec, Role,
};

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn seed(id: &str) -> ModuleManifest {
    seed_manifests()
        .into_iter()
        .find(|m| m.id.as_str() == id)
        .unwrap_or_else(|| panic!("missing seed {id}"))
}

fn minimal_advertised(id: &str, extension_id: u16, priority: u8) -> ModuleManifest {
    let mut manifest = seed("media.mic");
    manifest.id = id.into();
    manifest.max_datagram_rate_per_sec = None;
    manifest.roles = vec![Role::Host];
    manifest.platforms.host = vec![Platform::Windows];
    manifest.platforms.controller.clear();
    manifest.entitlement = None;
    manifest.advertise_priority = priority;
    manifest.advertised_actions = AdvertisedActions {
        host: vec!["act".into()],
        controller: vec!["".into()],
    };
    manifest.protocol = Some(ProtocolSpec {
        extension_id,
        wire_min: 1,
        wire_max: 1,
        wire_security_floor: 1,
        lanes: vec![],
        max_frame_bytes: 0,
        queue_bytes: 0,
        drop_policy: DropPolicy::Never,
        max_subsessions: 0,
    });
    manifest
}

#[test]
fn seed_advertisements_match_m0_04_seeds_for_every_role_and_platform() {
    let manifests = seed_manifests();
    assert_eq!(manifests.len(), 61);
    for role in [AdvertiseRole::Host, AdvertiseRole::Controller] {
        for platform in Platform::ALL {
            let generated = generate_seed_advertisement(role, platform).unwrap();
            let mut expected: Vec<AdvertisedItem> = Vec::new();
            for manifest in &manifests {
                // ui.branding and every non-advertised/tombstone seed have no
                // protocol; ui.branding has an entitlement.
                let Some(protocol) = &manifest.protocol else {
                    continue;
                };
                assert!(manifest.entitlement.is_none());
                assert!(manifest.advertised_actions.host != Vec::<String>::new());

                let manifest_role = role.manifest_role();
                if !manifest.roles.contains(&manifest_role) {
                    continue;
                }
                if !manifest
                    .platforms
                    .for_role(manifest_role)
                    .contains(&platform)
                {
                    continue;
                }
                let actions = match role {
                    AdvertiseRole::Host => &manifest.advertised_actions.host,
                    AdvertiseRole::Controller => &manifest.advertised_actions.controller,
                };
                let nonempty = actions.iter().any(|name| !name.is_empty());
                if !nonempty && !actions.is_empty() {
                    continue;
                }
                if protocol.wire_security_floor > protocol.wire_max {
                    continue;
                }
                let mut bits = 0u16;
                for (bit, name) in actions.iter().enumerate() {
                    if !name.is_empty() {
                        bits |= 1u16 << bit;
                    }
                }
                let (actions_host, actions_controller) = match role {
                    AdvertiseRole::Host => (bits, 0),
                    AdvertiseRole::Controller => (0, bits),
                };
                expected.push(AdvertisedItem {
                    extension_id: protocol.extension_id,
                    wire_min: protocol.wire_min.max(protocol.wire_security_floor),
                    wire_max: protocol.wire_max,
                    roles: role.bits(),
                    actions_host,
                    actions_controller,
                });
            }
            expected.sort_by_key(|item| item.extension_id);
            assert_eq!(
                generated.items, expected,
                "{role:?} on {platform:?} must equal the seed-derived table"
            );
            assert!(generated.items.len() <= 64);
            assert!(generated.encode().len() <= 4096);
            assert!(
                generated
                    .items
                    .windows(2)
                    .all(|pair| pair[0].extension_id < pair[1].extension_id)
            );
            assert!(
                generated
                    .items
                    .iter()
                    .all(|item| item.extension_id != 0 && item.extension_id != 60002)
            );
            assert!(generated.items.iter().all(|item| item.roles == role.bits()));
            match role {
                AdvertiseRole::Host => assert!(
                    generated
                        .items
                        .iter()
                        .all(|item| item.actions_controller == 0)
                ),
                AdvertiseRole::Controller => {
                    assert!(generated.items.iter().all(|item| item.actions_host == 0))
                }
            }
            assert!(generated.items.iter().all(|item| {
                let seed = manifests
                    .iter()
                    .find(|manifest| {
                        manifest
                            .protocol
                            .as_ref()
                            .is_some_and(|p| p.extension_id == item.extension_id)
                    })
                    .unwrap();
                seed.id.as_str() != "ui.branding"
            }));
        }
    }
}

#[test]
fn windows_seed_advertisements_match_independent_golden_bytes() {
    // Expected bytes are derived independently from appendix F using the
    // seed values in M0-04 (17 host items, 10 controller items).
    let host = generate_seed_advertisement(AdvertiseRole::Host, Platform::Windows).unwrap();
    assert_eq!(host.items.len(), 17);
    assert_eq!(
        hex(&host.encode()),
        concat!(
            "918601010101020086020101010100860301010101008604010101010086050101010300",
            "86060101010300860701010103008608010101030086090101010300860a0101010300",
            "860b0101010300860c010101070086100101010300861903eb0101010700861903ee010101",
            "0300861903ef0101010300861903f10101010700"
        )
    );

    let controller =
        generate_seed_advertisement(AdvertiseRole::Controller, Platform::Windows).unwrap();
    assert_eq!(controller.items.len(), 10);
    assert_eq!(
        hex(&controller.encode()),
        concat!(
            "8a8601010102000186020101020002860301010200028604010102000286090101020003",
            "860a0101020003860b010102000386100101020003861903ef0101020003861903f00101",
            "020003"
        )
    );
}

#[test]
fn role_filter_drops_host_only_modules_from_controller_and_vice_versa() {
    let host = generate_seed_advertisement(AdvertiseRole::Host, Platform::Windows).unwrap();
    let controller =
        generate_seed_advertisement(AdvertiseRole::Controller, Platform::Windows).unwrap();
    let host_ids: Vec<u16> = host.items.iter().map(|item| item.extension_id).collect();
    let controller_ids: Vec<u16> = controller
        .items
        .iter()
        .map(|item| item.extension_id)
        .collect();

    assert!(!host_ids.contains(&1008)); // ops.wall is controller-only
    for host_only in [5, 6, 7, 8, 12, 1003, 1006, 1009] {
        assert!(
            host_ids.contains(&host_only),
            "host must advertise {host_only}"
        );
        assert!(
            !controller_ids.contains(&host_only),
            "controller must not advertise host-only {host_only}"
        );
    }
    assert!(controller_ids.contains(&1008));
    // terminal is controller-platform-supported yet has no controller action
    // table; PRD-2 section 8 calls it host-only for advertisement.
    assert!(controller.items.iter().all(|item| item.extension_id != 12));
    assert_eq!(host.items[0].roles, 1);
    assert_eq!(controller.items[0].roles, 2);
}

#[test]
fn platform_filter_applies_to_the_advertiser_role() {
    // terminal host platforms are Windows/MacOS/Linux; its controller platforms
    // include Web, but the advertiser role is host.
    let host_web = generate_seed_advertisement(AdvertiseRole::Host, Platform::Web).unwrap();
    // No advertised module declares a host platform of Web in the seeds, even
    // though several modules support Web as controller.
    assert!(host_web.items.is_empty());

    // ops.wall is controller-only and supports Web.
    let controller_web =
        generate_seed_advertisement(AdvertiseRole::Controller, Platform::Web).unwrap();
    assert!(
        controller_web
            .items
            .iter()
            .any(|item| item.extension_id == 1008)
    );
}

#[test]
fn toggled_off_and_policy_disabled_are_indistinguishable_zero_bits() {
    let manifests = seed_manifests();
    let states = [
        ModuleAdvertiseState {
            included: true,
            runtime_enabled: false,
            policy_disabled: false,
        },
        ModuleAdvertiseState {
            included: true,
            runtime_enabled: true,
            policy_disabled: true,
        },
    ];
    let mut outputs = Vec::new();
    for state in states {
        let ad = generate_advertisement(
            AdvertiseRole::Host,
            Platform::Windows,
            &manifests,
            |index, manifest| {
                if manifest.id.as_str() == "terminal" {
                    state
                } else {
                    let _ = index;
                    ModuleAdvertiseState::ACTIVE
                }
            },
        )
        .unwrap();
        let terminal = ad
            .items
            .iter()
            .find(|item| item.extension_id == 12)
            .expect("disabled module must still be present");
        assert_eq!(terminal.roles, 1);
        assert_eq!(terminal.actions_host, 0);
        assert_eq!(terminal.actions_controller, 0);
        outputs.push(ad.encode());
    }
    assert_eq!(outputs[0], outputs[1]);

    let not_included = generate_advertisement(
        AdvertiseRole::Host,
        Platform::Windows,
        &manifests,
        |_, manifest| {
            if manifest.id.as_str() == "terminal" {
                ModuleAdvertiseState {
                    included: false,
                    runtime_enabled: true,
                    policy_disabled: false,
                }
            } else {
                ModuleAdvertiseState::ACTIVE
            }
        },
    )
    .unwrap();
    assert!(
        not_included
            .items
            .iter()
            .all(|item| item.extension_id != 12)
    );
}

#[test]
fn advertise_priority_omission_orders_lowest_then_smallest_extension_id() {
    let mut manifests: Vec<ModuleManifest> = (0..63)
        .map(|i| minimal_advertised(&format!("m.{i}"), 400 + i, 5))
        .collect();
    manifests.push(minimal_advertised("tie.a", 300, 1));
    manifests.push(minimal_advertised("tie.b", 301, 1));
    let ad = generate_advertisement(
        AdvertiseRole::Host,
        Platform::Windows,
        &manifests,
        |_, _| ModuleAdvertiseState::ACTIVE,
    )
    .unwrap();
    assert_eq!(ad.items.len(), 64);
    let ids: Vec<u16> = ad.items.iter().map(|item| item.extension_id).collect();
    assert!(!ids.contains(&300), "tie with smaller id is omitted first");
    assert!(ids.contains(&301));
    assert_eq!(ids, {
        let mut expected = vec![301];
        expected.extend(400..463);
        expected
    });

    // A strictly lower priority is omitted before a higher priority.
    let mut manifests: Vec<ModuleManifest> = (0..64)
        .map(|i| minimal_advertised(&format!("m.{i}"), 500 + i, 5))
        .collect();
    manifests.push(minimal_advertised("lowest", 200, 0));
    let ad = generate_advertisement(
        AdvertiseRole::Host,
        Platform::Windows,
        &manifests,
        |_, _| ModuleAdvertiseState::ACTIVE,
    )
    .unwrap();
    assert_eq!(ad.items.len(), 64);
    assert!(ad.items.iter().all(|item| item.extension_id != 200));
}

#[test]
fn e04_floor_moves_into_wire_min_and_over_floor_module_is_omitted() {
    let mut host_only = seed("terminal");
    host_only.protocol.as_mut().unwrap().wire_min = 1;
    host_only.protocol.as_mut().unwrap().wire_max = 3;
    host_only.protocol.as_mut().unwrap().wire_security_floor = 2;
    let ad = generate_advertisement(
        AdvertiseRole::Host,
        Platform::Windows,
        &[host_only.clone()],
        |_, _| ModuleAdvertiseState::ACTIVE,
    )
    .unwrap();
    assert_eq!(ad.items.len(), 1);
    assert_eq!(ad.items[0].wire_min, 2);
    assert_eq!(ad.items[0].wire_max, 3);

    let controller_ad = generate_advertisement(
        AdvertiseRole::Controller,
        Platform::Windows,
        &[host_only.clone()],
        |_, _| ModuleAdvertiseState::ACTIVE,
    )
    .unwrap();
    assert!(controller_ad.items.is_empty());

    host_only.protocol.as_mut().unwrap().wire_security_floor = 4;
    let ad = generate_advertisement(
        AdvertiseRole::Host,
        Platform::Windows,
        &[host_only],
        |_, _| ModuleAdvertiseState::ACTIVE,
    )
    .unwrap();
    assert!(ad.items.is_empty());

    let mut controller_only = seed("ops.wall");
    controller_only.protocol.as_mut().unwrap().wire_min = 1;
    controller_only.protocol.as_mut().unwrap().wire_max = 3;
    controller_only
        .protocol
        .as_mut()
        .unwrap()
        .wire_security_floor = 2;
    let ad = generate_advertisement(
        AdvertiseRole::Controller,
        Platform::Windows,
        &[controller_only],
        |_, _| ModuleAdvertiseState::ACTIVE,
    )
    .unwrap();
    assert_eq!(ad.items.len(), 1);
    assert_eq!(ad.items[0].wire_min, 2);
}

#[test]
fn more_than_sixteen_action_positions_is_rejected() {
    let mut manifest = seed("media.mic");
    manifest.advertised_actions.host = vec!["a".repeat(1); 17];
    let error = generate_advertisement(
        AdvertiseRole::Host,
        Platform::Windows,
        &[manifest],
        |_, _| ModuleAdvertiseState::ACTIVE,
    )
    .unwrap_err();
    assert!(matches!(
        error,
        AdvertiseBuildError::ActionsExceedBudget {
            extension_id: 2,
            role: AdvertiseRole::Host,
            count: 17
        }
    ));
}

#[test]
fn empty_input_encodes_to_empty_array() {
    let manifests: Vec<ModuleManifest> = Vec::new();
    let ad = generate_advertisement(
        AdvertiseRole::Host,
        Platform::Windows,
        &manifests,
        |_, _| ModuleAdvertiseState::ACTIVE,
    )
    .unwrap();
    assert_eq!(ad, Advertisement::default());
    assert_eq!(ad.encode(), vec![0x80]);
}
