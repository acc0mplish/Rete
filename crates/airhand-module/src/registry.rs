//! Compile-time module registry and generated bindings (PRD-1 section 5).
//!
//! Every app declares an explicit compile-time registry list over [`ModuleId`]
//! values. Dynamic registration and reflection are forbidden.
//!
//! [`generated`] is produced from `crates/airhand-module/seeds/manifests.json`
//! by `crates/airhand-module/scripts/generate_registry_bindings.py`; run the
//! script with `--check` to verify that the source and bindings have not
//! drifted. The generated Rust, TypeScript, Kotlin and Swift outputs all carry
//! the same 61 manifest entries.

mod generated;

pub use generated::{APP_REGISTRY, ModuleId, REGISTRY, entry};

use crate::audit::AuditEventKind;
use crate::manifest::{
    AssetKind, DataRetention, DropPolicy, Lane, LifecycleHook, ModuleKind, Permission, Platform,
    ReadOnlyKind, Role, RuntimePath, ServiceKind, SessionMode, Sharing, UiSurface,
};

/// Manifest schema version frozen for these generated bindings.
pub const SCHEMA_VERSION: u32 = 1;

/// Number of catalog modules in the generated registry.
pub const MODULE_COUNT: usize = 61;

/// Build condition of a role-scoped registry dependency.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct RegistryBuildWhen {
    /// Build platforms condition; an empty list means unconditional.
    pub platforms: &'static [Platform],
    /// Build roles condition; an empty list means unconditional.
    pub roles: &'static [Role],
    /// Role the condition applies to.
    pub for_role: Role,
}

/// Role-scoped dependency entry.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct RegistryDependency {
    /// Target module.
    pub module: ModuleId,
    /// Role of the depending module.
    pub for_role: Role,
    /// Role of the target module.
    pub target_role: Role,
    /// Build condition.
    pub build_when: RegistryBuildWhen,
    /// Runtime path condition; never used for build closure.
    pub runtime_when: Option<RuntimePath>,
}

/// Single-role permission declaration.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct RegistryPermission {
    /// Permission kind.
    pub permission: Permission,
    /// Effective platforms.
    pub platforms: &'static [Platform],
    /// Canonical single-role list.
    pub roles: &'static [Role],
}

/// Protocol advertisement entry.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct RegistryProtocol {
    /// Extension identifier.
    pub extension_id: u16,
    /// Minimum supported wire version.
    pub wire_min: u16,
    /// Maximum supported wire version.
    pub wire_max: u16,
    /// Minimum acceptable security wire version.
    pub wire_security_floor: u16,
    /// Supported lanes.
    pub lanes: &'static [Lane],
    /// Maximum frame size in bytes.
    pub max_frame_bytes: u32,
    /// Per-module queue byte cap.
    pub queue_bytes: u32,
    /// Queue overflow policy.
    pub drop_policy: DropPolicy,
    /// Maximum concurrent subsessions.
    pub max_subsessions: u8,
}

/// Advertised action names by role, indexed by global bit position.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct RegistryAdvertisedActions {
    /// Host action names.
    pub host: &'static [&'static str],
    /// Controller action names.
    pub controller: &'static [&'static str],
}

/// Shared record field ownership entry.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct RegistrySharedField {
    /// Shared record name.
    pub record: &'static str,
    /// Field name.
    pub field: &'static str,
    /// Record version.
    pub version: u32,
}

/// Role-keyed platform lists.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct RegistryRolePlatforms {
    /// Host platforms.
    pub host: &'static [Platform],
    /// Controller platforms.
    pub controller: &'static [Platform],
    /// Relay platforms.
    pub relay: &'static [Platform],
    /// Agent platforms.
    pub agent: &'static [Platform],
    /// Local platforms.
    pub local: &'static [Platform],
    /// Server platforms.
    pub server: &'static [Platform],
}

/// Role-keyed code path declarations.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct RegistryRoleCodePaths {
    /// Host code paths.
    pub host: &'static [&'static str],
    /// Controller code paths.
    pub controller: &'static [&'static str],
    /// Relay code paths.
    pub relay: &'static [&'static str],
    /// Agent code paths.
    pub agent: &'static [&'static str],
    /// Local code paths.
    pub local: &'static [&'static str],
    /// Server code paths.
    pub server: &'static [&'static str],
}

/// Value type of a declared setting key.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RegistrySettingKind {
    /// Boolean setting.
    Bool,
    /// Signed integer setting with inclusive bounds.
    Int {
        /// Inclusive lower bound.
        min: i64,
        /// Inclusive upper bound.
        max: i64,
    },
    /// UTF-8 string setting with a byte length cap.
    String {
        /// Maximum encoded byte length.
        max_bytes: u32,
    },
    /// Enumerated string setting.
    Enum(&'static [&'static str]),
}

/// One key in a module settings schema.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct RegistrySettingKey {
    /// Configuration key name.
    pub key: &'static str,
    /// Value type and bounds.
    pub kind: RegistrySettingKind,
}

