//! Manifest validation rules (PRD-1 section 7, E-03).
//!
//! Validation is pure: it reads a [`ModuleManifest`] and compares it against
//! the frozen catalog tables and schema rules. No IO, no cryptography.
//!
//! The six-row validation table of PRD-1 section 7 is covered by:
//!
//! * `advertised_actions` length and content -> [`ManifestRule::AdvertisedActionsLength`],
//!   [`ManifestRule::AdvertisedActionsValue`]
//! * `advertised_actions` tombstone/non-advertised exception and
//!   `advertise_priority` ->
//!   [`ManifestRule::AdvertisedActionsException`]
//! * roles/platforms table comparison -> [`ManifestRule::RolesPlatformsTable`]
//! * read-only semantics comparison -> [`ManifestRule::ReadOnlySemantics`]
//! * platforms x roles -> [`ManifestRule::PlatformsRoles`]
//! * `depends_on.for_role` vs `build_when.for_role` -> [`ManifestRule::DependsOnForRole`]

use std::fmt;

use super::catalog;
use super::types::{
    DataRetention, DropPolicy, GrantId, Lane, ModuleId, ModuleKind, ModuleManifest, Permission,
    Platform, Role, SessionMode, Sharing,
};
use crate::audit::AuditEventKind;

/// Validation mode.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum ValidationMode {
    /// Release manifests: every module must be one of the 61 catalog modules.
    Release,
    /// Test build manifests: the three synthetic envelope modules (extension
    /// IDs 60000..=60002) are validated by extension ID without inventing
    /// catalog IDs or appendix I actions for them.
    Test,
}

/// Rule that rejected a manifest.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum ManifestRule {
    /// `schema_version` must be 1.
    SchemaVersion,
    /// Module ID format or catalog membership.
    ModuleId,
    /// Duplicate module ID in a manifest list.
    ModuleIdDuplicate,
    /// Module version must be SemVer `MAJOR.MINOR.PATCH`.
    SemVer,
    /// Module kind must match the 61-module table.
    Kind,
    /// Declared roles must have non-empty platforms and absent roles empty
    /// platforms.
    PlatformsRoles,
    /// `roles` and role-keyed `platforms` must match the 61-module table.
    RolesPlatformsTable,
    /// `read_only_semantics` must match the PRD-1 section 6 table.
    ReadOnlySemantics,
    /// `entitlement` is `ui.branding` only on `ui.branding`; all others None.
    Entitlement,
    /// `sharing` must match the frozen rule.
    Sharing,
    /// `default_enabled` must match the frozen rule.
    DefaultEnabled,
    /// `session_modes` must match the frozen rule and ModuleStandalone rules.
    SessionModes,
    /// `policy_tags` must match the PRD-3 section 9 reverse mapping.
    PolicyTags,
    /// `permissions[]` must be the canonical declaration for the module.
    Permissions,
    /// `protocol` presence, extension ID and numeric values.
    ProtocolNumbers,
    /// Protocol design decision: Bulk-less modules use Never, and `ops.wall`
    /// uses `lanes=[Control]` with `drop_policy=Never`.
    ProtocolDesignDecision,
    /// `tombstone_extension_id` must match PRD-2 appendix C.
    TombstoneExtensionId,
    /// Advertised module badge array length must equal appendix I positions.
    AdvertisedActionsLength,
    /// Advertised action names/positions must match appendix I.
    AdvertisedActionsValue,
    /// `advertise_priority` must match the frozen catalog value; tombstone and
    /// non-advertised modules must have empty actions and priority 0.
    AdvertisedActionsException,
    /// `build_when.for_role` must equal `depends_on.for_role`.
    DependsOnForRole,
    /// `role_code_paths` declaration format and role-key emptiness.
    RoleCodePaths,
    /// Migration reference and version rules.
    Migration,
    /// Settings schema structure.
    SettingsSchema,
    /// Data retention rules.
    DataRetention,
    /// `conflicts_with` declarations, including the prohibition on duplicating
    /// `sharing: Exclusive` on the same module.
    ConflictsWith,
    /// Duplicate entries in declaration lists.
    DuplicateDeclarations,
    /// Asset/service names and platform subsets.
    AssetOrService,
    /// `audit_events` declarations.
    AuditEvents,
    /// `max_datagram_rate_per_sec` must match the PRD-3 section 15.2 rule.
    DatagramRateCap,
}

/// Manifest validation failure.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ManifestError {
    /// Rule that rejected the manifest.
    pub rule: ManifestRule,
    /// Module being validated, when known.
    pub module: Option<ModuleId>,
    /// Human-readable detail.
    pub detail: String,
}

impl fmt::Display for ManifestError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match &self.module {
            Some(module) => write!(f, "{} ({:?}): {}", module, self.rule, self.detail),
            None => write!(f, "{:?}: {}", self.rule, self.detail),
        }
    }
}

impl std::error::Error for ManifestError {}

fn err(rule: ManifestRule, manifest: &ModuleManifest, detail: impl Into<String>) -> ManifestError {
    ManifestError {
        rule,
        module: Some(manifest.id.clone()),
        detail: detail.into(),
    }
}

