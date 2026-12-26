//! Module manifest schema types (PRD-1 section 7).
//!
//! The shapes here mirror the frozen schema in PRD-1 section 7. Validation
//! rules live in the sibling [`super::validate`] module; this module only
//! defines the contract shared with the registry generator (M0-03) and the
//! seed generator (M0-04).

use std::fmt;

use crate::audit::AuditEventKind;

/// Dot-separated lowercase module identifier, for example `media.mic`.
///
/// Once shipped, an identifier is never reused or renamed.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct ModuleId(String);

impl ModuleId {
    /// Creates a module identifier from a string without validating it.
    pub fn new(value: impl Into<String>) -> Self {
        Self(value.into())
    }

    /// Returns the identifier as a string slice.
    pub fn as_str(&self) -> &str {
        &self.0
    }

    /// Returns `true` when the identifier is dot-separated lowercase ASCII
    /// (`[a-z][a-z0-9-]*` segments, no empty or hyphen-edged segments).
    pub fn is_valid_format(&self) -> bool {
        if self.0.is_empty() {
            return false;
        }
        self.0.split('.').all(|segment| {
            !segment.is_empty()
                && !segment.starts_with('-')
                && !segment.ends_with('-')
                && segment
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
                && segment.as_bytes()[0].is_ascii_lowercase()
        })
    }
}

impl From<&str> for ModuleId {
    fn from(value: &str) -> Self {
        Self(value.to_owned())
    }
}

impl From<String> for ModuleId {
    fn from(value: String) -> Self {
        Self(value)
    }
}

impl fmt::Display for ModuleId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

/// Product grant identifier.
///
/// The only valid value is `ui.branding`, which must match the `grant` field
/// of the product token.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct GrantId(String);

impl GrantId {
    /// The single grant name in the catalog: `ui.branding`.
    pub const UI_BRANDING: &'static str = "ui.branding";

    /// Creates a grant identifier from a string without validating it.
    pub fn new(value: impl Into<String>) -> Self {
        Self(value.into())
    }

    /// Returns the `ui.branding` grant identifier.
    pub fn ui_branding() -> Self {
        Self(Self::UI_BRANDING.to_owned())
    }

    /// Returns the grant identifier as a string slice.
    pub fn as_str(&self) -> &str {
        &self.0
    }

    /// Returns `true` when this is the only frozen grant value.
    pub fn is_valid(&self) -> bool {
        self.0 == Self::UI_BRANDING
    }
}

impl From<&str> for GrantId {
    fn from(value: &str) -> Self {
        Self(value.to_owned())
    }
}

impl fmt::Display for GrantId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

/// Shared data identifier, for example `address-book`, `pairing` or `layout`.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct SharedDataId(String);

impl SharedDataId {
    /// Creates a shared data identifier from a string.
    pub fn new(value: impl Into<String>) -> Self {
        Self(value.into())
    }

    /// Returns the identifier as a string slice.
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl From<&str> for SharedDataId {
    fn from(value: &str) -> Self {
        Self(value.to_owned())
    }
}

impl fmt::Display for SharedDataId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

/// Module package version in `MAJOR.MINOR.PATCH` form, separate from the wire
/// version.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct SemVer(String);

impl SemVer {
    /// Creates a semantic version from a string without validating it.
    pub fn new(value: impl Into<String>) -> Self {
        Self(value.into())
    }

    /// Returns the version as a string slice.
    pub fn as_str(&self) -> &str {
        &self.0
    }

    /// Returns `true` for strict `MAJOR.MINOR.PATCH` numeric triplets.
    pub fn is_valid(&self) -> bool {
        let mut parts = self.0.split('.');
        let (Some(major), Some(minor), Some(patch), None) =
            (parts.next(), parts.next(), parts.next(), parts.next())
        else {
            return false;
        };
        [major, minor, patch].into_iter().all(|part| {
            !part.is_empty()
                && part.bytes().all(|b| b.is_ascii_digit())
                && (part == "0" || !part.starts_with('0'))
        })
    }
}

impl From<&str> for SemVer {
    fn from(value: &str) -> Self {
        Self(value.to_owned())
    }
}

impl fmt::Display for SemVer {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

/// Deployment platform.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum Platform {
    /// Windows host or controller.
    Windows,
    /// macOS host or controller.
    Macos,
    /// Linux host or controller.
    Linux,
    /// Android host, controller or local UI.
    Android,
    /// iOS host, controller or local UI.
    Ios,
    /// Web console or web controller.
    Web,
    /// Server-side relay or server module.
    Server,
}

impl Platform {
    /// All platforms in frozen schema order.
    pub const ALL: [Platform; 7] = [
        Platform::Windows,
        Platform::Macos,
        Platform::Linux,
        Platform::Android,
        Platform::Ios,
        Platform::Web,
        Platform::Server,
    ];

