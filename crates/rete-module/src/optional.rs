//! Existing Optional 20 runtime and manifest registration (M2-02).
//!
//! PRD-1 section 7 freezes 20 existing Optional modules. Their manifest seeds
//! (M0-04) and generated bindings (M0-03) already exist; this module owns the
//! M2 completeness contract that joins every existing Optional module to the
//! eleven registration facets named by M2-02:
//!
//! * manifest seed (M0-04), generated binding (M0-03), profile feature gate
//!   (M0-17), runtime enable/disable config mapping, snapshot fixation,
//!   capability advertisement, dependency closure, session mode gate,
//!   frontend lazy route / UI surface, permission and store declarations, and
//!   enable/disable audit event wiring.
//!
//! The table is explicit compile-time data: no dynamic registration or
//! reflection is used. N/A facets always carry a non-empty reason rooted in
//! the module role, platform or manifest fields. Validation returns errors for
//! missing/duplicate/unknown modules or facets and cross-checks each derived
//! facet against the frozen seeds, generated registry, profile seeds and the
//! appendix H closure.

use std::collections::{BTreeMap, BTreeSet};
use std::fmt;

use crate::advertisement::ModuleAdvertiseState;
use crate::assembly::{build_dependency_closure, module_is_session_gated};
use crate::audit::{AuditEventKind, AuditEventValue, classify_audit_event};
use crate::manifest::{ModuleId, ModuleKind, ModuleManifest, Platform, Role, SessionMode};
use crate::profile::{Profile, current_seed};
use crate::registry;

/// Frozen denominator of the 20 existing Optional modules (M2-02 order).
///
/// New-module entry table modules (M3+) and `ui.branding` (M4) are excluded.
pub const EXISTING_OPTIONAL_MODULES: [&str; 20] = [
    "media.audio",
    "media.mic",
    "media.camera",
    "input.gamepad",
    "display.virtual",
    "display.privacy",
    "display.extension",
    "app.remote",
    "session.annotation",
    "clipboard.text-image",
    "clipboard.files",
    "terminal",
    "session.view-only",
    "session.device-action",
    "session.host-mute",
    "session.direct",
    "console.web",
    "console.tv",
    "devices.address-book",
    "system.update",
];

/// One registration facet required for every existing Optional module.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum OptionalFacet {
    /// M0-04 seed manifest registration.
    ManifestSeed,
    /// M0-03 generated Rust/TS/Kotlin/Swift binding registration.
    GeneratedBinding,
    /// M0-17 profile seed feature gate.
    ProfileGate,
    /// Runtime enable/disable toggle mapped to an existing config key.
    RuntimeToggle,
    /// Session snapshot fixation of the module decision.
    Snapshot,
    /// Capability advertisement state (compile/toggle/policy).
    CapabilityAdvertisement,
    /// Appendix H dependency closure participation.
    DependencyClosure,
    /// Session mode gate participation.
    SessionModeGate,
    /// Frontend lazy route or registry-driven UI surface.
    UiSurface,
    /// Permission and store declaration.
    PermissionStore,
    /// Enable/disable audit event wiring.
    AuditEvent,
}

impl OptionalFacet {
    /// All eleven facets in M2-02 table order.
    pub const ALL: [OptionalFacet; 11] = [
        OptionalFacet::ManifestSeed,
        OptionalFacet::GeneratedBinding,
        OptionalFacet::ProfileGate,
        OptionalFacet::RuntimeToggle,
        OptionalFacet::Snapshot,
        OptionalFacet::CapabilityAdvertisement,
        OptionalFacet::DependencyClosure,
        OptionalFacet::SessionModeGate,
        OptionalFacet::UiSurface,
        OptionalFacet::PermissionStore,
        OptionalFacet::AuditEvent,
    ];

    /// Returns the stable lowercase facet name used in tables and checks.
    pub const fn name(self) -> &'static str {
        match self {
            OptionalFacet::ManifestSeed => "manifest_seed",
            OptionalFacet::GeneratedBinding => "generated_binding",
            OptionalFacet::ProfileGate => "profile_gate",
            OptionalFacet::RuntimeToggle => "runtime_toggle",
            OptionalFacet::Snapshot => "snapshot",
            OptionalFacet::CapabilityAdvertisement => "capability_advertisement",
            OptionalFacet::DependencyClosure => "dependency_closure",
            OptionalFacet::SessionModeGate => "session_mode_gate",
            OptionalFacet::UiSurface => "ui_surface",
            OptionalFacet::PermissionStore => "permission_store",
            OptionalFacet::AuditEvent => "audit_event",
        }
    }
}

impl fmt::Display for OptionalFacet {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.name())
    }
}

/// Registration status of one facet: registered with evidence, or N/A with a
/// non-empty reason.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum FacetStatus {
    /// The facet is wired and `detail` names the wiring evidence.
    Registered(String),
    /// The facet does not apply and `detail` states the role/platform reason.
    NotApplicable(String),
}

impl FacetStatus {
    /// Returns the evidence or N/A reason text.
    pub fn detail(&self) -> &str {
        match self {
            FacetStatus::Registered(detail) | FacetStatus::NotApplicable(detail) => detail,
        }
    }

    /// Returns whether the facet is registered (not N/A).
    pub fn is_registered(&self) -> bool {
        matches!(self, FacetStatus::Registered(_))
    }
}

/// One facet row in the registration table.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct OptionalFacetRegistration {
    /// Facet kind.
    pub facet: OptionalFacet,
    /// Registration status and evidence/N/A reason.
    pub status: FacetStatus,
}

/// Registration row for one existing Optional module.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct OptionalRegistration {
    /// Module identifier.
    pub module: String,
    /// All eleven facet rows.
    pub facets: Vec<OptionalFacetRegistration>,
}

impl OptionalRegistration {
    /// Returns the facet row for `facet`, if present.
    pub fn facet(&self, facet: OptionalFacet) -> Option<&OptionalFacetRegistration> {
        self.facets.iter().find(|entry| entry.facet == facet)
    }
}