macro_rules! fail {
    ($rule:expr, $manifest:expr, $($arg:tt)*) => {
        return Err(err($rule, $manifest, format!($($arg)*)))
    };
}

impl ModuleManifest {
    /// Validates this manifest in release mode.
    pub fn validate(&self) -> Result<(), ManifestError> {
        validate_manifest(self)
    }

    /// Validates this manifest in the requested mode.
    pub fn validate_in(&self, mode: ValidationMode) -> Result<(), ManifestError> {
        validate_manifest_in(self, mode)
    }
}

/// Validates one release manifest against PRD-1 section 7.
pub fn validate_manifest(manifest: &ModuleManifest) -> Result<(), ManifestError> {
    validate_manifest_in(manifest, ValidationMode::Release)
}

/// Validates one manifest in the requested mode.
pub fn validate_manifest_in(
    manifest: &ModuleManifest,
    mode: ValidationMode,
) -> Result<(), ManifestError> {
    if manifest.schema_version != 1 {
        fail!(
            ManifestRule::SchemaVersion,
            manifest,
            "schema_version must be 1, got {}",
            manifest.schema_version
        );
    }
    if !manifest.id.is_valid_format() {
        fail!(
            ManifestRule::ModuleId,
            manifest,
            "module id {:?} is not dot-separated lowercase",
            manifest.id.as_str()
        );
    }

    let spec = catalog::module_spec(manifest.id.as_str());
    let synthetic_ext = if spec.is_none() && mode == ValidationMode::Test {
        match manifest
            .protocol
            .as_ref()
            .map(|protocol| protocol.extension_id)
        {
            Some(extension_id) if catalog::synthetic_protocol_spec(extension_id).is_some() => {
                Some(extension_id)
            }
            _ => None,
        }
    } else {
        None
    };
    if spec.is_none() && synthetic_ext.is_none() {
        fail!(
            ManifestRule::ModuleId,
            manifest,
            "module {:?} is not in the 61-module catalog",
            manifest.id.as_str()
        );
    }

    if !manifest.version.is_valid() {
        fail!(
            ManifestRule::SemVer,
            manifest,
            "version {:?} is not MAJOR.MINOR.PATCH",
            manifest.version.as_str()
        );
    }

    if let Some(spec) = spec
        && manifest.kind != spec.kind
    {
        fail!(
            ManifestRule::Kind,
            manifest,
            "kind {:?} differs from catalog {:?}",
            manifest.kind,
            spec.kind
        );
    }

    validate_platforms_roles(manifest)?;
    if let Some(spec) = spec {
        validate_roles_platforms_table(manifest, spec)?;
        validate_sharing(manifest)?;
        validate_default_enabled(manifest)?;
        validate_policy_tags(manifest)?;
    }
    validate_read_only(manifest)?;
    validate_entitlement(manifest)?;
    validate_session_modes(manifest)?;
    validate_permissions(manifest, spec.is_some())?;
    validate_protocol(manifest, spec, synthetic_ext)?;
    validate_datagram_rate_cap(manifest)?;
    validate_advertised_actions(manifest, spec.is_some())?;
    validate_depends_on(manifest)?;
    validate_role_code_paths(manifest)?;
    validate_migration_and_settings(manifest)?;
    validate_data_retention(manifest)?;
    validate_conflicts(manifest)?;
    validate_declaration_lists(manifest)?;
    validate_assets_services(manifest)?;

    Ok(())
}

/// Validates a list of release manifests and rejects duplicate module IDs.
pub fn validate_manifests(manifests: &[ModuleManifest]) -> Result<(), ManifestError> {
    validate_manifests_in(manifests, ValidationMode::Release)
}

/// Validates a list of manifests in the requested mode and rejects duplicate
/// module IDs.
pub fn validate_manifests_in(
    manifests: &[ModuleManifest],
    mode: ValidationMode,
) -> Result<(), ManifestError> {
    let mut seen = Vec::new();
    for manifest in manifests {
        if seen.contains(&manifest.id.as_str()) {
            return Err(err(
                ManifestRule::ModuleIdDuplicate,
                manifest,
                format!("duplicate module id {:?}", manifest.id.as_str()),
            ));
        }
        seen.push(manifest.id.as_str());
    }
    for manifest in manifests {
        validate_manifest_in(manifest, mode)?;
    }
    Ok(())
}

fn validate_platforms_roles(manifest: &ModuleManifest) -> Result<(), ManifestError> {
    let mut seen_roles = Vec::new();
    for role in &manifest.roles {
        if seen_roles.contains(role) {
            fail!(
                ManifestRule::PlatformsRoles,
                manifest,
                "duplicate role {:?}",
                role
            );
        }
        seen_roles.push(*role);
    }

    for role in Role::ALL {
        let platforms = manifest.platforms.for_role(role);
        let declared = manifest.roles.contains(&role);
        if declared && platforms.is_empty() {
            fail!(
                ManifestRule::PlatformsRoles,
                manifest,
                "role {:?} is declared but has no platforms",
                role
            );
        }
        if !declared && !platforms.is_empty() {
            fail!(
                ManifestRule::PlatformsRoles,
                manifest,
                "role {:?} is not declared but has platforms",
                role
            );
        }
        let mut seen_platforms = Vec::new();
        for platform in platforms {
            if seen_platforms.contains(platform) {
                fail!(
                    ManifestRule::PlatformsRoles,
                    manifest,
                    "duplicate platform {:?} for role {:?}",
                    platform,
                    role
                );
            }
            seen_platforms.push(*platform);
        }
    }
    Ok(())
}