    /// Returns the lowercase token used in inventory and manifest prose.
    pub const fn as_str(self) -> &'static str {
        match self {
            Platform::Windows => "Windows",
            Platform::Macos => "Macos",
            Platform::Linux => "Linux",
            Platform::Android => "Android",
            Platform::Ios => "Ios",
            Platform::Web => "Web",
            Platform::Server => "Server",
        }
    }
}

/// Deployment role within a profile or session.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum Role {
    /// Host side that owns resources.
    Host,
    /// Controller side that requests modules.
    Controller,
    /// Relay role.
    Relay,
    /// Headless agent role.
    Agent,
    /// Local-only UI/OS integration.
    Local,
    /// Server role.
    Server,
}

impl Role {
    /// All roles in frozen schema order.
    pub const ALL: [Role; 6] = [
        Role::Host,
        Role::Controller,
        Role::Relay,
        Role::Agent,
        Role::Local,
        Role::Server,
    ];

    /// Position in the frozen `Role` order.
    pub const fn index(self) -> usize {
        match self {
            Role::Host => 0,
            Role::Controller => 1,
            Role::Relay => 2,
            Role::Agent => 3,
            Role::Local => 4,
            Role::Server => 5,
        }
    }

    /// Returns the lowercase key used for role-keyed manifest fields.
    pub const fn key(self) -> &'static str {
        match self {
            Role::Host => "host",
            Role::Controller => "controller",
            Role::Relay => "relay",
            Role::Agent => "agent",
            Role::Local => "local",
            Role::Server => "server",
        }
    }
}

/// OS permission or capability declared by a module.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum Permission {
    /// Microphone access.
    Microphone,
    /// Camera access.
    Camera,
    /// Accessibility API access.
    Accessibility,
    /// Screen capture permission.
    ScreenCapture,
    /// Synthetic input injection permission.
    InputInjection,
    /// Driver installation permission.
    DriverInstall,
    /// Login item or service autostart.
    Autostart,
    /// File system access.
    FileAccess,
    /// Incoming network socket permission.
    NetworkListen,
}

impl Permission {
    /// All permissions in frozen schema order.
    pub const ALL: [Permission; 9] = [
        Permission::Microphone,
        Permission::Camera,
        Permission::Accessibility,
        Permission::ScreenCapture,
        Permission::InputInjection,
        Permission::DriverInstall,
        Permission::Autostart,
        Permission::FileAccess,
        Permission::NetworkListen,
    ];
}

/// Session mode allowed for a module.
///
/// The declaration order matches the existing code order and is not the wire
/// encoding; PRD-2 section 8 owns the wire values.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum SessionMode {
    /// Desktop session.
    Desktop,
    /// Terminal standalone session.
    Terminal,
    /// Application session.
    Application,
    /// View-only session.
    ViewOnly,
    /// Display extension session.
    Extension,
    /// Device action session.
    DeviceAction,
    /// Standalone envelope-module session without a desktop session.
    ModuleStandalone,
}

impl SessionMode {
    /// All session modes in frozen schema order.
    pub const ALL: [SessionMode; 7] = [
        SessionMode::Desktop,
        SessionMode::Terminal,
        SessionMode::Application,
        SessionMode::ViewOnly,
        SessionMode::Extension,
        SessionMode::DeviceAction,
        SessionMode::ModuleStandalone,
    ];
}

/// Meaning of `read_only` constraints for a module.
///
/// Discriminants match the PRD-3 wire encoding (`0=OutputOnly`,
/// `1=DownloadOnly`, `2=InjectBlocked`, `3=ViewOnly`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum ReadOnlyKind {
    /// Output only; input is blocked.
    OutputOnly = 0,
    /// Download only; upload is blocked.
    DownloadOnly = 1,
    /// Host injection is blocked.
    InjectBlocked = 2,
    /// View only; control is blocked.
    ViewOnly = 3,
}

impl ReadOnlyKind {
    /// Returns the PRD-3 numeric encoding.
    pub const fn as_u8(self) -> u8 {
        self as u8
    }