/// Existing config-key mapping for one module's runtime enable/disable toggle.
///
/// The enable key (when present) is the existing config key that turns the
/// module off. `setting_keys` lists the remaining config keys owned by the
/// module that are settings-only; their union must exactly match the manifest
/// `config_keys` so every existing config key is mapped once and duplicates
/// are rejected.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct RuntimeToggleMapping {
    /// Existing Optional module identifier.
    pub module: &'static str,
    /// Existing config key that toggles runtime enable state.
    pub enable_key: Option<&'static str>,
    /// Boolean config value that means disabled when `enable_key` is set.
    pub disabled_value: Option<bool>,
    /// Other config keys owned by the module that are settings, not toggles.
    pub setting_keys: &'static [&'static str],
    /// Mapping evidence or N/A reason when no toggle key exists.
    pub note: &'static str,
}

impl RuntimeToggleMapping {
    /// Resolves the runtime enabled state from a config-key lookup.
    ///
    /// Modules without a config toggle always report `true` (the manifest
    /// `default_enabled` value for every existing Optional module); their
    /// in-memory runtime toggle remains available to the module manager.
    pub fn enabled_from(&self, lookup: &impl Fn(&str) -> Option<bool>) -> bool {
        match (self.enable_key, self.disabled_value) {
            (Some(key), Some(disabled)) => {
                lookup(key).map(|value| value != disabled).unwrap_or(true)
            }
            _ => true,
        }
    }
}

/// Frozen config-key mapping for all 20 existing Optional modules.
pub const RUNTIME_TOGGLE_MAPPINGS: [RuntimeToggleMapping; 20] = [
    RuntimeToggleMapping {
        module: "media.audio",
        enable_key: Some("play_remote_sound"),
        disabled_value: Some(false),
        setting_keys: &[],
        note: "play_remote_sound=false turns remote audio playback off at runtime",
    },
    RuntimeToggleMapping {
        module: "media.mic",
        enable_key: None,
        disabled_value: None,
        setting_keys: &[],
        note: "no existing config key; runtime state defaults to manifest default_enabled=true and is toggled in memory",
    },
    RuntimeToggleMapping {
        module: "media.camera",
        enable_key: None,
        disabled_value: None,
        setting_keys: &[],
        note: "no existing config key; runtime state defaults to manifest default_enabled=true and is toggled in memory",
    },
    RuntimeToggleMapping {
        module: "input.gamepad",
        enable_key: None,
        disabled_value: None,
        setting_keys: &[],
        note: "no existing config key; runtime state defaults to manifest default_enabled=true and is toggled in memory",
    },
    RuntimeToggleMapping {
        module: "display.virtual",
        enable_key: None,
        disabled_value: None,
        setting_keys: &["virtual_display_gpu"],
        note: "virtual_display_gpu is a GPU preference setting; availability is governed by the DriverInstall platform permission",
    },
    RuntimeToggleMapping {
        module: "display.privacy",
        enable_key: Some("privacy_mode"),
        disabled_value: Some(false),
        setting_keys: &["privacy_on_start", "privacy_saver", "privacy_saver_usb"],
        note: "privacy_mode=false disables the privacy curtain; privacy_on_start and the saver keys are behavior settings",
    },
    RuntimeToggleMapping {
        module: "display.extension",
        enable_key: None,
        disabled_value: None,
        setting_keys: &[],
        note: "no existing config key; runtime state defaults to manifest default_enabled=true and is toggled in memory",
    },
    RuntimeToggleMapping {
        module: "app.remote",
        enable_key: None,
        disabled_value: None,
        setting_keys: &[],
        note: "no existing config key; runtime state defaults to manifest default_enabled=true and is toggled in memory",
    },
    RuntimeToggleMapping {
        module: "session.annotation",
        enable_key: None,
        disabled_value: None,
        setting_keys: &[],
        note: "no existing config key; runtime state defaults to manifest default_enabled=true and is toggled in memory",
    },
    RuntimeToggleMapping {
        module: "clipboard.text-image",
        enable_key: None,
        disabled_value: None,
        setting_keys: &[],
        note: "no existing config key; runtime state defaults to manifest default_enabled=true and is toggled in memory",
    },
    RuntimeToggleMapping {
        module: "clipboard.files",
        enable_key: None,
        disabled_value: None,
        setting_keys: &[],
        note: "no existing config key; runtime state defaults to manifest default_enabled=true and is toggled in memory",
    },
    RuntimeToggleMapping {
        module: "terminal",
        enable_key: Some("remote_terminal"),
        disabled_value: Some(false),
        setting_keys: &["terminal_shell"],
        note: "remote_terminal=false is the host local policy deny (policy_denied per PRD-3 15.1); terminal_shell is the shell setting",
    },
    RuntimeToggleMapping {
        module: "session.view-only",
        enable_key: None,
        disabled_value: None,
        setting_keys: &["host_view_only"],
        note: "host_view_only is a host-local view-only admission lock, not a module enable/disable toggle",
    },
    RuntimeToggleMapping {
        module: "session.device-action",
        enable_key: None,
        disabled_value: None,
        setting_keys: &[],
        note: "no existing config key; runtime state defaults to manifest default_enabled=true and is toggled in memory",
    },
    RuntimeToggleMapping {
        module: "session.host-mute",
        enable_key: None,
        disabled_value: None,
        setting_keys: &[],
        note: "no existing config key; runtime state defaults to manifest default_enabled=true and is toggled in memory",
    },
    RuntimeToggleMapping {
        module: "session.direct",
        enable_key: None,
        disabled_value: None,
        setting_keys: &[],
        note: "no existing config key; runtime state defaults to manifest default_enabled=true and is toggled in memory",
    },
    RuntimeToggleMapping {
        module: "console.web",
        enable_key: None,
        disabled_value: None,
        setting_keys: &[],
        note: "no existing config key; Local/Web module compiled by profile seed and toggled in memory",
    },
    RuntimeToggleMapping {
        module: "console.tv",
        enable_key: None,
        disabled_value: None,
        setting_keys: &[],
        note: "no existing config key; Local/Android module compiled by profile seed and toggled in memory",
    },
    RuntimeToggleMapping {
        module: "devices.address-book",
        enable_key: None,
        disabled_value: None,
        setting_keys: &["device"],
        note: "device is the [[device]] address-book data section, not an enable/disable toggle",
    },
    RuntimeToggleMapping {
        module: "system.update",
        enable_key: None,
        disabled_value: None,
        setting_keys: &["check_updates", "update_channel", "update_proxy"],
        note: "settings only; check_updates gates automatic checks while manual checks remain available",
    },
];

