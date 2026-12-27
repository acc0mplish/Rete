//! Profile seed definitions and test-build exclusion units (PRD-1 section 7).
//!
//! A seed unit is a `(module, role)` pair. The calculation order is profile
//! seed enumeration, platform filter, stage filter for new modules only
//! (appendix H entry table), then appendix H role-scoped dependency closure.
//! Build conditions are evaluated against the cell platform set; runtime
//! conditions never participate in the build closure.
//!
//! The expected matrix is frozen independently by
//! `scripts/generate_profile_matrix.py` from PRD-1, not by this module.

use std::collections::BTreeSet;
use std::fmt;

use crate::manifest::*;

/// Number of profile matrix cells frozen by M0-17.
pub const MATRIX_CELL_COUNT: usize = 19;
/// Number of physical build cells in the matrix.
pub const BUILD_CELL_COUNT: usize = 15;
/// Number of seed-calculation cells in the matrix.
pub const SEED_CALC_CELL_COUNT: usize = 4;
/// Number of blocking (gate-strength) cells: the six test builds plus the
/// three controller desktop and three agent desktop cells (M2 gate).
pub const GATE_CELL_COUNT: usize = 12;
/// Number of deferred cells.
pub const DEFERRED_CELL_COUNT: usize = 7;

/// Current release stage from the PRD-1 section 7 profile stage table.
///
/// M2 applies to every profile at the M2 release gate; later release gates
/// advance it together with `profile_matrix.json` and the generator oracle.
pub const CURRENT_STAGE: Stage = Stage(2);

/// Release stage `M0`..`M6`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct Stage(pub u8);

impl Stage {
    /// Parses a stage token such as `M1`.
    pub fn parse(value: &str) -> Result<Self, ProfileError> {
        let number = value
            .strip_prefix('M')
            .and_then(|rest| rest.parse::<u8>().ok())
            .ok_or_else(|| ProfileError::UnknownStage(value.to_owned()))?;
        if number > 6 {
            return Err(ProfileError::UnknownStage(value.to_owned()));
        }
        Ok(Self(number))
    }

    /// Returns the stage token such as `M1`.
    pub fn as_str(self) -> String {
        format!("M{}", self.0)
    }
}

/// Build profile from PRD-1 section 7.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum Profile {
    /// Single full binary and development profile.
    Full,
    /// Controller and local UI profile.
    Controller,
    /// Headless agent profile.
    Agent,
    /// Relay server profile.
    Relay,
    /// Web console and server component profile.
    WebConsole,
}

impl Profile {
    /// All profiles in frozen order.
    pub const ALL: [Profile; 5] = [
        Profile::Full,
        Profile::Controller,
        Profile::Agent,
        Profile::Relay,
        Profile::WebConsole,
    ];

    /// Parses a profile identifier.
    pub fn parse(value: &str) -> Result<Self, ProfileError> {
        match value {
            "full" => Ok(Profile::Full),
            "controller" => Ok(Profile::Controller),
            "agent" => Ok(Profile::Agent),
            "relay" => Ok(Profile::Relay),
            "web-console" => Ok(Profile::WebConsole),
            other => Err(ProfileError::UnknownProfile(other.to_owned())),
        }
    }

    /// Returns the profile identifier.
    pub const fn as_str(self) -> &'static str {
        match self {
            Profile::Full => "full",
            Profile::Controller => "controller",
            Profile::Agent => "agent",
            Profile::Relay => "relay",
            Profile::WebConsole => "web-console",
        }
    }

    /// Returns the Cargo feature marker for this profile.
    pub const fn cargo_feature(self) -> &'static str {
        match self {
            Profile::Full => "profile-full",
            Profile::Controller => "profile-controller",
            Profile::Agent => "profile-agent",
            Profile::Relay => "profile-relay",
            Profile::WebConsole => "profile-web-console",
        }
    }

    /// Returns the stage configured for this profile by the PRD-1 table.
    pub const fn current_stage(self) -> Stage {
        CURRENT_STAGE
    }

    /// Returns the profile-role mapping from PRD-1 section 7.
    pub const fn roles(self) -> &'static [Role] {
        match self {
            Profile::Full => &[Role::Host, Role::Controller, Role::Local],
            Profile::Controller => &[Role::Controller, Role::Local],
            Profile::Agent => &[Role::Agent],
            Profile::Relay => &[Role::Relay, Role::Server],
            Profile::WebConsole => &[Role::Controller, Role::Local, Role::Server],
        }
    }
}