fn validate_roles_platforms_table(
    manifest: &ModuleManifest,
    spec: &catalog::ModuleSpec,
) -> Result<(), ManifestError> {
    let mut actual_roles = manifest.roles.clone();
    actual_roles.sort();
    let mut expected_roles = spec.roles.to_vec();
    expected_roles.sort();
    if actual_roles != expected_roles {
        fail!(
            ManifestRule::RolesPlatformsTable,
            manifest,
            "roles differ from the 61-module table"
        );
    }

    for role in Role::ALL {
        let mut actual = manifest.platforms.for_role(role).to_vec();
        actual.sort();
        let mut expected = spec.platforms_for(role).to_vec();
        expected.sort();
        if actual != expected {
            fail!(
                ManifestRule::RolesPlatformsTable,
                manifest,
                "platforms for role {:?} differ from the 61-module table",
                role
            );
        }
    }
    Ok(())
}

fn validate_read_only(manifest: &ModuleManifest) -> Result<(), ManifestError> {
    let expected = catalog::read_only_semantics(manifest.id.as_str());
    if manifest.read_only_semantics != expected {
        fail!(
            ManifestRule::ReadOnlySemantics,
            manifest,
            "read_only_semantics {:?} differs from table value {:?}",
            manifest.read_only_semantics,
            expected
        );
    }
    Ok(())
}

fn validate_entitlement(manifest: &ModuleManifest) -> Result<(), ManifestError> {
    if let Some(grant) = &manifest.entitlement
        && !grant.is_valid()
    {
        fail!(
            ManifestRule::Entitlement,
            manifest,
            "GrantId {:?} is not the single frozen grant ui.branding",
            grant.as_str()
        );
    }
    let expected = catalog::entitlement(manifest.id.as_str());
    if manifest.entitlement != expected {
        fail!(
            ManifestRule::Entitlement,
            manifest,
            "entitlement {:?} differs from frozen value {:?}",
            manifest.entitlement.as_ref().map(GrantId::as_str),
            expected.as_ref().map(GrantId::as_str)
        );
    }
    Ok(())
}

fn validate_sharing(manifest: &ModuleManifest) -> Result<(), ManifestError> {
    let Some(expected) = catalog::sharing(manifest.id.as_str()) else {
        return Ok(());
    };
    if manifest.sharing != expected {
        fail!(
            ManifestRule::Sharing,
            manifest,
            "sharing {:?} differs from frozen value {:?}",
            manifest.sharing,
            expected
        );
    }
    Ok(())
}

fn validate_default_enabled(manifest: &ModuleManifest) -> Result<(), ManifestError> {
    let Some(expected) = catalog::default_enabled(manifest.id.as_str()) else {
        return Ok(());
    };
    if manifest.default_enabled != expected {
        fail!(
            ManifestRule::DefaultEnabled,
            manifest,
            "default_enabled {} differs from frozen value {}",
            manifest.default_enabled,
            expected
        );
    }
    Ok(())
}

fn validate_policy_tags(manifest: &ModuleManifest) -> Result<(), ManifestError> {
    let mut seen = Vec::new();
    for tag in &manifest.policy_tags {
        if seen.contains(&tag.as_str()) {
            fail!(
                ManifestRule::PolicyTags,
                manifest,
                "duplicate policy tag {:?}",
                tag
            );
        }
        seen.push(tag.as_str());
    }
    let expected = catalog::policy_tags(manifest.id.as_str());
    if manifest.policy_tags.len() != expected.len()
        || !expected
            .iter()
            .all(|tag| manifest.policy_tags.iter().any(|actual| actual == tag))
    {
        fail!(
            ManifestRule::PolicyTags,
            manifest,
            "policy_tags {:?} differ from PRD-3 reverse mapping {:?}",
            manifest.policy_tags,
            expected
        );
    }
    Ok(())
}