/// Returns the frozen runtime toggle mapping for `module`.
pub fn runtime_toggle_mapping(module: &str) -> Option<&'static RuntimeToggleMapping> {
    RUNTIME_TOGGLE_MAPPINGS
        .iter()
        .find(|mapping| mapping.module == module)
}

/// UI surface registration for one existing Optional module.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct UiSurfaceSpec {
    /// Existing Optional module identifier.
    pub module: &'static str,
    /// Lazy route module id, when the module is in the M0-25 route catalog.
    pub lazy_route: Option<&'static str>,
    /// Wiring evidence or N/A reason.
    pub detail: &'static str,
    /// Whether the module is expected to have a root frontend UI surface.
    pub applicable: bool,
}

/// Frozen UI surface table for all 20 existing Optional modules.
///
/// The M0-25 route denominator is frozen at ten modules, so existing Optional
/// modules outside that denominator use their existing root components or are
/// recorded as N/A with a role/platform reason.
pub const UI_SURFACE_SPECS: [UiSurfaceSpec; 20] = [
    UiSurfaceSpec {
        module: "media.audio",
        lazy_route: None,
        detail: "SettingsView play-remote-sound toggle plus lib/audio.ts and lib/audio-decoder.ts; no M0-25 lazy route",
        applicable: true,
    },
    UiSurfaceSpec {
        module: "media.mic",
        lazy_route: Some("media.mic"),
        detail: "lazy route module-media-mic (entries/media-mic.tsx, lib/mic.ts) and SessionView mic toggle",
        applicable: true,
    },
    UiSurfaceSpec {
        module: "media.camera",
        lazy_route: Some("media.camera"),
        detail: "lazy route module-media-camera (entries/media-camera.tsx, lib/camera.ts) and SessionView camera toggle",
        applicable: true,
    },
    UiSurfaceSpec {
        module: "input.gamepad",
        lazy_route: None,
        detail: "SessionView gamepad toolbar menu using lib/gamepad.ts; no M0-25 lazy route",
        applicable: true,
    },
    UiSurfaceSpec {
        module: "display.virtual",
        lazy_route: None,
        detail: "VirtualDisplayPanel in SessionView and SettingsView GPU row; no M0-25 lazy route",
        applicable: true,
    },
    UiSurfaceSpec {
        module: "display.privacy",
        lazy_route: None,
        detail: "SettingsView PrivacyGroup and SessionView privacy toggle; no M0-25 lazy route",
        applicable: true,
    },
    UiSurfaceSpec {
        module: "display.extension",
        lazy_route: Some("display.extension"),
        detail: "lazy route module-display-extension (entries/display-extension.tsx, ExtensionPositionPicker)",
        applicable: true,
    },
    UiSurfaceSpec {
        module: "app.remote",
        lazy_route: Some("app.remote"),
        detail: "lazy route module-app-remote (ApplicationPanel, ApplicationPicker, ApplicationStatus)",
        applicable: true,
    },
    UiSurfaceSpec {
        module: "session.annotation",
        lazy_route: None,
        detail: "AnnotationToggle and AnnotationPanel in SessionView with lib/annotation.ts; no M0-25 lazy route",
        applicable: true,
    },
    UiSurfaceSpec {
        module: "clipboard.text-image",
        lazy_route: Some("clipboard.text-image"),
        detail: "lazy route module-clipboard-text-image (entries/clipboard-text-image.tsx)",
        applicable: true,
    },
    UiSurfaceSpec {
        module: "clipboard.files",
        lazy_route: Some("clipboard.files"),
        detail: "lazy route module-clipboard-files (entries/clipboard-files.tsx, lib/files.ts)",
        applicable: true,
    },
    UiSurfaceSpec {
        module: "terminal",
        lazy_route: Some("terminal"),
        detail: "lazy route module-terminal (entries/terminal.tsx, TerminalView, LocalTerminals)",
        applicable: true,
    },
    UiSurfaceSpec {
        module: "session.view-only",
        lazy_route: None,
        detail: "SettingsView AccessToggle and SessionView view-only toolbar toggle; no M0-25 lazy route",
        applicable: true,
    },
    UiSurfaceSpec {
        module: "session.device-action",
        lazy_route: None,
        detail: "Host-only DeviceAction session mode; no dedicated root frontend surface (controller/mobile UI is outside the root route catalog)",
        applicable: false,
    },
    UiSurfaceSpec {
        module: "session.host-mute",
        lazy_route: None,
        detail: "SessionView host-mute toolbar toggle; no M0-25 lazy route",
        applicable: true,
    },
    UiSurfaceSpec {
        module: "session.direct",
        lazy_route: None,
        detail: "RouteIndicator in SessionView and PopoutView (components/Route.tsx); no M0-25 lazy route",
        applicable: true,
    },
    UiSurfaceSpec {
        module: "console.web",
        lazy_route: None,
        detail: "Web console shell (WebUnsupported.tsx, lib/backend/web.ts, lib/console.ts); Local/Web module outside the M0-25 root route catalog",
        applicable: true,
    },
    UiSurfaceSpec {
        module: "console.tv",
        lazy_route: None,
        detail: "Android TV native UI (android/app/src/main/java/app/rete/android/ui/tv/TvActivity.kt); Local/Android module outside the root frontend",
        applicable: true,
    },
    UiSurfaceSpec {
        module: "devices.address-book",
        lazy_route: None,
        detail: "DeviceList on HomeView with lib/devices.ts; no M0-25 lazy route",
        applicable: true,
    },
    UiSurfaceSpec {
        module: "system.update",
        lazy_route: None,
        detail: "SettingsView UpdatesPage plus tray menu update items; no M0-25 lazy route",
        applicable: true,
    },
];

/// Returns the frozen UI surface spec for `module`.
pub fn ui_surface_spec(module: &str) -> Option<&'static UiSurfaceSpec> {
    UI_SURFACE_SPECS.iter().find(|spec| spec.module == module)
}

/// Returns the PRD-3 audit event value for a runtime enable/disable toggle.
pub const fn module_toggle_audit_event(enabled: bool) -> AuditEventValue {
    if enabled {
        AuditEventValue::ModuleEnabled
    } else {
        AuditEventValue::ModuleDisabled
    }
}

