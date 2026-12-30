use std::collections::BTreeSet;

use rete_module::advertisement::{AdvertiseRole, AdvertisedItem, generate_advertisement};
use rete_module::manifest::{ModuleManifest, Platform, Role};
use rete_module::optional::advertise_state;
use rete_module::profile::SeedUnit;

use super::gate::Scenario;

pub(super) const SIDES: [(AdvertiseRole, Role); 2] = [
    (AdvertiseRole::Host, Role::Host),
    (AdvertiseRole::Controller, Role::Controller),
];

pub(super) fn advertisement(
    role: AdvertiseRole,
    subject: Role,
    platform: Platform,
    manifests: &[ModuleManifest],
    seed: &BTreeSet<SeedUnit>,
    scenario: Scenario,
) -> Vec<AdvertisedItem> {
    generate_advertisement(role, platform, manifests, |_, manifest| {
        let included = seed.contains(&SeedUnit::new(manifest.id.as_str(), subject));
        let (enabled, denied) = scenario.inputs(manifest.id.as_str());
        advertise_state(included, enabled, denied)
    })
    .unwrap_or_else(|error| panic!("{role:?}/{platform:?}/{scenario:?}: {error}"))
    .items
}

pub(super) fn assert_item(
    items: &[AdvertisedItem],
    manifest: &ModuleManifest,
    role: Role,
    included_here: bool,
    disabled: bool,
    context: &str,
) -> bool {
    let extension = match &manifest.protocol {
        Some(protocol) => protocol.extension_id,
        None => manifest
            .tombstone_extension_id
            .expect("registered tombstone"),
    };
    let actual = items.iter().find(|item| item.extension_id == extension);
    let (actions, role_bit) = match role {
        Role::Host => (&manifest.advertised_actions.host, 1),
        Role::Controller => (&manifest.advertised_actions.controller, 2),
        _ => unreachable!("only wire advertiser roles have action bits"),
    };
    let action_bits: u16 = actions
        .iter()
        .enumerate()
        .filter(|(_, action)| !action.is_empty())
        .map(|(bit, _)| 1u16 << bit)
        .sum();
    let expected = manifest
        .protocol
        .as_ref()
        .filter(|_| included_here && action_bits != 0);
    if let Some(protocol) = expected {
        let bits = if disabled { 0 } else { action_bits };
        assert_eq!(
            actual.copied(),
            Some(AdvertisedItem {
                extension_id: extension,
                wire_min: u16::max(protocol.wire_min, protocol.wire_security_floor),
                wire_max: protocol.wire_max,
                roles: role_bit,
                actions_host: if role == Role::Host { bits } else { 0 },
                actions_controller: if role == Role::Controller { bits } else { 0 },
            }),
            "{context}"
        );
    } else {
        assert!(
            actual.is_none(),
            "{context}: unexpected extension {extension}"
        );
    }
    expected.is_some()
}