impl fmt::Display for Profile {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Test build feature that removes a module's both side roles from `full`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum BuildFeature {
    /// `test-no-terminal`: exclude `(terminal, Host)` and `(terminal, Controller)`.
    TestNoTerminal,
    /// `test-no-mic`: exclude `(media.mic, Host)` and `(media.mic, Controller)`.
    TestNoMic,
}

impl BuildFeature {
    /// All test build features in frozen order.
    pub const ALL: [BuildFeature; 2] = [BuildFeature::TestNoTerminal, BuildFeature::TestNoMic];

    /// Parses a Cargo feature name.
    pub fn parse(value: &str) -> Result<Self, ProfileError> {
        match value {
            "test-no-terminal" => Ok(BuildFeature::TestNoTerminal),
            "test-no-mic" => Ok(BuildFeature::TestNoMic),
            other => Err(ProfileError::UnknownBuildFeature(other.to_owned())),
        }
    }

    /// Returns the Cargo feature name and PRD test build id.
    pub const fn as_str(self) -> &'static str {
        match self {
            BuildFeature::TestNoTerminal => "test-no-terminal",
            BuildFeature::TestNoMic => "test-no-mic",
        }
    }

    /// Returns the excluded `(module, role)` units of the test build.
    pub fn excluded_units(self) -> Vec<SeedUnit> {
        match self {
            BuildFeature::TestNoTerminal => vec![
                SeedUnit::new("terminal", Role::Host),
                SeedUnit::new("terminal", Role::Controller),
            ],
            BuildFeature::TestNoMic => vec![
                SeedUnit::new("media.mic", Role::Host),
                SeedUnit::new("media.mic", Role::Controller),
            ],
        }
    }

    /// Returns the path to the client Cargo manifest relative to the repo root.
    pub const fn client_manifest(self) -> &'static str {
        "client/src-tauri/Cargo.toml"
    }
}

/// One `(module, role)` seed unit.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct SeedUnit {
    /// Module identifier.
    pub module: ModuleId,
    /// Role included for the module.
    pub role: Role,
}

impl SeedUnit {
    /// Creates a seed unit.
    pub fn new(module: impl Into<ModuleId>, role: Role) -> Self {
        Self {
            module: module.into(),
            role,
        }
    }
}

impl fmt::Display for SeedUnit {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}@{}", self.module, self.role.key())
    }
}

/// New module entry rule from the appendix H entry table.
#[derive(Clone, Copy, Debug)]
pub struct EntryRule {
    /// New module identifier.
    pub module: &'static str,
    /// Entry stage number (M3 = 3).
    pub entry_stage: u8,
    /// Profiles allowed to include the module once the stage is reached.
    pub profiles: &'static [Profile],
}

