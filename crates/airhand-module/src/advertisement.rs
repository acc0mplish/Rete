//! Capability advertisement generation from the frozen manifest seeds
//! (PRD-2 section 8 advertisement section, appendices C, F and I).
//!
//! This is the pure generation half of M0-13. The wire decoder and
//! `CapabilityUpdate` codec live in `airhand-proto`; both sides share the same
//! canonical CBOR body and byte budgets. The pure core keeps its empty
//! dependency allowlist, so the small canonical encoder below is local to this
//! crate.

use crate::manifest::seeds::seed_manifests;
use crate::manifest::{AdvertisedActions, ModuleManifest, Platform, Role};

/// Maximum encoded capability advertisement size in bytes.
pub const MAX_ADVERTISEMENT_BYTES: usize = 4 * 1024;
/// Maximum number of modules advertised in one advertisement.
pub const MAX_ADVERTISED_MODULES: usize = 64;
/// Maximum number of action bits per module and role.
pub const MAX_ACTIONS_PER_MODULE: usize = 16;
/// Handshake message byte budget (`handshake::MAX_MSG` in `airhand-proto`).
pub const HANDSHAKE_MAX_MSG: usize = 16 * 1024;

/// Role of the advertiser for one session.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum AdvertiseRole {
    /// Host advertisement in `HostVerdict` or host `CapabilityUpdate`.
    Host,
    /// Controller advertisement in `ControllerIntro` or controller
    /// `CapabilityUpdate`.
    Controller,
}

impl AdvertiseRole {
    /// Single `roles` bit in the wire item (1 = host, 2 = controller).
    pub const fn bits(self) -> u8 {
        match self {
            AdvertiseRole::Host => 1,
            AdvertiseRole::Controller => 2,
        }
    }

    /// Manifest role checked against `roles` and role-keyed platforms.
    pub const fn manifest_role(self) -> Role {
        match self {
            AdvertiseRole::Host => Role::Host,
            AdvertiseRole::Controller => Role::Controller,
        }
    }

    fn actions(self, actions: &AdvertisedActions) -> &[String] {
        match self {
            AdvertiseRole::Host => &actions.host,
            AdvertiseRole::Controller => &actions.controller,
        }
    }
}

/// Per-module runtime inputs used to generate one advertisement.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ModuleAdvertiseState {
    /// Compile inclusion: `false` is `not_included` and omits the item.
    pub included: bool,
    /// Runtime user toggle.
    pub runtime_enabled: bool,
    /// Policy forced module off.
    pub policy_disabled: bool,
}

impl ModuleAdvertiseState {
    /// Normal active module (compiled in, toggled on, policy allows).
    pub const ACTIVE: Self = Self {
        included: true,
        runtime_enabled: true,
        policy_disabled: false,
    };

    /// A module that is compiled in but disabled by either its toggle or a
    /// policy. Both causes are indistinguishable in the advertisement (bits 0).
    pub const DISABLED: Self = Self {
        included: true,
        runtime_enabled: false,
        policy_disabled: false,
    };

    /// Returns `true` when the module is active. Enabled state is reported as
    /// all-zero action bits, not by omitting the item.
    pub const fn active(self) -> bool {
        self.included && self.runtime_enabled && !self.policy_disabled
    }
}

/// One advertisement item (PRD-2 appendix F, six elements).
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct AdvertisedItem {
    /// Module extension id (PRD-2 appendix C).
    pub extension_id: u16,
    /// Minimum advertised wire version (already raised to the security floor).
    pub wire_min: u16,
    /// Maximum advertised wire version.
    pub wire_max: u16,
    /// Advertiser role bits.
    pub roles: u8,
    /// Host-accepted action bitset (appendix I positions).
    pub actions_host: u16,
    /// Controller-accepted action bitset (appendix I positions).
    pub actions_controller: u16,
}

/// Generated advertisement, sorted by ascending `extension_id`.
#[derive(Clone, Debug, PartialEq, Eq, Default)]
pub struct Advertisement {
    /// Canonical ascending items after budget omission.
    pub items: Vec<AdvertisedItem>,
}

