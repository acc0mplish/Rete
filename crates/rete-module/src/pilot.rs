//! M0-20 pilot contract for the terminal and mic test builds.
//!
//! M0-17 owns the two test-build feature names and their excluded `(module,
//! role)` units. This module consumes that definition and freezes the build
//! and check target lists consumed by the M0-17 artifact harness and the
//! M0-25 frontend chunk boundaries. The same data is mirrored in
//! `client/src/modules/pilot-targets.json`; the M0-17 harness compares the full
//! Rust table with that JSON so both sides cannot drift.
//!
//! Policy, approval and audit wiring, the `remote_terminal` config migration
//! and the real mic lease decision integration are M1 work. M0 confirms
//! registration, feature gates, capability advertisement declarations and the
//! test-build target lists. Terminal is a standalone-session module only (N7
//! forbids Desktop sub-sessions); mic is a mid-session toggle on Desktop and
//! Extension sessions. Items that remain in test builds until M1 are listed
//! explicitly in `m1_deferred_*` fields rather than claimed as absent.

use crate::manifest::{ModuleManifest, Permission, Platform, Role, SessionMode};
use crate::profile::BuildFeature;

/// Pilot module identifiers in frozen order.
pub const PILOT_MODULES: [&str; 2] = ["terminal", "media.mic"];

/// A permission retained in a test build because another included module also
/// declares it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SharedPermission {
    /// Canonical permission name.
    pub permission: &'static str,
    /// Included modules that also declare the permission.
    pub shared_with: &'static [&'static str],
    /// Why the permission remains in the test build.
    pub reason: &'static str,
}

/// One frozen test-build target list entry.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct TestBuildTarget {
    /// M0-17 Cargo test-build feature name.
    pub feature: &'static str,
    /// Module excluded by the test build.
    pub module: &'static str,
    /// Module roles excluded by the test build.
    pub roles: &'static [Role],
    /// Cargo workspace used for the test build.
    pub cargo_workspace: &'static str,
    /// Whether the test build uses `--no-default-features`.
    pub cargo_no_default_features: bool,
    /// Cargo features for the test build.
    pub cargo_features: &'static [&'static str],
    /// Environment variable consumed by the frontend build.
    pub frontend_env: &'static str,
    /// Frontend feature names for the test build.
    pub frontend_features: &'static [&'static str],
    /// Frontend route modules omitted by the test build.
    pub frontend_excluded_route_modules: &'static [&'static str],
    /// Dedicated chunks that must be absent.
    pub exclusive_chunks: &'static [&'static str],
    /// Exact module entries that must be absent.
    pub exclusive_module_entries: &'static [&'static str],
    /// Exact filenames/patterns that must be absent from emitted assets.
    pub exclusive_file_patterns: &'static [&'static str],
    /// Module-owned code paths that must be absent.
    pub exclusive_code_paths: &'static [&'static str],
    /// Action strings that must be absent.
    pub exclusive_actions: &'static [&'static str],
    /// Commands that must be absent.
    pub exclusive_commands: &'static [&'static str],
    /// Config keys that must be absent.
    pub exclusive_config_keys: &'static [&'static str],
    /// Runtime strings that must be absent.
    pub exclusive_strings: &'static [&'static str],
    /// Permissions exclusive to the excluded module (absent from the build).
    pub exclusive_permissions: &'static [&'static str],
    /// Commands explicitly deferred to M1 and therefore retained.
    pub m1_deferred_commands: &'static [&'static str],
    /// Config keys explicitly deferred to M1 and therefore retained.
    pub m1_deferred_config_keys: &'static [&'static str],
    /// Why the deferred items remain in this test build.
    pub m1_deferred_reason: &'static str,
    /// Shared modules whose artifacts must remain.
    pub shared_modules: &'static [&'static str],
    /// Shared artifact paths that must remain.
    pub shared_artifacts: &'static [&'static str],
    /// Shared dependencies whose artifacts must remain.
    pub shared_dependencies: &'static [&'static str],
    /// Shared permissions retained because other included modules need them.
    pub shared_permissions: &'static [SharedPermission],
}