/// Frozen appendix H entry table for all 13 new modules.
pub const NEW_MODULE_ENTRIES: [EntryRule; 13] = [
    EntryRule {
        module: "audit.collect",
        entry_stage: 3,
        profiles: &[Profile::Relay, Profile::WebConsole],
    },
    EntryRule {
        module: "files.manager",
        entry_stage: 5,
        profiles: &[Profile::Full, Profile::Controller, Profile::Agent],
    },
    EntryRule {
        module: "net.port-forward",
        entry_stage: 5,
        profiles: &[Profile::Full, Profile::Controller, Profile::Agent],
    },
    EntryRule {
        module: "automation.cli",
        entry_stage: 5,
        profiles: &[Profile::Full],
    },
    EntryRule {
        module: "automation.mcp",
        entry_stage: 5,
        profiles: &[Profile::Full, Profile::Agent],
    },
    EntryRule {
        module: "agent.headless",
        entry_stage: 5,
        profiles: &[Profile::Agent],
    },
    EntryRule {
        module: "account.fleet",
        entry_stage: 5,
        profiles: &[Profile::Relay, Profile::WebConsole],
    },
    EntryRule {
        module: "policy.org",
        entry_stage: 5,
        profiles: &[Profile::Relay, Profile::WebConsole],
    },
    EntryRule {
        module: "session.recording",
        entry_stage: 6,
        profiles: &[Profile::Full, Profile::Controller],
    },
    EntryRule {
        module: "ops.wall",
        entry_stage: 6,
        profiles: &[Profile::Full, Profile::Controller],
    },
    EntryRule {
        module: "ops.power",
        entry_stage: 6,
        profiles: &[Profile::Full, Profile::Controller],
    },
    EntryRule {
        module: "relay.managed",
        entry_stage: 6,
        profiles: &[Profile::Relay, Profile::WebConsole],
    },
    EntryRule {
        module: "ui.branding",
        entry_stage: 4,
        profiles: &[Profile::Full, Profile::Controller],
    },
];

const FULL_EXCLUDED_SERVER_MODULES: [&str; 8] = [
    "server.relay",
    "server.codes",
    "server.limits",
    "server.web-console",
    "account.fleet",
    "policy.org",
    "audit.collect",
    "relay.managed",
];

const CONTROLLER_LOCAL_OPTIONAL: [&str; 2] = ["devices.address-book", "system.update"];
const CONTROLLER_PLATFORM_UI_LOCAL: [&str; 4] = [
    "system.tray",
    "system.autostart",
    "system.popout",
    "system.wallpaper",
];
const AGENT_EXISTING_SEED: [&str; 5] = [
    "core.host",
    "core.proto",
    "core.link",
    "core.identity",
    "terminal",
];
const AGENT_NEW_SEED: [&str; 4] = [
    "files.manager",
    "net.port-forward",
    "automation.mcp",
    "agent.headless",
];
const WEB_CONSOLE_BASE: [(&str, Role); 7] = [
    ("core.proto", Role::Controller),
    ("core.link", Role::Controller),
    ("core.controller", Role::Controller),
    ("console.web", Role::Local),
    ("server.web-console", Role::Server),
    ("media.audio", Role::Controller),
    ("clipboard.text-image", Role::Controller),
];
const WEB_CONSOLE_CLIPBOARD_FILES: (&str, Role) = ("clipboard.files", Role::Controller);

/// Errors raised by profile seed calculation.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ProfileError {
    /// Unknown profile identifier.
    UnknownProfile(String),
    /// Unknown stage token.
    UnknownStage(String),
    /// Unknown test build feature.
    UnknownBuildFeature(String),
    /// Unknown platform token.
    UnknownPlatform(String),
    /// Duplicate module identifier in the manifest input.
    DuplicateModule(String),
    /// Dependency points at a module not present in the manifest input.
    MissingDependency {
        /// Depending module.
        from: String,
        /// Missing target module.
        to: String,
    },
    /// A test build exclusion was requested for a non-full profile.
    ExclusionRequiresFullProfile,
}

impl fmt::Display for ProfileError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            ProfileError::UnknownProfile(value) => write!(f, "unknown profile: {value}"),
            ProfileError::UnknownStage(value) => write!(f, "unknown stage: {value}"),
            ProfileError::UnknownBuildFeature(value) => {
                write!(f, "unknown test build feature: {value}")
            }
            ProfileError::UnknownPlatform(value) => write!(f, "unknown platform: {value}"),
            ProfileError::DuplicateModule(value) => write!(f, "duplicate module: {value}"),
            ProfileError::MissingDependency { from, to } => {
                write!(f, "dependency {from} -> {to} target missing")
            }
            ProfileError::ExclusionRequiresFullProfile => {
                f.write_str("test build exclusion requires the full profile")
            }
        }
    }
}