fn validate_session_modes(manifest: &ModuleManifest) -> Result<(), ManifestError> {
    let mut seen = Vec::new();
    for mode in &manifest.session_modes {
        if seen.contains(mode) {
            fail!(
                ManifestRule::SessionModes,
                manifest,
                "duplicate session mode {:?}",
                mode
            );
        }
        seen.push(*mode);
    }

    if !manifest.session_modes.is_empty() {
        let gateable = manifest.kind == ModuleKind::Optional
            && (manifest.roles.contains(&Role::Host) || manifest.roles.contains(&Role::Controller));
        if !gateable {
            fail!(
                ManifestRule::SessionModes,
                manifest,
                "session_modes gate applies only to Optional modules with a Host or Controller role"
            );
        }
    }

    if manifest
        .session_modes
        .contains(&SessionMode::ModuleStandalone)
    {
        if !catalog::module_standalone_allowed(manifest.id.as_str()) {
            fail!(
                ManifestRule::SessionModes,
                manifest,
                "ModuleStandalone may only be declared by files.manager or net.port-forward"
            );
        }
        if manifest.protocol.is_none() {
            fail!(
                ManifestRule::SessionModes,
                manifest,
                "ModuleStandalone requires an envelope protocol declaration"
            );
        }
    }

    if catalog::module_spec(manifest.id.as_str()).is_some() {
        let mut actual = manifest.session_modes.clone();
        actual.sort();
        let mut expected = catalog::session_modes(manifest.id.as_str()).to_vec();
        expected.sort();
        if actual != expected {
            fail!(
                ManifestRule::SessionModes,
                manifest,
                "session_modes {:?} differ from frozen table {:?}",
                manifest.session_modes,
                catalog::session_modes(manifest.id.as_str())
            );
        }
    }
    Ok(())
}

fn validate_permissions(
    manifest: &ModuleManifest,
    catalog_module: bool,
) -> Result<(), ManifestError> {
    let mut last_key: Option<(Permission, Role)> = None;
    for grant in &manifest.permissions {
        if grant.roles.len() != 1 {
            fail!(
                ManifestRule::Permissions,
                manifest,
                "permission {:?} must declare exactly one role per item",
                grant.permission
            );
        }
        let role = grant.roles[0];
        if !catalog::permission_allows_role(grant.permission, role) {
            fail!(
                ManifestRule::Permissions,
                manifest,
                "permission {:?} cannot be declared by role {:?}",
                grant.permission,
                role
            );
        }
        if grant.platforms.is_empty() {
            fail!(
                ManifestRule::Permissions,
                manifest,
                "permission {:?} role {:?} must not have an empty platform list",
                grant.permission,
                role
            );
        }
        let mut previous_platform: Option<Platform> = None;
        let mut seen_platforms = Vec::new();
        for platform in &grant.platforms {
            if seen_platforms.contains(platform) {
                fail!(
                    ManifestRule::Permissions,
                    manifest,
                    "duplicate platform {:?} for permission {:?} role {:?}",
                    platform,
                    grant.permission,
                    role
                );
            }
            if let Some(previous) = previous_platform
                && *platform <= previous
            {
                fail!(
                    ManifestRule::Permissions,
                    manifest,
                    "platforms for permission {:?} role {:?} must be in Platform order",
                    grant.permission,
                    role
                );
            }
            if !catalog::permission_platform_cell(grant.permission, *platform) {
                fail!(
                    ManifestRule::Permissions,
                    manifest,
                    "permission {:?} is not declarable on {:?}",
                    grant.permission,
                    platform
                );
            }
            if !manifest.platforms.for_role(role).contains(platform) {
                fail!(
                    ManifestRule::Permissions,
                    manifest,
                    "permission {:?} platform {:?} exceeds role {:?} platforms",
                    grant.permission,
                    platform,
                    role
                );
            }
            previous_platform = Some(*platform);
            seen_platforms.push(*platform);
        }

        let key = (grant.permission, role);
        if let Some(previous) = last_key
            && key <= previous
        {
            fail!(
                ManifestRule::Permissions,
                manifest,
                "permission items must be ordered by Permission then Role without duplicates"
            );
        }
        last_key = Some(key);
    }

    if catalog_module {
        let expected = catalog::permissions(manifest.id.as_str());
        if manifest.permissions != expected {
            fail!(
                ManifestRule::Permissions,
                manifest,
                "permissions {:?} differ from canonical declaration {:?}",
                manifest.permissions,
                expected
            );
        }
    }
    Ok(())
}

fn normalized_lanes(lanes: &[Lane]) -> Vec<Lane> {
    let mut out = lanes.to_vec();
    out.sort();
    out
}