/// Frozen M0-20 test-build target lists.
pub const TEST_BUILD_TARGETS: [TestBuildTarget; 2] = [
    TestBuildTarget {
        feature: "test-no-terminal",
        module: "terminal",
        roles: &[Role::Host, Role::Controller],
        cargo_workspace: "client/src-tauri",
        cargo_no_default_features: true,
        cargo_features: &["profile-full", "test-no-terminal"],
        frontend_env: "AIRHAND_FEATURES",
        frontend_features: &["test-no-terminal"],
        frontend_excluded_route_modules: &["terminal"],
        exclusive_chunks: &["module-terminal", "xterm"],
        exclusive_module_entries: &["client/src/modules/entries/terminal.tsx"],
        exclusive_file_patterns: &["xterm", "terminal-"],
        exclusive_code_paths: &[
            "client/src/components/TerminalView.tsx",
            "client/src/components/LocalTerminals.tsx",
            "client/src/lib/terminal.ts",
            "client/src/lib/term-text.ts",
            "client/src-tauri/src/host/terminal/",
            "crates/rete-link/src/host/terminal.rs",
        ],
        exclusive_actions: &["SetRemoteTerminal", "EndTerminal"],
        exclusive_commands: &[],
        exclusive_config_keys: &[],
        exclusive_strings: &["xterm", "term-stage-host", "data-terminal-host"],
        exclusive_permissions: &[],
        m1_deferred_commands: &["read_terminal"],
        m1_deferred_config_keys: &["remote_terminal", "terminal_shell"],
        m1_deferred_reason: "M0-20 gates the Rust read_terminal command and terminal Actions; the frontend backend wrapper and remote_terminal/terminal_shell config parsing stay until the M1 config migration.",
        shared_modules: &["core.proto"],
        shared_artifacts: &["crates/rete-proto/src/terminal.rs"],
        shared_dependencies: &[],
        shared_permissions: &[],
    },
    TestBuildTarget {
        feature: "test-no-mic",
        module: "media.mic",
        roles: &[Role::Host, Role::Controller],
        cargo_workspace: "client/src-tauri",
        cargo_no_default_features: true,
        cargo_features: &["profile-full", "test-no-mic"],
        frontend_env: "AIRHAND_FEATURES",
        frontend_features: &["test-no-mic"],
        frontend_excluded_route_modules: &["media.mic"],
        exclusive_chunks: &["module-media-mic"],
        exclusive_module_entries: &["client/src/modules/entries/media-mic.tsx"],
        exclusive_file_patterns: &["media-mic", "mic-encoder", "mic-worklet"],
        exclusive_code_paths: &[
            "client/src-tauri/src/host/mic/",
            "client/src/lib/mic.ts",
            "client/src/lib/mic-encoder.ts",
            "client/src/lib/mic-worklet.ts",
        ],
        exclusive_actions: &[],
        exclusive_commands: &[],
        exclusive_config_keys: &[],
        exclusive_strings: &["data-mic-surface", "rete-mic"],
        exclusive_permissions: &[],
        m1_deferred_commands: &[],
        m1_deferred_config_keys: &[],
        m1_deferred_reason: "media.mic has no exclusive commands or config keys; terminal config migration does not apply.",
        shared_modules: &["media.opus", "usb.dock"],
        shared_artifacts: &[
            "client/src/lib/opus.ts",
            "client/src-tauri/src/host/dock.rs",
            "crates/rete-link/src/audio.rs",
        ],
        shared_dependencies: &["opus", "airhand-dock"],
        shared_permissions: &[SharedPermission {
            permission: "Microphone",
            shared_with: &["media.audio"],
            reason: "media.audio declares Microphone for Host and Controller in the frozen manifest seeds, so the canonical permission remains when media.mic is excluded; media.mic owns no exclusive permission.",
        }],
    },
];

/// Returns the test-build target list for a Cargo test-build feature.
pub fn test_build_target(feature: &str) -> Option<&'static TestBuildTarget> {
    TEST_BUILD_TARGETS
        .iter()
        .find(|target| target.feature == feature)
}

/// Returns the M0-17 build feature for a pilot module identifier.
pub fn build_feature_for_module(module: &str) -> Option<BuildFeature> {
    match module {
        "terminal" => Some(BuildFeature::TestNoTerminal),
        "media.mic" => Some(BuildFeature::TestNoMic),
        _ => None,
    }
}

/// Returns the `(module, role)` units frozen by M0-17 for this test build.
pub fn excluded_units(feature: BuildFeature) -> Vec<crate::profile::SeedUnit> {
    feature.excluded_units()
}

/// Returns permissions declared by an excluded pilot module that no included
/// module declares for the same role and platform. A shared permission (for
/// example `Microphone`, which `media.audio` also declares) is not exclusive
/// and therefore remains in the test build.
pub fn exclusive_permissions(manifests: &[ModuleManifest], feature: &str) -> Vec<Permission> {
    let Some(target) = test_build_target(feature) else {
        return Vec::new();
    };
    let excluded: Vec<&ModuleManifest> = manifests
        .iter()
        .filter(|manifest| manifest.id.as_str() == target.module)
        .collect();
    let mut exclusive = Vec::new();
    for manifest in excluded {
        for entry in &manifest.permissions {
            let shared = manifests.iter().any(|other| {
                other.id.as_str() != target.module
                    && other.permissions.iter().any(|candidate| {
                        candidate.permission == entry.permission
                            && candidate
                                .roles
                                .iter()
                                .any(|role| entry.roles.contains(role))
                            && candidate
                                .platforms
                                .iter()
                                .any(|platform| entry.platforms.contains(platform))
                    })
            });
            if !shared && !exclusive.contains(&entry.permission) {
                exclusive.push(entry.permission);
            }
        }
    }
    exclusive
}

/// Returns whether `module` is permitted in `mode` according to the frozen
/// manifest `session_modes`. Empty `session_modes` means Desktop only.
pub fn pilot_mode_allowed(manifest: &ModuleManifest, mode: SessionMode) -> bool {
    if manifest.session_modes.is_empty() {
        return mode == SessionMode::Desktop;
    }
    manifest.session_modes.contains(&mode)
}

/// Returns the expected terminal roles for each pilot module from PRD-1
/// section 7 (frozen 61-module table).
pub fn pilot_expected_roles(module: &str) -> &'static [Role] {
    match module {
        "terminal" => &[Role::Host, Role::Controller, Role::Agent],
        "media.mic" => &[Role::Host, Role::Controller],
        _ => &[],
    }
}

/// Returns the frozen manifest platforms for a pilot module role.
pub fn pilot_expected_platforms(module: &str, role: Role) -> &'static [Platform] {
    match (module, role) {
        ("terminal", Role::Host | Role::Agent) => {
            &[Platform::Windows, Platform::Macos, Platform::Linux]
        }
        ("terminal", Role::Controller) => &[
            Platform::Windows,
            Platform::Macos,
            Platform::Linux,
            Platform::Android,
            Platform::Ios,
            Platform::Web,
        ],
        ("media.mic", Role::Host | Role::Controller) => &[
            Platform::Windows,
            Platform::Macos,
            Platform::Linux,
            Platform::Android,
            Platform::Ios,
        ],
        _ => &[],
    }
}