impl std::error::Error for ProfileError {}

/// Parses a platform token such as `Macos` or `Server`.
pub fn parse_platform(value: &str) -> Result<Platform, ProfileError> {
    match value {
        "Windows" => Ok(Platform::Windows),
        "Macos" => Ok(Platform::Macos),
        "Linux" => Ok(Platform::Linux),
        "Android" => Ok(Platform::Android),
        "Ios" => Ok(Platform::Ios),
        "Web" => Ok(Platform::Web),
        "Server" => Ok(Platform::Server),
        other => Err(ProfileError::UnknownPlatform(other.to_owned())),
    }
}

fn entry_rule(module: &str) -> Option<&'static EntryRule> {
    NEW_MODULE_ENTRIES.iter().find(|rule| rule.module == module)
}

fn entry_allows(module: &str, profile: Profile, stage: Stage) -> bool {
    match entry_rule(module) {
        None => true,
        Some(rule) => rule.entry_stage <= stage.0 && rule.profiles.contains(&profile),
    }
}

fn platform_supports(manifest: &ModuleManifest, role: Role, platforms: &[Platform]) -> bool {
    manifest
        .platforms
        .for_role(role)
        .iter()
        .any(|platform| platforms.contains(platform))
}

fn build_when_applies(dependency: &Dependency, role: Role, platforms: &[Platform]) -> bool {
    let build = &dependency.build_when;
    if !build.platforms.is_empty()
        && !build
            .platforms
            .iter()
            .any(|platform| platforms.contains(platform))
    {
        return false;
    }
    if !build.roles.is_empty() && !build.roles.contains(&role) {
        return false;
    }
    true
}

fn find_manifest<'a>(manifests: &'a [ModuleManifest], module: &str) -> Option<&'a ModuleManifest> {
    manifests
        .iter()
        .find(|manifest| manifest.id.as_str() == module)
}