fn validate_protocol(
    manifest: &ModuleManifest,
    spec: Option<&catalog::ModuleSpec>,
    synthetic_ext: Option<u16>,
) -> Result<(), ManifestError> {
    let id = manifest.id.as_str();
    if let Some(_spec) = spec {
        let expected_advertised = catalog::extension_id(id);
        let expected_tombstone = catalog::tombstone_extension_id(id);

        if expected_advertised.is_none() && expected_tombstone.is_none() {
            if manifest.protocol.is_some() {
                fail!(
                    ManifestRule::ProtocolNumbers,
                    manifest,
                    "non-advertised module must have protocol None"
                );
            }
            if manifest.tombstone_extension_id.is_some() {
                fail!(
                    ManifestRule::TombstoneExtensionId,
                    manifest,
                    "non-tombstone module must have tombstone_extension_id None"
                );
            }
            if manifest.coalesce_key.is_some() {
                fail!(
                    ManifestRule::ProtocolNumbers,
                    manifest,
                    "only synthetic test module 60002 may declare coalesce_key"
                );
            }
            return Ok(());
        }

        if let Some(tombstone) = expected_tombstone {
            if manifest.protocol.is_some() {
                fail!(
                    ManifestRule::ProtocolNumbers,
                    manifest,
                    "tombstone module must have protocol None"
                );
            }
            if manifest.tombstone_extension_id != Some(tombstone) {
                fail!(
                    ManifestRule::TombstoneExtensionId,
                    manifest,
                    "expected tombstone_extension_id Some({}), got {:?}",
                    tombstone,
                    manifest.tombstone_extension_id
                );
            }
            if manifest.coalesce_key.is_some() {
                fail!(
                    ManifestRule::ProtocolNumbers,
                    manifest,
                    "only synthetic test module 60002 may declare coalesce_key"
                );
            }
            return Ok(());
        }

        if manifest.tombstone_extension_id.is_some() {
            fail!(
                ManifestRule::TombstoneExtensionId,
                manifest,
                "advertised module must have tombstone_extension_id None"
            );
        }
        let Some(protocol) = manifest.protocol.as_ref() else {
            fail!(
                ManifestRule::ProtocolNumbers,
                manifest,
                "advertised module requires protocol Some"
            );
        };
        validate_protocol_generic(manifest, protocol)?;
        if id == "ops.wall"
            && (normalized_lanes(&protocol.lanes) != vec![Lane::Control]
                || protocol.drop_policy != DropPolicy::Never)
        {
            fail!(
                ManifestRule::ProtocolDesignDecision,
                manifest,
                "ops.wall allows only lanes=[Control] and drop_policy=Never"
            );
        }
        let expected = catalog::protocol_spec(id).expect("advertised modules have a protocol spec");
        compare_protocol_numbers(manifest, protocol, &expected)?;
        if manifest.coalesce_key.is_some() {
            fail!(
                ManifestRule::ProtocolNumbers,
                manifest,
                "only synthetic test module 60002 may declare coalesce_key"
            );
        }
        return Ok(());
    }

    let extension_id = synthetic_ext.expect("synthetic mode sets extension id");
    if manifest.tombstone_extension_id.is_some() {
        fail!(
            ManifestRule::TombstoneExtensionId,
            manifest,
            "synthetic test module must have tombstone_extension_id None"
        );
    }
    let Some(protocol) = manifest.protocol.as_ref() else {
        fail!(
            ManifestRule::ProtocolNumbers,
            manifest,
            "synthetic test module requires protocol Some"
        );
    };
    validate_protocol_generic(manifest, protocol)?;
    let expected =
        catalog::synthetic_protocol_spec(extension_id).expect("synthetic extension was checked");
    compare_protocol_numbers(manifest, protocol, &expected)?;
    match catalog::synthetic_coalesce_key(extension_id).expect("synthetic extension was checked") {
        Some(key) => {
            if manifest.coalesce_key.as_deref() != Some(key) {
                fail!(
                    ManifestRule::ProtocolNumbers,
                    manifest,
                    "synthetic extension {} requires coalesce_key {:?}",
                    extension_id,
                    key
                );
            }
        }
        None => {
            if manifest.coalesce_key.is_some() {
                fail!(
                    ManifestRule::ProtocolNumbers,
                    manifest,
                    "synthetic extension {} must have coalesce_key None",
                    extension_id
                );
            }
        }
    }
    Ok(())
}

fn validate_datagram_rate_cap(manifest: &ModuleManifest) -> Result<(), ManifestError> {
    // PRD-3 section 15.2 requires the mic module to declare a datagram rate
    // cap. PRD-1 section 7 freezes the M1 encoding and default value:
    // `media.mic` declares Some(100) and every other module None.
    if manifest.max_datagram_rate_per_sec == Some(0) {
        fail!(
            ManifestRule::DatagramRateCap,
            manifest,
            "max_datagram_rate_per_sec must be positive when declared; use None for no declaration"
        );
    }
    let expected = catalog::max_datagram_rate_per_sec(manifest.id.as_str());
    if manifest.max_datagram_rate_per_sec != expected {
        fail!(
            ManifestRule::DatagramRateCap,
            manifest,
            "max_datagram_rate_per_sec {:?} differs from the frozen rule {:?}",
            manifest.max_datagram_rate_per_sec,
            expected
        );
    }
    Ok(())
}

fn validate_protocol_generic(
    manifest: &ModuleManifest,
    protocol: &super::types::ProtocolSpec,
) -> Result<(), ManifestError> {
    if protocol.wire_min == 0
        || protocol.wire_min > protocol.wire_max
        || protocol.wire_security_floor == 0
        || protocol.wire_security_floor > protocol.wire_max
    {
        fail!(
            ManifestRule::ProtocolNumbers,
            manifest,
            "invalid wire range min={} max={} security_floor={}",
            protocol.wire_min,
            protocol.wire_max,
            protocol.wire_security_floor
        );
    }
    let mut seen_lanes = Vec::new();
    for lane in &protocol.lanes {
        if seen_lanes.contains(lane) {
            fail!(
                ManifestRule::ProtocolNumbers,
                manifest,
                "duplicate protocol lane {:?}",
                lane
            );
        }
        seen_lanes.push(*lane);
    }
    if !protocol.lanes.contains(&Lane::Bulk) && protocol.drop_policy != DropPolicy::Never {
        fail!(
            ManifestRule::ProtocolDesignDecision,
            manifest,
            "Bulk lane absent; drop_policy must be Never"
        );
    }
    if protocol.drop_policy == DropPolicy::CoalesceLatest && manifest.coalesce_key.is_none() {
        fail!(
            ManifestRule::ProtocolNumbers,
            manifest,
            "CoalesceLatest requires a coalesce_key declaration"
        );
    }
    Ok(())
}