impl Advertisement {
    /// Encodes the canonical CBOR advertisement body.
    ///
    /// Generation already guarantees ascending, unique extension ids and the
    /// module/byte budgets (unless items were constructed manually).
    pub fn encode(&self) -> Vec<u8> {
        let mut out = Vec::with_capacity(1 + self.items.len() * 12);
        write_header(&mut out, 4, self.items.len() as u64);
        for item in &self.items {
            write_header(&mut out, 4, 6);
            for value in [
                item.extension_id,
                item.wire_min,
                item.wire_max,
                u16::from(item.roles),
                item.actions_host,
                item.actions_controller,
            ] {
                write_header(&mut out, 0, u64::from(value));
            }
        }
        out
    }
}

/// Why an advertisement could not be generated.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AdvertiseBuildError {
    /// A module declares more than 16 action positions for a role.
    ActionsExceedBudget {
        /// Module extension id.
        extension_id: u16,
        /// Advertiser role.
        role: AdvertiseRole,
        /// Declared action positions.
        count: usize,
    },
    /// Two manifests share the same extension id.
    DuplicateExtensionId(u16),
}

impl std::fmt::Display for AdvertiseBuildError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            AdvertiseBuildError::ActionsExceedBudget {
                extension_id,
                role,
                count,
            } => write!(
                f,
                "module {extension_id} declares {count} {role:?} actions (max {MAX_ACTIONS_PER_MODULE})"
            ),
            AdvertiseBuildError::DuplicateExtensionId(id) => {
                write!(f, "duplicate advertised extension_id {id}")
            }
        }
    }
}

impl std::error::Error for AdvertiseBuildError {}

fn action_mask(actions: &[String]) -> u16 {
    let mut mask = 0u16;
    for (bit, name) in actions.iter().enumerate().take(MAX_ACTIONS_PER_MODULE) {
        if !name.is_empty() {
            mask |= 1u16 << bit;
        }
    }
    mask
}

fn write_header(out: &mut Vec<u8>, major: u8, value: u64) {
    let prefix = major << 5;
    if value < 24 {
        out.push(prefix | value as u8);
    } else if value <= u64::from(u8::MAX) {
        out.push(prefix | 24);
        out.push(value as u8);
    } else if value <= u64::from(u16::MAX) {
        out.push(prefix | 25);
        out.extend_from_slice(&(value as u16).to_be_bytes());
    } else if value <= u64::from(u32::MAX) {
        out.push(prefix | 26);
        out.extend_from_slice(&(value as u32).to_be_bytes());
    } else {
        out.push(prefix | 27);
        out.extend_from_slice(&value.to_be_bytes());
    }
}