/// Computes the profile seed inclusion set for one cell.
///
/// `platforms` contains the cell platform set (`Web` and `Server` together for
/// the web-console cell). `exclusion` is `Some` only for test builds, which are
/// defined as `full` minus the excluded module's both side roles.
pub fn compute_seed(
    manifests: &[ModuleManifest],
    profile: Profile,
    platforms: &[Platform],
    stage: Stage,
    exclusion: Option<BuildFeature>,
) -> Result<BTreeSet<SeedUnit>, ProfileError> {
    if exclusion.is_some() && profile != Profile::Full {
        return Err(ProfileError::ExclusionRequiresFullProfile);
    }
    let base_profile = if exclusion.is_some() {
        Profile::Full
    } else {
        profile
    };
    let mut units: BTreeSet<SeedUnit> = BTreeSet::new();

    let mut add = |module: &str, role: Role| {
        if let Some(manifest) = find_manifest(manifests, module) {
            if manifest.roles.contains(&role) && entry_allows(module, base_profile, stage) {
                units.insert(SeedUnit::new(module, role));
            }
        }
    };

    match base_profile {
        Profile::Full => {
            for manifest in manifests {
                let module = manifest.id.as_str();
                if FULL_EXCLUDED_SERVER_MODULES.contains(&module) {
                    continue;
                }
                if !entry_allows(module, Profile::Full, stage) {
                    continue;
                }
                for role in [Role::Host, Role::Controller, Role::Local] {
                    if manifest.roles.contains(&role) {
                        add(module, role);
                    }
                }
            }
        }
        Profile::Controller => {
            add("core.proto", Role::Controller);
            add("core.link", Role::Controller);
            add("core.controller", Role::Controller);
            add("core.identity", Role::Controller);
            add("core.ui-shell", Role::Local);
            for manifest in manifests {
                if manifest.kind != ModuleKind::Optional {
                    continue;
                }
                let module = manifest.id.as_str();
                if entry_rule(module).is_some() {
                    if entry_allows(module, Profile::Controller, stage) {
                        add(module, Role::Controller);
                    }
                } else if manifest.roles.contains(&Role::Controller) {
                    add(module, Role::Controller);
                }
            }
            for module in CONTROLLER_LOCAL_OPTIONAL {
                add(module, Role::Local);
            }
            for module in CONTROLLER_PLATFORM_UI_LOCAL {
                add(module, Role::Local);
            }
            for rule in &NEW_MODULE_ENTRIES {
                if rule.profiles.contains(&Profile::Controller) && rule.entry_stage <= stage.0 {
                    add(rule.module, Role::Controller);
                    add(rule.module, Role::Local);
                }
            }
        }
        Profile::Agent => {
            for module in AGENT_EXISTING_SEED {
                add(module, Role::Agent);
            }
            for module in AGENT_NEW_SEED {
                if entry_allows(module, Profile::Agent, stage) {
                    add(module, Role::Agent);
                }
            }
        }
        Profile::Relay => {
            add("server.relay", Role::Relay);
            add("server.codes", Role::Relay);
            add("server.limits", Role::Relay);
            add("core.proto", Role::Relay);
            add("core.link", Role::Relay);
            for rule in &NEW_MODULE_ENTRIES {
                if rule.profiles.contains(&Profile::Relay) && rule.entry_stage <= stage.0 {
                    add(rule.module, Role::Server);
                }
            }
        }
        Profile::WebConsole => {
            for (module, role) in WEB_CONSOLE_BASE {
                add(module, role);
            }
            add(WEB_CONSOLE_CLIPBOARD_FILES.0, WEB_CONSOLE_CLIPBOARD_FILES.1);
            for rule in &NEW_MODULE_ENTRIES {
                if rule.profiles.contains(&Profile::WebConsole) && rule.entry_stage <= stage.0 {
                    add(rule.module, Role::Controller);
                    add(rule.module, Role::Local);
                    add(rule.module, Role::Server);
                }
            }
        }
    }

    // Platform filter before dependency closure.
    let mut filtered: BTreeSet<SeedUnit> = BTreeSet::new();
    for unit in units {
        if let Some(manifest) = find_manifest(manifests, unit.module.as_str()) {
            if platform_supports(manifest, unit.role, platforms) {
                filtered.insert(unit);
            }
        }
    }

    // Appendix H role-scoped dependency closure.
    let mut closure = filtered.clone();
    let mut queue: Vec<SeedUnit> = filtered.into_iter().collect();
    while let Some(unit) = queue.pop() {
        let Some(manifest) = find_manifest(manifests, unit.module.as_str()) else {
            continue;
        };
        for dependency in &manifest.depends_on {
            if dependency.for_role != unit.role {
                continue;
            }
            if !build_when_applies(dependency, unit.role, platforms) {
                continue;
            }
            let target_module = dependency.module.as_str();
            let target_role = dependency.target_role;
            let Some(target) = find_manifest(manifests, target_module) else {
                return Err(ProfileError::MissingDependency {
                    from: unit.module.to_string(),
                    to: target_module.to_owned(),
                });
            };
            if !target.roles.contains(&target_role) {
                continue;
            }
            if !entry_allows(target_module, base_profile, stage) {
                continue;
            }
            if !platform_supports(target, target_role, platforms) {
                continue;
            }
            let target_unit = SeedUnit::new(target_module, target_role);
            if closure.insert(target_unit.clone()) {
                queue.push(target_unit);
            }
        }
    }

    if let Some(feature) = exclusion {
        for excluded in feature.excluded_units() {
            closure.remove(&excluded);
        }
    }
    Ok(closure)
}

/// Returns the current-stage seed for a profile on a platform set.
pub fn current_seed(
    manifests: &[ModuleManifest],
    profile: Profile,
    platforms: &[Platform],
) -> Result<BTreeSet<SeedUnit>, ProfileError> {
    compute_seed(manifests, profile, platforms, profile.current_stage(), None)
}