    /// Decodes the PRD-3 numeric encoding.
    pub const fn from_u8(value: u8) -> Option<Self> {
        match value {
            0 => Some(ReadOnlyKind::OutputOnly),
            1 => Some(ReadOnlyKind::DownloadOnly),
            2 => Some(ReadOnlyKind::InjectBlocked),
            3 => Some(ReadOnlyKind::ViewOnly),
            _ => None,
        }
    }
}

/// Broad module classification from the 61-module catalog.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum ModuleKind {
    /// Core module.
    Core,
    /// Shared dependency module.
    Shared,
    /// Optional module.
    Optional,
    /// Platform integration module.
    Platform,
    /// Server module.
    Server,
}

/// Multi-controller resource sharing rule.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum Sharing {
    /// One controller at a time.
    Exclusive,
    /// Multiple controllers may share.
    Shared,
    /// Per-controller sharing.
    PerController,
}

/// Runtime dependency condition vocabulary.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum RuntimePath {
    /// USB device path is present.
    UsbDevicePath,
    /// Direct path is available.
    DirectPath,
    /// Relay path is available.
    RelayPath,
    /// Local network path is available.
    LocalNetwork,
}

/// Protocol lane.
///
/// The schema deliberately has no `File` lane: PRD-1/PRD-2 G6 forbid a file
/// lane declaration, so the closed set is `Control | Bulk`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum Lane {
    /// Control lane.
    Control,
    /// Bulk data lane.
    Bulk,
}

/// Queue overflow policy.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum DropPolicy {
    /// Never drop; overflow fails the subsession for `Never` modules.
    Never,
    /// Coalesce the latest frame using `coalesce_key`.
    CoalesceLatest,
    /// Drop the oldest frame.
    DropOldest,
}

/// Asset kind referenced by a module.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum AssetKind {
    /// Kernel or OS driver.
    Driver,
    /// Helper binary.
    Helper,
    /// Installer program.
    Installer,
}

/// OS service kind referenced by a module.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum ServiceKind {
    /// Accessibility service.
    Accessibility,
    /// Foreground service.
    Foreground,
    /// Broadcast extension.
    Broadcast,
    /// System service.
    SystemService,
}

/// Data retention policy when a module is disabled.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum DataRetention {
    /// Keep data when the module is disabled.
    KeepOnDisable,
    /// Delete data when the module is disabled.
    DeleteOnDisable,
    /// Keep data for the given number of days.
    KeepDays(u32),
}

/// UI surface owned by a module.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum UiSurface {
    /// Menu surface.
    Menu,
    /// Toolbar surface.
    Toolbar,
    /// Settings surface.
    Settings,
    /// Session tab surface.
    SessionTab,
}

/// Module lifecycle hook.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum LifecycleHook {
    /// Module enabled.
    OnEnable,
    /// Module disabled.
    OnDisable,
    /// Policy denied.
    OnPolicyDeny,
    /// Product entitlement expired.
    OnEntitlementExpire,
}

/// Type of a setting declared in [`SettingsSchema`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SettingKind {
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
    Enum(Vec<String>),
}

/// One key in a settings schema.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SettingKey {
    /// Configuration key name.
    pub key: String,
    /// Value type and bounds.
    pub kind: SettingKind,
}

/// Typed settings schema for modules that own config keys.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SettingsSchema {
    /// Declared keys.
    pub keys: Vec<SettingKey>,
}

/// Settings or data migration reference.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MigrationRef {
    /// Source version.
    pub from: u32,
    /// Target version; must equal the current version
    /// (`max(settings_version, data_version)`).
    pub to: u32,
    /// Repository-root relative path using `/` separators.
    pub path: String,
}

/// Asset (driver, helper or installer) referenced by a module.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AssetRef {
    /// Asset name in lowercase hyphen form.
    pub name: String,
    /// Asset kind.
    pub kind: AssetKind,
    /// Supported platforms.
    pub platforms: Vec<Platform>,
}

/// OS service referenced by a module.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ServiceRef {
    /// OS service name as-is.
    pub name: String,
    /// Service kind.
    pub kind: ServiceKind,
    /// Supported platforms.
    pub platforms: Vec<Platform>,
}

/// Build condition for a role-scoped dependency.
///
/// Empty lists mean unconditional; if only one list is empty it is interpreted
/// as all (PRD-1 appendix H); `platforms` and `roles` combine with AND.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BuildWhen {
    /// Build platforms condition.
    pub platforms: Vec<Platform>,
    /// Build roles condition.
    pub roles: Vec<Role>,
    /// Role the condition applies to.
    pub for_role: Role,
}