/// Returns the PRD-1 audit event kind for module enable/disable events.
pub const fn module_toggle_audit_kind() -> AuditEventKind {
    AuditEventKind::Module
}

/// Returns the capability advertisement state for a module.
///
/// Compile inclusion, runtime toggle and policy disable remain three separate
/// inputs; disabled modules stay in the advertisement with all-zero action
/// bits per PRD-2 section 8.
pub const fn advertise_state(
    included: bool,
    runtime_enabled: bool,
    policy_disabled: bool,
) -> ModuleAdvertiseState {
    ModuleAdvertiseState {
        included,
        runtime_enabled,
        policy_disabled,
    }
}

fn find_manifest<'a>(manifests: &'a [ModuleManifest], module: &str) -> Option<&'a ModuleManifest> {
    manifests
        .iter()
        .find(|manifest| manifest.id.as_str() == module)
}

fn manifest_seed_facet(manifest: Option<&ModuleManifest>) -> FacetStatus {
    match manifest {
        Some(manifest) if manifest.kind == ModuleKind::Optional => {
            let roles = manifest
                .roles
                .iter()
                .map(|role| role.key())
                .collect::<Vec<_>>()
                .join(",");
            let platforms = manifest
                .platforms
                .host
                .iter()
                .chain(manifest.platforms.controller.iter())
                .chain(manifest.platforms.local.iter())
                .map(|platform| platform.as_str())
                .collect::<Vec<_>>()
                .join(",");
            FacetStatus::Registered(format!(
                "M0-04 seed manifest: kind Optional; roles=[{roles}]; host/controller/local platforms=[{platforms}]"
            ))
        }
        Some(manifest) => FacetStatus::NotApplicable(format!(
            "seed manifest kind is {:?}, not Optional",
            manifest.kind
        )),
        None => FacetStatus::NotApplicable("seed manifest missing from M0-04 corpus".to_owned()),
    }
}

fn generated_binding_facet(module: &str) -> FacetStatus {
    match crate::registry::ModuleId::parse(module).and_then(registry::entry) {
        Some(entry) if entry.id.as_str() == module => FacetStatus::Registered(format!(
            "M0-03 generated Rust/TS/Kotlin/Swift binding: kind {:?}; {} config keys",
            entry.kind,
            entry.config_keys.len()
        )),
        _ => FacetStatus::NotApplicable("generated registry binding missing".to_owned()),
    }
}

fn profile_gate_facet(manifests: &[ModuleManifest], module: &str) -> FacetStatus {
    let mut included = Vec::new();
    for profile in Profile::ALL {
        if let Ok(units) = current_seed(manifests, profile, &Platform::ALL) {
            if units.iter().any(|unit| unit.module.as_str() == module) {
                included.push(profile.as_str());
            }
        }
    }
    if included.is_empty() {
        FacetStatus::NotApplicable("no current-stage profile seed includes this module".to_owned())
    } else {
        FacetStatus::Registered(format!(
            "M0-17 profile seed gate includes the module in profiles [{}]; existing Optional modules stay in seeded profiles and only the M0-20 pilot test builds exclude terminal/media.mic",
            included.join(",")
        ))
    }
}

fn runtime_toggle_facet(module: &str) -> FacetStatus {
    match runtime_toggle_mapping(module) {
        Some(mapping) => match (mapping.enable_key, mapping.disabled_value) {
            (Some(key), Some(disabled)) => FacetStatus::Registered(format!(
                "existing config key {key} toggles enabled state (disabled when bool == {disabled}); settings-only keys: [{}]",
                mapping.setting_keys.join(",")
            )),
            _ => FacetStatus::NotApplicable(format!(
                "no enable/disable config key; settings-only keys: [{}]; {}",
                mapping.setting_keys.join(","),
                mapping.note
            )),
        },
        None => FacetStatus::NotApplicable("no runtime toggle mapping registered".to_owned()),
    }
}

fn snapshot_facet(manifest: Option<&ModuleManifest>) -> FacetStatus {
    match manifest {
        Some(manifest)
            if manifest.roles.contains(&Role::Host)
                || manifest.roles.contains(&Role::Controller) =>
        {
            FacetStatus::Registered(
                "session snapshot fixed through Gate::module_decision / SnapshotSupervisor; local disable yields disabled_local and terminates only the module subsession"
                    .to_owned(),
            )
        }
        Some(_) => FacetStatus::NotApplicable(
            "Local-role module; no remote session module subsession to snapshot".to_owned(),
        ),
        None => FacetStatus::NotApplicable("no seed manifest for snapshot wiring".to_owned()),
    }
}

fn capability_facet(manifest: Option<&ModuleManifest>) -> FacetStatus {
    match manifest {
        Some(manifest) => match (&manifest.protocol, manifest.tombstone_extension_id) {
            (Some(protocol), _) => FacetStatus::Registered(format!(
                "advertised extension_id {}; disabled runtime toggle or policy deny produces all-zero action bits and remains advertised",
                protocol.extension_id
            )),
            (None, Some(extension_id)) => FacetStatus::NotApplicable(format!(
                "non-advertised tombstone extension_id {extension_id}; omitted from capability advertisement (PRD-2 appendix C)"
            )),
            (None, None) => {
                FacetStatus::NotApplicable("non-advertised module without extension id".to_owned())
            }
        },
        None => FacetStatus::NotApplicable("no seed manifest for capability state".to_owned()),
    }
}

fn dependency_closure_facet(manifest: Option<&ModuleManifest>) -> FacetStatus {
    match manifest {
        Some(manifest) => FacetStatus::Registered(format!(
            "appendix H dependency closure root for roles [{}]; {} declared role-scoped edge(s)",
            manifest
                .roles
                .iter()
                .map(|role| role.key())
                .collect::<Vec<_>>()
                .join(","),
            manifest.depends_on.len()
        )),
        None => FacetStatus::NotApplicable("no seed manifest for dependency closure".to_owned()),
    }
}