/// Generates one capability advertisement for `role` on `platform`.
///
/// `state` supplies compile inclusion, runtime toggle and policy state per
/// manifest. The rules follow PRD-2 section 8:
///
/// * `ui.branding`, tombstones and non-advertised modules (`protocol: None`)
///   are excluded.
/// * Advertiser role filtering: the module must declare the advertiser role,
///   support `platform` in that role, and accept at least one action for that
///   role (a module whose role action table exists but is all empty is
///   host-only/controller-only for the opposite role). Modules without any
///   action table (synthetic test modules) still use role declaration alone.
/// * Disabled modules remain in the advertisement with all action bits 0;
///   toggles and policy disable are indistinguishable.
/// * `wire_min = max(manifest.wire_min, wire_security_floor)` carries the E-04
///   negotiated floor; modules with `wire_security_floor > wire_max` are not
///   advertised.
/// * When the module or byte budget is exceeded, items are omitted in
///   ascending `(advertise_priority, extension_id)` order, i.e. lowest
///   priority first and smaller extension id first on ties.
pub fn generate_advertisement(
    role: AdvertiseRole,
    platform: Platform,
    manifests: &[ModuleManifest],
    state: impl Fn(usize, &ModuleManifest) -> ModuleAdvertiseState,
) -> Result<Advertisement, AdvertiseBuildError> {
    let manifest_role = role.manifest_role();
    let mut candidates: Vec<(u8, AdvertisedItem)> = Vec::new();
    for (index, manifest) in manifests.iter().enumerate() {
        let module_state = state(index, manifest);
        if !module_state.included {
            continue;
        }
        // ui.branding has no wire exposure; non-advertised and tombstone
        // modules also have protocol None.
        if manifest.entitlement.is_some() {
            continue;
        }
        let Some(protocol) = &manifest.protocol else {
            continue;
        };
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
        let actions = role.actions(&manifest.advertised_actions);
        let role_accepts_actions = actions.iter().any(|name| !name.is_empty());
        if !role_accepts_actions && !actions.is_empty() {
            continue;
        }
        if actions.len() > MAX_ACTIONS_PER_MODULE {
            return Err(AdvertiseBuildError::ActionsExceedBudget {
                extension_id: protocol.extension_id,
                role,
                count: actions.len(),
            });
        }
        if protocol.wire_min == 0 || protocol.wire_min > protocol.wire_max {
            continue;
        }
        if protocol.wire_security_floor > protocol.wire_max {
            continue;
        }
        let wire_min = protocol.wire_min.max(protocol.wire_security_floor);
        if wire_min > protocol.wire_max {
            continue;
        }
        let bits = if module_state.active() {
            action_mask(actions)
        } else {
            0
        };
        let (actions_host, actions_controller) = match role {
            AdvertiseRole::Host => (bits, 0),
            AdvertiseRole::Controller => (0, bits),
        };
        candidates.push((
            manifest.advertise_priority,
            AdvertisedItem {
                extension_id: protocol.extension_id,
                wire_min,
                wire_max: protocol.wire_max,
                roles: role.bits(),
                actions_host,
                actions_controller,
            },
        ));
    }

    candidates.sort_by_key(|(_, item)| item.extension_id);
    for pair in candidates.windows(2) {
        if pair[0].1.extension_id == pair[1].1.extension_id {
            return Err(AdvertiseBuildError::DuplicateExtensionId(
                pair[0].1.extension_id,
            ));
        }
    }

    // Budget omission order: lowest priority first, extension_id ascending on
    // ties. Removing the first entry until both budgets fit preserves that
    // exact order.
    let mut omission_order: Vec<(u8, u16)> = candidates
        .iter()
        .map(|(priority, item)| (*priority, item.extension_id))
        .collect();
    omission_order.sort();
    let mut omitted: Vec<u16> = Vec::new();
    loop {
        let remaining: Vec<AdvertisedItem> = candidates
            .iter()
            .filter(|(_, item)| !omitted.contains(&item.extension_id))
            .map(|(_, item)| *item)
            .collect();
        let bytes = Advertisement {
            items: remaining.clone(),
        }
        .encode();
        if remaining.len() <= MAX_ADVERTISED_MODULES && bytes.len() <= MAX_ADVERTISEMENT_BYTES {
            return Ok(Advertisement { items: remaining });
        }
        let Some((_, next)) = omission_order
            .iter()
            .find(|(_, id)| !omitted.contains(id))
            .copied()
        else {
            return Ok(Advertisement::default());
        };
        omitted.push(next);
    }
}

/// Generates an advertisement from the 61 frozen seeds with every module
/// compiled in, toggled on, and allowed by policy.
pub fn generate_seed_advertisement(
    role: AdvertiseRole,
    platform: Platform,
) -> Result<Advertisement, AdvertiseBuildError> {
    let manifests = seed_manifests();
    generate_advertisement(role, platform, &manifests, |_, _| {
        ModuleAdvertiseState::ACTIVE
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn empty_advertisement_encodes_to_empty_array() {
        assert_eq!(Advertisement::default().encode(), vec![0x80]);
    }

    #[test]
    fn one_item_uses_canonical_cbor() {
        let ad = Advertisement {
            items: vec![AdvertisedItem {
                extension_id: 1,
                wire_min: 1,
                wire_max: 1,
                roles: 1,
                actions_host: 2,
                actions_controller: 0,
            }],
        };
        assert_eq!(
            ad.encode(),
            vec![0x81, 0x86, 0x01, 0x01, 0x01, 0x01, 0x02, 0x00]
        );
    }
}