/// Role-scoped dependency declaration.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Dependency {
    /// Target module.
    pub module: ModuleId,
    /// Role of the depending module.
    pub for_role: Role,
    /// Role of the target module.
    pub target_role: Role,
    /// Build condition.
    pub build_when: BuildWhen,
    /// Optional runtime path condition (never used for build closure).
    pub runtime_when: Option<RuntimePath>,
}

/// Role-keyed platform lists.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct RolePlatforms {
    /// Host platforms.
    pub host: Vec<Platform>,
    /// Controller platforms.
    pub controller: Vec<Platform>,
    /// Relay platforms.
    pub relay: Vec<Platform>,
    /// Agent platforms.
    pub agent: Vec<Platform>,
    /// Local platforms.
    pub local: Vec<Platform>,
    /// Server platforms.
    pub server: Vec<Platform>,
}

impl RolePlatforms {
    /// Returns the platform list for `role`.
    pub fn for_role(&self, role: Role) -> &[Platform] {
        match role {
            Role::Host => &self.host,
            Role::Controller => &self.controller,
            Role::Relay => &self.relay,
            Role::Agent => &self.agent,
            Role::Local => &self.local,
            Role::Server => &self.server,
        }
    }

    /// Returns the mutable platform list for `role`.
    pub fn for_role_mut(&mut self, role: Role) -> &mut Vec<Platform> {
        match role {
            Role::Host => &mut self.host,
            Role::Controller => &mut self.controller,
            Role::Relay => &mut self.relay,
            Role::Agent => &mut self.agent,
            Role::Local => &mut self.local,
            Role::Server => &mut self.server,
        }
    }

    /// Returns every platform listed for any role, in `Platform` order.
    pub fn union_sorted(&self) -> Vec<Platform> {
        let mut out = Vec::new();
        for platform in Platform::ALL {
            if Role::ALL
                .iter()
                .any(|role| self.for_role(*role).contains(&platform))
                && !out.contains(&platform)
            {
                out.push(platform);
            }
        }
        out
    }
}

/// Role-keyed code paths.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct RoleCodePaths {
    /// Host code paths.
    pub host: Vec<String>,
    /// Controller code paths.
    pub controller: Vec<String>,
    /// Relay code paths.
    pub relay: Vec<String>,
    /// Agent code paths.
    pub agent: Vec<String>,
    /// Local code paths.
    pub local: Vec<String>,
    /// Server code paths.
    pub server: Vec<String>,
}

impl RoleCodePaths {
    /// Returns the path list for `role`.
    pub fn for_role(&self, role: Role) -> &[String] {
        match role {
            Role::Host => &self.host,
            Role::Controller => &self.controller,
            Role::Relay => &self.relay,
            Role::Agent => &self.agent,
            Role::Local => &self.local,
            Role::Server => &self.server,
        }
    }

    /// Returns the mutable path list for `role`.
    pub fn for_role_mut(&mut self, role: Role) -> &mut Vec<String> {
        match role {
            Role::Host => &mut self.host,
            Role::Controller => &mut self.controller,
            Role::Relay => &mut self.relay,
            Role::Agent => &mut self.agent,
            Role::Local => &mut self.local,
            Role::Server => &mut self.server,
        }
    }
}

/// Permission declaration normalized to one role per item.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PermissionGrant {
    /// Permission being declared.
    pub permission: Permission,
    /// Effective platforms in `Platform` order.
    pub platforms: Vec<Platform>,
    /// Single-role list in the frozen canonical form.
    pub roles: Vec<Role>,
}

/// Protocol advertisement declaration.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ProtocolSpec {
    /// Wire extension identifier from PRD-2 appendix C.
    pub extension_id: u16,
    /// Minimum supported wire version.
    pub wire_min: u16,
    /// Maximum supported wire version.
    pub wire_max: u16,
    /// Minimum acceptable security wire version.
    pub wire_security_floor: u16,
    /// Supported lanes; the schema has no `File` lane.
    pub lanes: Vec<Lane>,
    /// Maximum frame size in bytes; `0` marks existing variants without
    /// envelope framing.
    pub max_frame_bytes: u32,
    /// Per-module queue byte cap; `0` marks no envelope framing.
    pub queue_bytes: u32,
    /// Queue overflow policy.
    pub drop_policy: DropPolicy,
    /// Maximum concurrent subsessions; `0` marks no envelope framing.
    pub max_subsessions: u8,
}