fn session_mode_facet(manifest: Option<&ModuleManifest>) -> FacetStatus {
    match manifest {
        Some(manifest) if module_is_session_gated(manifest) => {
            let modes = if manifest.session_modes.is_empty() {
                "Desktop only (empty list)".to_owned()
            } else {
                manifest
                    .session_modes
                    .iter()
                    .map(|mode| format!("{mode:?}"))
                    .collect::<Vec<_>>()
                    .join(",")
            };
            FacetStatus::Registered(format!(
                "Optional Host/Controller session mode gate; declared modes: {modes}"
            ))
        }
        Some(_) => FacetStatus::NotApplicable(
            "Local/Agent-only Optional module outside the Host/Controller session mode gate (PRD-1 section 7)"
                .to_owned(),
        ),
        None => FacetStatus::NotApplicable("no seed manifest for session mode gate".to_owned()),
    }
}

fn ui_surface_facet(module: &str) -> FacetStatus {
    match ui_surface_spec(module) {
        Some(spec) if spec.applicable => {
            let route = spec
                .lazy_route
                .map(|route| format!("lazy_route={route}; "))
                .unwrap_or_default();
            FacetStatus::Registered(format!("{route}{}", spec.detail))
        }
        Some(spec) => FacetStatus::NotApplicable(spec.detail.to_owned()),
        None => FacetStatus::NotApplicable("no UI surface spec registered".to_owned()),
    }
}

fn permission_facet(manifest: Option<&ModuleManifest>) -> FacetStatus {
    match manifest {
        Some(manifest) if !manifest.permissions.is_empty() => {
            let mut names: Vec<String> = manifest
                .permissions
                .iter()
                .map(|grant| format!("{:?}", grant.permission))
                .collect();
            names.sort();
            names.dedup();
            FacetStatus::Registered(format!(
                "declared OS permissions [{}] with role/platform cells; store declarations compared by the M0-17 store-permission gate",
                names.join(",")
            ))
        }
        Some(_) => {
            FacetStatus::NotApplicable("no OS permission declared in the manifest seed".to_owned())
        }
        None => {
            FacetStatus::NotApplicable("no seed manifest for permission declaration".to_owned())
        }
    }
}

fn audit_facet(module: &str) -> FacetStatus {
    let enabled = module_toggle_audit_event(true);
    let disabled = module_toggle_audit_event(false);
    match (
        classify_audit_event(enabled, None, Some(&ModuleId::new(module))),
        classify_audit_event(disabled, None, Some(&ModuleId::new(module))),
    ) {
        (Ok(on), Ok(off))
            if on.kind() == Some(AuditEventKind::Module)
                && off.kind() == Some(AuditEventKind::Module) =>
        {
            FacetStatus::Registered(format!(
                "enable/disable audit events {} and {} map to AuditEventKind::Module and are recorded by the M1 local audit store",
                enabled.as_u8(),
                disabled.as_u8()
            ))
        }
        _ => FacetStatus::NotApplicable(
            "audit event mapping does not classify to AuditEventKind::Module".to_owned(),
        ),
    }
}

/// Builds the full registration table for the 20 existing Optional modules.
///
/// The table is deterministic compile-time data derived from the frozen seed
/// manifests, generated registry and frozen mapping tables. Missing seed
/// manifests still produce a row with N/A details so validation can report the
/// exact missing module/facet instead of silently shrinking the denominator.
pub fn existing_optional_registrations(manifests: &[ModuleManifest]) -> Vec<OptionalRegistration> {
    EXISTING_OPTIONAL_MODULES
        .iter()
        .map(|module| {
            let manifest = find_manifest(manifests, module);
            let facets = vec![
                OptionalFacetRegistration {
                    facet: OptionalFacet::ManifestSeed,
                    status: manifest_seed_facet(manifest),
                },
                OptionalFacetRegistration {
                    facet: OptionalFacet::GeneratedBinding,
                    status: generated_binding_facet(module),
                },
                OptionalFacetRegistration {
                    facet: OptionalFacet::ProfileGate,
                    status: profile_gate_facet(manifests, module),
                },
                OptionalFacetRegistration {
                    facet: OptionalFacet::RuntimeToggle,
                    status: runtime_toggle_facet(module),
                },
                OptionalFacetRegistration {
                    facet: OptionalFacet::Snapshot,
                    status: snapshot_facet(manifest),
                },
                OptionalFacetRegistration {
                    facet: OptionalFacet::CapabilityAdvertisement,
                    status: capability_facet(manifest),
                },
                OptionalFacetRegistration {
                    facet: OptionalFacet::DependencyClosure,
                    status: dependency_closure_facet(manifest),
                },
                OptionalFacetRegistration {
                    facet: OptionalFacet::SessionModeGate,
                    status: session_mode_facet(manifest),
                },
                OptionalFacetRegistration {
                    facet: OptionalFacet::UiSurface,
                    status: ui_surface_facet(module),
                },
                OptionalFacetRegistration {
                    facet: OptionalFacet::PermissionStore,
                    status: permission_facet(manifest),
                },
                OptionalFacetRegistration {
                    facet: OptionalFacet::AuditEvent,
                    status: audit_facet(module),
                },
            ];
            OptionalRegistration {
                module: module.to_string(),
                facets,
            }
        })
        .collect()
}

/// One completeness or consistency error in the existing Optional table.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum OptionalRegistrationError {
    /// Denominator entry has no registration row.
    MissingModule(String),
    /// Module has more than one registration row.
    DuplicateModule(String),
    /// Registration row names a module outside the frozen denominator.
    UnknownModule(String),
    /// A required facet row is absent.
    MissingFacet {
        /// Module id.
        module: String,
        /// Missing facet.
        facet: OptionalFacet,
    },
    /// A facet appears more than once for a module.
    DuplicateFacet {
        /// Module id.
        module: String,
        /// Duplicate facet.
        facet: OptionalFacet,
    },
    /// Registered/N/A detail text is empty.
    EmptyFacetDetail {
        /// Module id.
        module: String,
        /// Facet with empty detail.
        facet: OptionalFacet,
    },
    /// Seed manifest missing for a denominator module.
    MissingSeedManifest(String),
    /// More than one seed manifest matched a denominator module.
    DuplicateSeedManifest(String),
    /// Seed manifest is not Optional.
    SeedKindMismatch {
        /// Module id.
        module: String,
        /// Found kind.
        kind: ModuleKind,
    },
    /// Generated binding missing for a denominator module.
    MissingGeneratedBinding(String),
    /// Generated binding field differs from the seed manifest.
    GeneratedBindingMismatch {
        /// Module id.
        module: String,
        /// Mismatched field.
        detail: String,
    },
    /// Profile seed gate does not include a denominator module.
    ProfileGateMissing(String),
    /// Runtime toggle config-key mapping differs from manifest config_keys.
    RuntimeToggleConfigMismatch {
        /// Module id.
        module: String,
        /// Mismatch detail.
        detail: String,
    },
    /// Snapshot facet applicability differs from role-based expectation.
    SnapshotStatusMismatch(String),
    /// Capability advertisement facet differs from manifest protocol/tombstone.
    CapabilityStatusMismatch(String),
    /// Appendix H dependency closure could not be built.
    DependencyClosureError {
        /// Module id.
        module: String,
        /// Role under test.
        role: Role,
        /// Closure error detail.
        detail: String,
    },
    /// Session mode gate facet differs from Host/Controller Optional rule.
    SessionModeGateMismatch(String),
    /// UI surface spec missing or mismatched.
    UiSurfaceMismatch(String),
    /// Permission/store facet differs from declared permissions.
    PermissionStoreMismatch(String),
    /// Audit event facet differs from module enable/disable mapping.
    AuditEventMismatch(String),
}