/// Typed settings schema for modules that own config keys.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct RegistrySettingsSchema {
    /// Declared keys.
    pub keys: &'static [RegistrySettingKey],
}

/// Settings or data migration reference.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct RegistryMigrationRef {
    /// Source version.
    pub from: u32,
    /// Target version.
    pub to: u32,
    /// Repository-root relative path using `/` separators.
    pub path: &'static str,
}

/// Driver, helper or installer asset referenced by a module.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct RegistryAssetRef {
    /// Asset name.
    pub name: &'static str,
    /// Asset kind.
    pub kind: AssetKind,
    /// Supported platforms.
    pub platforms: &'static [Platform],
}

/// OS service referenced by a module.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct RegistryServiceRef {
    /// OS service name.
    pub name: &'static str,
    /// Service kind.
    pub kind: ServiceKind,
    /// Supported platforms.
    pub platforms: &'static [Platform],
}

/// Generated compile-time manifest entry (40 frozen fields).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct RegistryEntry {
    /// Manifest schema version.
    pub schema_version: u32,
    /// Module identifier.
    pub id: ModuleId,
    /// Module package version.
    pub version: &'static str,
    /// Module classification.
    pub kind: ModuleKind,
    /// Role-scoped dependencies.
    pub depends_on: &'static [RegistryDependency],
    /// Mutually exclusive modules.
    pub conflicts_with: &'static [ModuleId],
    /// Role-keyed platform support.
    pub platforms: RegistryRolePlatforms,
    /// Declared roles.
    pub roles: &'static [Role],
    /// Optional product grant.
    pub entitlement: Option<&'static str>,
    /// Multi-controller sharing rule.
    pub sharing: Sharing,
    /// Permission declarations.
    pub permissions: &'static [RegistryPermission],
    /// Protocol advertisement declaration for advertised modules.
    pub protocol: Option<RegistryProtocol>,
    /// Preserved extension identifier for tombstone modules.
    pub tombstone_extension_id: Option<u16>,
    /// Owned protocol variant names.
    pub protocol_variants: &'static [&'static str],
    /// Owned Tauri commands.
    pub commands: &'static [&'static str],
    /// Owned config keys.
    pub config_keys: &'static [&'static str],
    /// Owned app action variants.
    pub actions: &'static [&'static str],
    /// Advertised action names by role and global bit position.
    pub advertised_actions: RegistryAdvertisedActions,
    /// Owned notice kinds.
    pub notice_kinds: &'static [&'static str],
    /// Owned shared record fields.
    pub shared_fields: &'static [RegistrySharedField],
    /// Provisional ownership markers pending boundary resolution.
    pub provisional_declarations: &'static [&'static str],
    /// Read-only semantics, when the module accepts the `read_only` action.
    pub read_only_semantics: Option<ReadOnlyKind>,
    /// Omission order when the advertisement budget is exceeded.
    pub advertise_priority: u8,
    /// Allowed session modes.
    pub session_modes: &'static [SessionMode],
    /// Coalescing key for `CoalesceLatest` modules.
    pub coalesce_key: Option<&'static str>,
    /// Role-keyed code boundaries.
    pub role_code_paths: RegistryRoleCodePaths,
    /// Policy group template tags.
    pub policy_tags: &'static [&'static str],
    /// Whether the module is enabled by default.
    pub default_enabled: bool,
    /// Typed settings schema, or `None` when the module has no settings.
    pub settings_schema: Option<RegistrySettingsSchema>,
    /// Settings schema revision.
    pub settings_version: u32,
    /// Module data format revision.
    pub data_version: u32,
    /// Settings/data migration reference.
    pub migration: Option<RegistryMigrationRef>,
    /// Data retention policy on disable.
    pub data_retention: DataRetention,
    /// Shared data declarations.
    pub shared_data: &'static [&'static str],
    /// Driver, helper and installer assets.
    pub assets: &'static [RegistryAssetRef],
    /// OS services.
    pub services: &'static [RegistryServiceRef],
    /// UI surfaces owned by the module.
    pub ui_surfaces: &'static [UiSurface],
    /// Audit event kinds the module may declare.
    pub audit_events: &'static [AuditEventKind],
    /// Lifecycle hooks.
    pub lifecycle_hooks: &'static [LifecycleHook],
    /// Datagram rate cap in datagrams per second; `Some` only on `media.mic`.
    pub max_datagram_rate_per_sec: Option<u32>,
}

/// Explicit compile-time registry declared by an app.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct AppRegistry {
    entries: &'static [ModuleId],
}

impl AppRegistry {
    /// Declares an app registry from an explicit compile-time module list.
    pub const fn new(entries: &'static [ModuleId]) -> Self {
        Self { entries }
    }

    /// Returns the declared module identifiers.
    pub const fn entries(&self) -> &'static [ModuleId] {
        self.entries
    }

    /// Returns `true` when the app explicitly declares `id`.
    pub fn contains(&self, id: ModuleId) -> bool {
        self.entries.contains(&id)
    }
}