fn compare_protocol_numbers(
    manifest: &ModuleManifest,
    actual: &super::types::ProtocolSpec,
    expected: &super::types::ProtocolSpec,
) -> Result<(), ManifestError> {
    if actual.extension_id != expected.extension_id
        || actual.wire_min != expected.wire_min
        || actual.wire_max != expected.wire_max
        || actual.wire_security_floor != expected.wire_security_floor
        || normalized_lanes(&actual.lanes) != normalized_lanes(&expected.lanes)
        || actual.max_frame_bytes != expected.max_frame_bytes
        || actual.queue_bytes != expected.queue_bytes
        || actual.drop_policy != expected.drop_policy
        || actual.max_subsessions != expected.max_subsessions
    {
        fail!(
            ManifestRule::ProtocolNumbers,
            manifest,
            "protocol declaration differs from PRD-2 appendix C/G table"
        );
    }
    Ok(())
}

fn has_nonempty_duplicate(names: &[String]) -> bool {
    names.iter().enumerate().any(|(index, name)| {
        !name.is_empty() && names[..index].iter().any(|earlier| earlier == name)
    })
}

fn validate_advertised_actions(
    manifest: &ModuleManifest,
    catalog_module: bool,
) -> Result<(), ManifestError> {
    if !catalog_module {
        return Ok(());
    }
    let expected_priority = catalog::advertise_priority(manifest.id.as_str());
    if manifest.advertise_priority != expected_priority {
        fail!(
            ManifestRule::AdvertisedActionsException,
            manifest,
            "advertise_priority {} must equal frozen catalog value {}",
            manifest.advertise_priority,
            expected_priority
        );
    }
    if let Some(expected) = catalog::advertised_actions(manifest.id.as_str()) {
        if manifest.advertised_actions.host.len() != expected.host.len() {
            fail!(
                ManifestRule::AdvertisedActionsLength,
                manifest,
                "advertised_actions.host length {} differs from appendix I positions {}",
                manifest.advertised_actions.host.len(),
                expected.host.len()
            );
        }
        if manifest.advertised_actions.controller.len() != expected.controller.len() {
            fail!(
                ManifestRule::AdvertisedActionsLength,
                manifest,
                "advertised_actions.controller length {} differs from appendix I positions {}",
                manifest.advertised_actions.controller.len(),
                expected.controller.len()
            );
        }
        if has_nonempty_duplicate(&manifest.advertised_actions.host)
            || has_nonempty_duplicate(&manifest.advertised_actions.controller)
        {
            fail!(
                ManifestRule::AdvertisedActionsValue,
                manifest,
                "duplicate advertised action name"
            );
        }
        if manifest.advertised_actions != expected {
            fail!(
                ManifestRule::AdvertisedActionsValue,
                manifest,
                "advertised_actions differ from appendix I names and accepting roles"
            );
        }
        return Ok(());
    }

    let empty = manifest.advertised_actions.host.is_empty()
        && manifest.advertised_actions.controller.is_empty();
    if !empty {
        fail!(
            ManifestRule::AdvertisedActionsException,
            manifest,
            "tombstone/non-advertised module requires empty advertised_actions"
        );
    }
    Ok(())
}

fn validate_depends_on(manifest: &ModuleManifest) -> Result<(), ManifestError> {
    for dependency in &manifest.depends_on {
        if dependency.build_when.for_role != dependency.for_role {
            fail!(
                ManifestRule::DependsOnForRole,
                manifest,
                "build_when.for_role {:?} must equal depends_on.for_role {:?}",
                dependency.build_when.for_role,
                dependency.for_role
            );
        }
    }
    Ok(())
}

fn is_valid_repo_relative_path(path: &str, allow_glob: bool) -> bool {
    if path.is_empty()
        || path.starts_with('/')
        || path.starts_with('~')
        || path
            .bytes()
            .any(|byte| byte == b'\\' || byte.is_ascii_whitespace())
        || path.contains("::")
        || path.contains(':')
        || path.contains('{')
        || path.contains('}')
    {
        return false;
    }
    if !allow_glob && path.contains('*') {
        return false;
    }
    let trimmed = path.strip_suffix('/').unwrap_or(path);
    if trimmed.is_empty() {
        return false;
    }
    trimmed
        .split('/')
        .all(|segment| !segment.is_empty() && segment != "." && segment != "..")
}