impl fmt::Display for OptionalRegistrationError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            OptionalRegistrationError::MissingModule(module) => {
                write!(
                    f,
                    "missing registration for existing Optional module {module}"
                )
            }
            OptionalRegistrationError::DuplicateModule(module) => {
                write!(
                    f,
                    "duplicate registration for existing Optional module {module}"
                )
            }
            OptionalRegistrationError::UnknownModule(module) => {
                write!(f, "registration for non-denominator module {module}")
            }
            OptionalRegistrationError::MissingFacet { module, facet } => {
                write!(f, "module {module} is missing facet {facet}")
            }
            OptionalRegistrationError::DuplicateFacet { module, facet } => {
                write!(f, "module {module} duplicates facet {facet}")
            }
            OptionalRegistrationError::EmptyFacetDetail { module, facet } => {
                write!(f, "module {module} facet {facet} has empty detail")
            }
            OptionalRegistrationError::MissingSeedManifest(module) => {
                write!(f, "module {module} has no seed manifest")
            }
            OptionalRegistrationError::DuplicateSeedManifest(module) => {
                write!(f, "module {module} has duplicate seed manifests")
            }
            OptionalRegistrationError::SeedKindMismatch { module, kind } => {
                write!(
                    f,
                    "module {module} seed kind is {kind:?}, expected Optional"
                )
            }
            OptionalRegistrationError::MissingGeneratedBinding(module) => {
                write!(f, "module {module} has no generated registry binding")
            }
            OptionalRegistrationError::GeneratedBindingMismatch { module, detail } => {
                write!(f, "module {module} generated binding mismatch: {detail}")
            }
            OptionalRegistrationError::ProfileGateMissing(module) => {
                write!(
                    f,
                    "module {module} is absent from the full profile seed gate"
                )
            }
            OptionalRegistrationError::RuntimeToggleConfigMismatch { module, detail } => {
                write!(
                    f,
                    "module {module} runtime toggle config mapping mismatch: {detail}"
                )
            }
            OptionalRegistrationError::SnapshotStatusMismatch(module) => {
                write!(f, "module {module} snapshot facet applicability mismatch")
            }
            OptionalRegistrationError::CapabilityStatusMismatch(module) => {
                write!(f, "module {module} capability advertisement facet mismatch")
            }
            OptionalRegistrationError::DependencyClosureError {
                module,
                role,
                detail,
            } => write!(
                f,
                "module {module} dependency closure failed for role {}: {detail}",
                role.key()
            ),
            OptionalRegistrationError::SessionModeGateMismatch(module) => {
                write!(f, "module {module} session mode gate facet mismatch")
            }
            OptionalRegistrationError::UiSurfaceMismatch(module) => {
                write!(f, "module {module} UI surface facet mismatch")
            }
            OptionalRegistrationError::PermissionStoreMismatch(module) => {
                write!(f, "module {module} permission/store facet mismatch")
            }
            OptionalRegistrationError::AuditEventMismatch(module) => {
                write!(f, "module {module} audit event facet mismatch")
            }
        }
    }
}

impl std::error::Error for OptionalRegistrationError {}

/// Successful completeness summary.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct OptionalCompleteness {
    /// Registered existing Optional module count.
    pub modules: usize,
    /// Total facet rows checked.
    pub facets: usize,
}

fn facet_error<'a>(
    errors: &mut Vec<OptionalRegistrationError>,
    registration: &'a OptionalRegistration,
    facet: OptionalFacet,
    expected_registered: bool,
) -> Option<&'a FacetStatus> {
    let entries: Vec<&OptionalFacetRegistration> = registration
        .facets
        .iter()
        .filter(|entry| entry.facet == facet)
        .collect();
    if entries.len() != 1 {
        return entries.first().map(|entry| &entry.status);
    }
    let status = &entries[0].status;
    if status.detail().trim().is_empty() {
        errors.push(OptionalRegistrationError::EmptyFacetDetail {
            module: registration.module.clone(),
            facet,
        });
    }
    if status.is_registered() != expected_registered {
        errors.push(match facet {
            OptionalFacet::Snapshot => {
                OptionalRegistrationError::SnapshotStatusMismatch(registration.module.clone())
            }
            OptionalFacet::CapabilityAdvertisement => {
                OptionalRegistrationError::CapabilityStatusMismatch(registration.module.clone())
            }
            OptionalFacet::SessionModeGate => {
                OptionalRegistrationError::SessionModeGateMismatch(registration.module.clone())
            }
            OptionalFacet::UiSurface => {
                OptionalRegistrationError::UiSurfaceMismatch(registration.module.clone())
            }
            OptionalFacet::PermissionStore => {
                OptionalRegistrationError::PermissionStoreMismatch(registration.module.clone())
            }
            OptionalFacet::AuditEvent => {
                OptionalRegistrationError::AuditEventMismatch(registration.module.clone())
            }
            OptionalFacet::RuntimeToggle => {
                OptionalRegistrationError::RuntimeToggleConfigMismatch {
                    module: registration.module.clone(),
                    detail: "expected applicability differs".to_owned(),
                }
            }
            _ => OptionalRegistrationError::MissingFacet {
                module: registration.module.clone(),
                facet,
            },
        });
    }
    Some(status)
}