/// Advertised action names indexed by global bit position.
///
/// Positions not accepted by a role are empty strings; positions accepted by a
/// role equal the English action name from PRD-2 appendix I.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AdvertisedActions {
    /// Host-role action names by global bit position.
    pub host: Vec<String>,
    /// Controller-role action names by global bit position.
    pub controller: Vec<String>,
}

/// Shared record field ownership declaration.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SharedField {
    /// Shared record name.
    pub record: String,
    /// Field name.
    pub field: String,
    /// Record version owning the field.
    pub version: u32,
}

/// Complete module manifest (40 fields frozen in PRD-1 section 7).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ModuleManifest {
    /// Manifest schema version; M0 freezes the value to `1`.
    pub schema_version: u32,
    /// Module identifier.
    pub id: ModuleId,
    /// Module package version.
    pub version: SemVer,
    /// Module classification.
    pub kind: ModuleKind,
    /// Role-scoped dependencies.
    pub depends_on: Vec<Dependency>,
    /// Mutually exclusive modules.
    pub conflicts_with: Vec<ModuleId>,
    /// Role-keyed platform support.
    pub platforms: RolePlatforms,
    /// Declared roles.
    pub roles: Vec<Role>,
    /// Optional product grant; `Some(ui.branding)` for `ui.branding` only.
    pub entitlement: Option<GrantId>,
    /// Multi-controller sharing rule.
    pub sharing: Sharing,
    /// Permission declarations in canonical order.
    pub permissions: Vec<PermissionGrant>,
    /// Protocol advertisement declaration for advertised modules.
    pub protocol: Option<ProtocolSpec>,
    /// Preserved extension identifier for tombstone modules.
    pub tombstone_extension_id: Option<u16>,
    /// Owned protocol variant names (inventory cross-check).
    pub protocol_variants: Vec<String>,
    /// Owned Tauri commands (inventory cross-check).
    pub commands: Vec<String>,
    /// Owned config keys (inventory cross-check).
    pub config_keys: Vec<String>,
    /// Owned app action variants.
    pub actions: Vec<String>,
    /// Advertised action names by role and global bit position.
    pub advertised_actions: AdvertisedActions,
    /// Owned notice kinds.
    pub notice_kinds: Vec<String>,
    /// Owned shared record fields.
    pub shared_fields: Vec<SharedField>,
    /// Provisional ownership markers pending boundary resolution.
    pub provisional_declarations: Vec<String>,
    /// Read-only semantics, when the module accepts the `read_only` action.
    pub read_only_semantics: Option<ReadOnlyKind>,
    /// Omission order when the advertisement budget is exceeded.
    pub advertise_priority: u8,
    /// Allowed session modes; an empty list means Desktop only for gated
    /// modules.
    pub session_modes: Vec<SessionMode>,
    /// Coalescing key for `CoalesceLatest` modules.
    pub coalesce_key: Option<String>,
    /// Role-keyed code boundaries.
    pub role_code_paths: RoleCodePaths,
    /// Policy group template tags (reverse mapping from PRD-3 section 9).
    pub policy_tags: Vec<String>,
    /// Whether the module is enabled by default.
    pub default_enabled: bool,
    /// Typed settings schema, or `None` when the module has no settings.
    pub settings_schema: Option<SettingsSchema>,
    /// Settings schema revision.
    pub settings_version: u32,
    /// Module data format revision.
    pub data_version: u32,
    /// Settings/data migration reference.
    pub migration: Option<MigrationRef>,
    /// Data retention policy on disable.
    pub data_retention: DataRetention,
    /// Shared data declarations.
    pub shared_data: Vec<SharedDataId>,
    /// Driver/helper/installer assets.
    pub assets: Vec<AssetRef>,
    /// OS services.
    pub services: Vec<ServiceRef>,
    /// UI surfaces owned by the module.
    pub ui_surfaces: Vec<UiSurface>,
    /// Audit event kinds the module may declare.
    pub audit_events: Vec<AuditEventKind>,
    /// Lifecycle hooks.
    pub lifecycle_hooks: Vec<LifecycleHook>,
    /// Datagram rate cap in datagrams per second; `Some` only on `media.mic`.
    pub max_datagram_rate_per_sec: Option<u32>,
}