fn validate_role_code_paths(manifest: &ModuleManifest) -> Result<(), ManifestError> {
    for role in Role::ALL {
        let paths = manifest.role_code_paths.for_role(role);
        if !manifest.roles.contains(&role) && !paths.is_empty() {
            fail!(
                ManifestRule::RoleCodePaths,
                manifest,
                "role {:?} is not declared but role_code_paths.{:?} is not empty",
                role,
                role.key()
            );
        }
        let mut seen = Vec::new();
        for path in paths {
            if !is_valid_repo_relative_path(path, true) {
                fail!(
                    ManifestRule::RoleCodePaths,
                    manifest,
                    "invalid role_code_paths.{:?} entry {:?}",
                    role.key(),
                    path
                );
            }
            if seen.contains(&path.as_str()) {
                fail!(
                    ManifestRule::RoleCodePaths,
                    manifest,
                    "duplicate role_code_paths.{:?} entry {:?}",
                    role.key(),
                    path
                );
            }
            seen.push(path.as_str());
        }
    }
    Ok(())
}

const CONFIG_SECTIONS: [&str; 7] = [
    "code",
    "controller",
    "device",
    "host",
    "paired",
    "relay",
    "server_trust",
];

fn validate_migration_and_settings(manifest: &ModuleManifest) -> Result<(), ManifestError> {
    let mut scalar_config_keys: Vec<&str> = manifest
        .config_keys
        .iter()
        .map(String::as_str)
        .filter(|key| !CONFIG_SECTIONS.contains(key))
        .collect();
    scalar_config_keys.sort_unstable();
    scalar_config_keys.dedup();

    if let Some(schema) = &manifest.settings_schema {
        if schema.keys.is_empty() {
            fail!(
                ManifestRule::SettingsSchema,
                manifest,
                "settings_schema Some must declare at least one key; use None for no settings"
            );
        }
        let mut seen = Vec::new();
        for setting in &schema.keys {
            if setting.key.is_empty() {
                fail!(
                    ManifestRule::SettingsSchema,
                    manifest,
                    "settings_schema key must not be empty"
                );
            }
            if seen.contains(&setting.key.as_str()) {
                fail!(
                    ManifestRule::SettingsSchema,
                    manifest,
                    "duplicate settings_schema key {:?}",
                    setting.key
                );
            }
            seen.push(setting.key.as_str());
            match &setting.kind {
                super::types::SettingKind::Int { min, max } if min > max => {
                    fail!(
                        ManifestRule::SettingsSchema,
                        manifest,
                        "settings_schema key {:?} has min {} > max {}",
                        setting.key,
                        min,
                        max
                    );
                }
                super::types::SettingKind::Enum(values)
                    if values.is_empty()
                        || values.iter().enumerate().any(|(index, value)| {
                            values[..index].iter().any(|earlier| earlier == value)
                        }) =>
                {
                    fail!(
                        ManifestRule::SettingsSchema,
                        manifest,
                        "settings_schema key {:?} Enum values must be non-empty and unique",
                        setting.key
                    );
                }
                _ => {}
            }
        }
        let mut schema_keys: Vec<&str> = schema
            .keys
            .iter()
            .map(|setting| setting.key.as_str())
            .collect();
        schema_keys.sort_unstable();
        if schema_keys != scalar_config_keys {
            fail!(
                ManifestRule::SettingsSchema,
                manifest,
                "settings_schema keys {:?} must equal scalar config_keys {:?}",
                schema_keys,
                scalar_config_keys
            );
        }
    } else if !scalar_config_keys.is_empty() {
        fail!(
            ManifestRule::SettingsSchema,
            manifest,
            "scalar config_keys {:?} require settings_schema Some",
            scalar_config_keys
        );
    }

    // E-03 freezes a single MigrationRef for both settings and data. Its `to`
    // is the current version, defined as the highest current revision of the
    // two version fields (settings_version, data_version).
    let current_version = manifest.settings_version.max(manifest.data_version);
    if let Some(migration) = &manifest.migration {
        if migration.from >= migration.to {
            fail!(
                ManifestRule::Migration,
                manifest,
                "migration.from {} must be less than migration.to {}",
                migration.from,
                migration.to
            );
        }
        if migration.to != current_version {
            fail!(
                ManifestRule::Migration,
                manifest,
                "migration.to {} must equal current version {} (max of settings_version and data_version)",
                migration.to,
                current_version
            );
        }
        if !is_valid_repo_relative_path(&migration.path, false) {
            fail!(
                ManifestRule::Migration,
                manifest,
                "migration path {:?} must be repository-relative without .. segments",
                migration.path
            );
        }
    }
    if (manifest.settings_version > 0 || manifest.data_version > 0) && manifest.migration.is_none()
    {
        fail!(
            ManifestRule::Migration,
            manifest,
            "settings_version or data_version > 0 requires migration Some"
        );
    }
    Ok(())
}

fn validate_data_retention(manifest: &ModuleManifest) -> Result<(), ManifestError> {
    if manifest.data_retention == DataRetention::KeepDays(0) {
        fail!(
            ManifestRule::DataRetention,
            manifest,
            "KeepDays(0) is forbidden; use KeepOnDisable, DeleteOnDisable, or KeepDays(1+)"
        );
    }
    Ok(())
}