/// Validates the existing Optional registration table for all 20 modules.
///
/// Checks bidirectional module set diff and duplicate rows, all eleven facets
/// per module, the manifest/generated-binding/config-key/toggle/profile/closure/
/// capability/session-mode/permission/audit invariants. The UI surface table is
/// checked for a non-empty entry per module; filesystem evidence is checked by
/// the repository checker script.
pub fn validate_optional_registrations(
    registrations: &[OptionalRegistration],
    manifests: &[ModuleManifest],
) -> Result<OptionalCompleteness, Vec<OptionalRegistrationError>> {
    let mut errors = Vec::new();
    let denominator: BTreeSet<&str> = EXISTING_OPTIONAL_MODULES.into_iter().collect();
    if denominator.len() != EXISTING_OPTIONAL_MODULES.len() {
        errors.push(OptionalRegistrationError::DuplicateModule(
            "denominator".to_owned(),
        ));
    }

    let mut counts: BTreeMap<&str, usize> = BTreeMap::new();
    for registration in registrations {
        let module = registration.module.as_str();
        *counts.entry(module).or_default() += 1;
        if !denominator.contains(module) {
            errors.push(OptionalRegistrationError::UnknownModule(
                registration.module.clone(),
            ));
        }
    }
    for module in EXISTING_OPTIONAL_MODULES {
        match counts.get(module).copied().unwrap_or(0) {
            0 => errors.push(OptionalRegistrationError::MissingModule(module.to_owned())),
            1 => {}
            _ => errors.push(OptionalRegistrationError::DuplicateModule(
                module.to_owned(),
            )),
        }
    }

    // Manifest denominator: exactly one Optional seed per module, no duplicate.
    let mut manifest_counts: BTreeMap<&str, usize> = BTreeMap::new();
    for manifest in manifests {
        *manifest_counts.entry(manifest.id.as_str()).or_default() += 1;
    }

    let full_units = current_seed(manifests, Profile::Full, &Platform::ALL).ok();

    for registration in registrations {
        let module = registration.module.as_str();
        if !denominator.contains(module) {
            continue;
        }

        let facet_counts: BTreeMap<OptionalFacet, usize> =
            registration
                .facets
                .iter()
                .fold(BTreeMap::new(), |mut map, entry| {
                    *map.entry(entry.facet).or_default() += 1;
                    map
                });
        for facet in OptionalFacet::ALL {
            match facet_counts.get(&facet).copied().unwrap_or(0) {
                0 => errors.push(OptionalRegistrationError::MissingFacet {
                    module: registration.module.clone(),
                    facet,
                }),
                1 => {}
                _ => errors.push(OptionalRegistrationError::DuplicateFacet {
                    module: registration.module.clone(),
                    facet,
                }),
            }
        }
        for entry in &registration.facets {
            if entry.status.detail().trim().is_empty() {
                if !matches!(
                    (entry.facet, facet_counts.get(&entry.facet)),
                    (_, Some(count)) if *count > 1
                ) {
                    errors.push(OptionalRegistrationError::EmptyFacetDetail {
                        module: registration.module.clone(),
                        facet: entry.facet,
                    });
                }
            }
        }
        if facet_counts
            .iter()
            .any(|(facet, count)| *count > 1 || (!OptionalFacet::ALL.contains(facet) && *count > 0))
        {
            continue;
        }
        if facet_counts.len() != OptionalFacet::ALL.len() {
            continue;
        }

        let manifest = match manifest_counts.get(module).copied().unwrap_or(0) {
            0 => {
                errors.push(OptionalRegistrationError::MissingSeedManifest(
                    module.to_owned(),
                ));
                None
            }
            1 => find_manifest(manifests, module),
            _ => {
                errors.push(OptionalRegistrationError::DuplicateSeedManifest(
                    module.to_owned(),
                ));
                find_manifest(manifests, module)
            }
        };
        let Some(manifest) = manifest else {
            continue;
        };
        if manifest.kind != ModuleKind::Optional {
            errors.push(OptionalRegistrationError::SeedKindMismatch {
                module: module.to_owned(),
                kind: manifest.kind,
            });
        }

        // Manifest seed facet must be Registered for Optional seeds.
        facet_error(&mut errors, registration, OptionalFacet::ManifestSeed, true);

        // Generated binding cross-check.
        match crate::registry::ModuleId::parse(module).and_then(registry::entry) {
            None => errors.push(OptionalRegistrationError::MissingGeneratedBinding(
                module.to_owned(),
            )),
            Some(entry) => {
                let mut mismatch = |detail: String| {
                    errors.push(OptionalRegistrationError::GeneratedBindingMismatch {
                        module: module.to_owned(),
                        detail,
                    });
                };
                if entry.id.as_str() != manifest.id.as_str() {
                    mismatch(format!(
                        "id {:?} != {:?}",
                        entry.id.as_str(),
                        manifest.id.as_str()
                    ));
                }
                if entry.kind != manifest.kind {
                    mismatch(format!("kind {:?} != {:?}", entry.kind, manifest.kind));
                }
                if entry.roles != manifest.roles.as_slice() {
                    mismatch("roles differ".to_owned());
                }
                let config_keys: Vec<&str> = entry.config_keys.to_vec();
                let seed_keys: Vec<&str> =
                    manifest.config_keys.iter().map(String::as_str).collect();
                if config_keys != seed_keys {
                    mismatch(format!("config_keys {config_keys:?} != {seed_keys:?}"));
                }
                if entry.session_modes != manifest.session_modes.as_slice() {
                    mismatch("session_modes differ".to_owned());
                }
                let protocol_match = match (&entry.protocol, &manifest.protocol) {
                    (None, None) => true,
                    (Some(a), Some(b)) => a.extension_id == b.extension_id,
                    _ => false,
                };
                if !protocol_match {
                    mismatch("protocol extension_id differs".to_owned());
                }
                if entry.permissions.len() != manifest.permissions.len() {
                    mismatch("permission count differs".to_owned());
                }
                if entry.ui_surfaces != manifest.ui_surfaces.as_slice() {
                    mismatch("ui_surfaces differ".to_owned());
                }
                if entry.audit_events != manifest.audit_events.as_slice() {
                    mismatch("audit_events differ".to_owned());
                }
                if entry.lifecycle_hooks != manifest.lifecycle_hooks.as_slice() {
                    mismatch("lifecycle_hooks differ".to_owned());
                }
            }
        }
        facet_error(
            &mut errors,
            registration,
            OptionalFacet::GeneratedBinding,
            true,
        );

        // Profile gate: every existing Optional must be in the full profile seed.
        let in_full = full_units
            .as_ref()
            .is_some_and(|units| units.iter().any(|unit| unit.module.as_str() == module));
        if !in_full {
            errors.push(OptionalRegistrationError::ProfileGateMissing(
                module.to_owned(),
            ));
        }
        facet_error(&mut errors, registration, OptionalFacet::ProfileGate, true);

        // Runtime toggle config-key mapping: exact partition of seed config_keys.
        match runtime_toggle_mapping(module) {
            None => errors.push(OptionalRegistrationError::RuntimeToggleConfigMismatch {
                module: module.to_owned(),
                detail: "missing mapping row".to_owned(),
            }),
            Some(mapping) => {
                let mut mapped: Vec<&str> = mapping.setting_keys.to_vec();
                if let Some(key) = mapping.enable_key {
                    mapped.push(key);
                }
                let mut sorted = mapped.clone();
                sorted.sort_unstable();
                let unique: BTreeSet<&str> = sorted.iter().copied().collect();
                if unique.len() != mapped.len() {
                    errors.push(OptionalRegistrationError::RuntimeToggleConfigMismatch {
                        module: module.to_owned(),
                        detail: format!("duplicate mapped config keys {mapped:?}"),
                    });
                }
                if mapping.enable_key.is_some() != mapping.disabled_value.is_some() {
                    errors.push(OptionalRegistrationError::RuntimeToggleConfigMismatch {
                        module: module.to_owned(),
                        detail: "enable_key and disabled_value must be set together".to_owned(),
                    });
                }
                let seed_keys: BTreeSet<&str> =
                    manifest.config_keys.iter().map(String::as_str).collect();
                let mapped_keys: BTreeSet<&str> = mapped.iter().copied().collect();
                if seed_keys != mapped_keys {
                    errors.push(OptionalRegistrationError::RuntimeToggleConfigMismatch {
                        module: module.to_owned(),
                        detail: format!(
                            "mapped {:?} != seed config_keys {:?}",
                            mapped_keys, seed_keys
                        ),
                    });
                }
                if mapping.note.trim().is_empty() {
                    errors.push(OptionalRegistrationError::RuntimeToggleConfigMismatch {
                        module: module.to_owned(),
                        detail: "empty mapping note".to_owned(),
                    });
                }
            }
        }
        let has_toggle = runtime_toggle_mapping(module).is_some_and(|m| m.enable_key.is_some());
        facet_error(
            &mut errors,
            registration,
            OptionalFacet::RuntimeToggle,
            has_toggle,
        );

        // Snapshot applies to Host/Controller session modules only.
        let expects_snapshot =
            manifest.roles.contains(&Role::Host) || manifest.roles.contains(&Role::Controller);
        facet_error(
            &mut errors,
            registration,
            OptionalFacet::Snapshot,
            expects_snapshot,
        );

        // Capability advertisement matches protocol vs tombstone/non-advertised.
        facet_error(
            &mut errors,
            registration,
            OptionalFacet::CapabilityAdvertisement,
            manifest.protocol.is_some(),
        );

        // Dependency closure: build for every declared role on its first platform.
        for role in &manifest.roles {
            let platform = manifest.platforms.for_role(*role).first().copied();
            if let Some(platform) = platform {
                if let Err(error) =
                    build_dependency_closure(manifests, module, *role, platform, &[])
                {
                    errors.push(OptionalRegistrationError::DependencyClosureError {
                        module: module.to_owned(),
                        role: *role,
                        detail: error.to_string(),
                    });
                }
            }
        }
        facet_error(
            &mut errors,
            registration,
            OptionalFacet::DependencyClosure,
            true,
        );

        // Session mode gate applies to Optional Host/Controller modules.
        facet_error(
            &mut errors,
            registration,
            OptionalFacet::SessionModeGate,
            module_is_session_gated(manifest),
        );

        // UI surface: frozen spec must exist and have non-empty detail.
        match ui_surface_spec(module) {
            Some(spec) if !spec.detail.trim().is_empty() => {
                facet_error(
                    &mut errors,
                    registration,
                    OptionalFacet::UiSurface,
                    spec.applicable,
                );
            }
            _ => errors.push(OptionalRegistrationError::UiSurfaceMismatch(
                module.to_owned(),
            )),
        }

        // Permission/store facet applies iff permissions are declared.
        facet_error(
            &mut errors,
            registration,
            OptionalFacet::PermissionStore,
            !manifest.permissions.is_empty(),
        );

        // Audit event facet always applies (module enabled/disabled).
        facet_error(&mut errors, registration, OptionalFacet::AuditEvent, true);
    }

    if errors.is_empty() {
        Ok(OptionalCompleteness {
            modules: registrations.len(),
            facets: registrations.iter().map(|row| row.facets.len()).sum(),
        })
    } else {
        Err(errors)
    }
}

/// Convenience wrapper validating the frozen seed corpus against its built-in
/// registration table.
pub fn validate_seed_optional_registrations(
    manifests: &[ModuleManifest],
) -> Result<OptionalCompleteness, Vec<OptionalRegistrationError>> {
    let registrations = existing_optional_registrations(manifests);
    validate_optional_registrations(&registrations, manifests)
}

/// Returns whether `module` is one of the 20 existing Optional modules.
pub fn is_existing_optional(module: &str) -> bool {
    EXISTING_OPTIONAL_MODULES.contains(&module)
}

/// Returns the runtime session mode used to build a healthy decision request
/// for `manifest`: its first declared mode, or Desktop for non-gated modules
/// and modules whose empty declaration means Desktop.
pub fn representative_session_mode(manifest: &ModuleManifest) -> SessionMode {
    if !module_is_session_gated(manifest) {
        return SessionMode::Desktop;
    }
    manifest
        .session_modes
        .first()
        .copied()
        .unwrap_or(SessionMode::Desktop)
}