fn validate_conflicts(manifest: &ModuleManifest) -> Result<(), ManifestError> {
    // PRD-1 7장:562 + 643: same-module multi-controller occupancy is expressed
    // by sharing: Exclusive; a module with Exclusive sharing must not also
    // duplicate exclusivity through conflicts_with. Cross-module conflicts are
    // only declared by Shared modules.
    if manifest.sharing == Sharing::Exclusive && !manifest.conflicts_with.is_empty() {
        fail!(
            ManifestRule::ConflictsWith,
            manifest,
            "module with sharing: Exclusive must keep conflicts_with empty to avoid duplicating Exclusive"
        );
    }
    let mut seen = Vec::new();
    for target in &manifest.conflicts_with {
        if !target.is_valid_format() {
            fail!(
                ManifestRule::ConflictsWith,
                manifest,
                "conflicts_with entry {:?} is not a valid ModuleId",
                target.as_str()
            );
        }
        if *target == manifest.id {
            fail!(
                ManifestRule::ConflictsWith,
                manifest,
                "conflicts_with must not reference the module itself"
            );
        }
        if seen.contains(&target.as_str()) {
            fail!(
                ManifestRule::ConflictsWith,
                manifest,
                "duplicate conflicts_with entry {:?}",
                target.as_str()
            );
        }
        seen.push(target.as_str());
    }
    Ok(())
}

fn validate_declaration_lists(manifest: &ModuleManifest) -> Result<(), ManifestError> {
    let mut seen = Vec::new();
    for shared in &manifest.shared_data {
        if seen.contains(&shared.as_str()) {
            fail!(
                ManifestRule::DuplicateDeclarations,
                manifest,
                "duplicate shared_data {:?}",
                shared.as_str()
            );
        }
        seen.push(shared.as_str());
    }

    let mut seen = Vec::new();
    for surface in &manifest.ui_surfaces {
        if seen.contains(surface) {
            fail!(
                ManifestRule::DuplicateDeclarations,
                manifest,
                "duplicate ui_surfaces entry {:?}",
                surface
            );
        }
        seen.push(*surface);
    }

    let mut seen = Vec::new();
    for hook in &manifest.lifecycle_hooks {
        if seen.contains(hook) {
            fail!(
                ManifestRule::DuplicateDeclarations,
                manifest,
                "duplicate lifecycle_hooks entry {:?}",
                hook
            );
        }
        seen.push(*hook);
    }

    let mut seen_fields: Vec<(&str, &str, u32)> = Vec::new();
    for field in &manifest.shared_fields {
        let key = (field.record.as_str(), field.field.as_str(), field.version);
        if seen_fields.contains(&key) {
            fail!(
                ManifestRule::DuplicateDeclarations,
                manifest,
                "duplicate shared_fields entry {:?}",
                key
            );
        }
        seen_fields.push(key);
    }

    let mut seen_events: Vec<AuditEventKind> = Vec::new();
    for event in &manifest.audit_events {
        if seen_events.contains(event) {
            fail!(
                ManifestRule::AuditEvents,
                manifest,
                "duplicate audit_events entry {:?}",
                event
            );
        }
        seen_events.push(*event);
    }
    Ok(())
}

fn is_valid_asset_name(name: &str) -> bool {
    let mut bytes = name.bytes();
    let Some(first) = bytes.next() else {
        return false;
    };
    if !(first.is_ascii_lowercase() || first.is_ascii_digit()) {
        return false;
    }
    bytes.all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
}

fn validate_assets_services(manifest: &ModuleManifest) -> Result<(), ManifestError> {
    let module_platforms = manifest.platforms.union_sorted();

    for asset in &manifest.assets {
        if !is_valid_asset_name(&asset.name) {
            fail!(
                ManifestRule::AssetOrService,
                manifest,
                "asset name {:?} must match ^[a-z0-9][a-z0-9-]*$",
                asset.name
            );
        }
        let mut seen = Vec::new();
        for platform in &asset.platforms {
            if seen.contains(platform) {
                fail!(
                    ManifestRule::AssetOrService,
                    manifest,
                    "duplicate asset platform {:?} on {:?}",
                    platform,
                    asset.name
                );
            }
            if !module_platforms.contains(platform) {
                fail!(
                    ManifestRule::AssetOrService,
                    manifest,
                    "asset {:?} platform {:?} is outside module platforms",
                    asset.name,
                    platform
                );
            }
            seen.push(*platform);
        }
    }

    for service in &manifest.services {
        if service.name.trim().is_empty() || service.name.chars().any(char::is_control) {
            fail!(
                ManifestRule::AssetOrService,
                manifest,
                "service name {:?} must be a non-empty OS service name",
                service.name
            );
        }
        let mut seen = Vec::new();
        for platform in &service.platforms {
            if seen.contains(platform) {
                fail!(
                    ManifestRule::AssetOrService,
                    manifest,
                    "duplicate service platform {:?} on {:?}",
                    platform,
                    service.name
                );
            }
            if !module_platforms.contains(platform) {
                fail!(
                    ManifestRule::AssetOrService,
                    manifest,
                    "service {:?} platform {:?} is outside module platforms",
                    service.name,
                    platform
                );
            }
            seen.push(*platform);
        }
    }
    Ok(())
}
