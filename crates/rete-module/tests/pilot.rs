//! M0-20 pilot tests: terminal (standalone session only, N7) and mic
//! (mid-session toggle) manifest registration, feature-gate target lists,
//! capability advertisement inclusion and decision input assembly.

use std::collections::BTreeSet;

use rete_module::advertisement::{
    AdvertiseRole, ModuleAdvertiseState, generate_advertisement, generate_seed_advertisement,
};
use rete_module::assembly::{
    AssemblyRequest, CapabilityResult, INPUT_KINDS, ModuleModeInput, PermissionInput, ProfileSeed,
    PureSessionModeGate, RuntimeToggle, SessionAdmission, SessionAdmissionInput, SessionGateInput,
    SessionModeEnforcement, SessionRefusal, assemble, build_dependency_closure,
    module_is_session_gated,
};
use rete_module::constraints::Constraints as DecisionConstraints;
use rete_module::decision::{
    AuditAvailability, Decision, EntitlementState, PolicyAction, evaluate,
};
use rete_module::manifest::seeds::seed_manifests;
use rete_module::manifest::{
    ModuleManifest, Permission, Platform, ReadOnlyKind, Role, RuntimePath, SessionMode, Sharing,
};
use rete_module::pilot::{
    PILOT_MODULES, TEST_BUILD_TARGETS, build_feature_for_module, exclusive_permissions,
    pilot_expected_platforms, pilot_expected_roles, pilot_mode_allowed, test_build_target,
};
use rete_module::profile::{BuildFeature, Profile, Stage, compute_seed};
use rete_module::reason::ReasonCode;

const PILOT_TARGETS_JSON: &str = include_str!("../../../client/src/modules/pilot-targets.json");
const ORACLE_JSON: &str = include_str!("../seeds/profile_matrix.json");

fn manifests() -> Vec<ModuleManifest> {
    seed_manifests()
}

fn manifest<'a>(manifests: &'a [ModuleManifest], id: &str) -> &'a ModuleManifest {
    manifests
        .iter()
        .find(|item| item.id.as_str() == id)
        .unwrap_or_else(|| panic!("missing seed manifest {id}"))
}

fn eval(request: &AssemblyRequest<'_>) -> rete_module::decision::Evaluation {
    evaluate(&assemble(request)).expect("assembled decision input is valid")
}

fn expect_deny(request: &AssemblyRequest<'_>, reason: ReasonCode) {
    let result = eval(request);
    assert_eq!(result.decision, Decision::deny(reason));
    assert_eq!(result.display_reason, Some(reason));
}

fn expect_allow(request: &AssemblyRequest<'_>) {
    let result = eval(request);
    assert_eq!(
        result.decision,
        Decision::allow(DecisionConstraints::unconstrained())
    );
    assert_eq!(result.display_reason, None);
}

fn pilot_request<'a>(manifests: &'a [ModuleManifest], id: &str) -> AssemblyRequest<'a> {
    let manifest = manifest(manifests, id);
    let mut request = AssemblyRequest::new(manifest);
    if id == "terminal" {
        request.session.admission.requested_mode = SessionMode::Terminal;
    }
    request
}

#[test]
fn terminal_and_mic_seed_registration_matches_prd_1_section_7() {
    let manifests = manifests();
    let terminal = manifest(&manifests, "terminal");
    let mic = manifest(&manifests, "media.mic");

    for (module, entry) in [("terminal", terminal), ("media.mic", mic)] {
        let expected_roles = pilot_expected_roles(module);
        assert_eq!(entry.roles, expected_roles, "{module} roles");
        for role in &entry.roles {
            assert_eq!(
                entry.platforms.for_role(*role),
                pilot_expected_platforms(module, *role),
                "{module}@{role:?} platforms"
            );
        }
        assert_eq!(entry.schema_version, 1);
        assert!(entry.entitlement.is_none(), "{module} is a free module");
        assert!(entry.default_enabled, "{module} default enabled");
        assert!(
            entry.protocol.is_some(),
            "{module} declares capability advertisement"
        );
    }

    // Terminal: standalone SessionMode::Terminal only. Registered for standalone
    // sessions and Agent; no Desktop sub-session (N7) and no other session mode.
    assert_eq!(terminal.kind, rete_module::manifest::ModuleKind::Optional);
    assert_eq!(terminal.session_modes, vec![SessionMode::Terminal]);
    assert_eq!(terminal.sharing, Sharing::Shared);
    assert_eq!(terminal.read_only_semantics, Some(ReadOnlyKind::OutputOnly));
    assert_eq!(terminal.protocol.as_ref().unwrap().extension_id, 12);
    assert_eq!(terminal.actions, vec!["SetRemoteTerminal", "EndTerminal"]);
    assert_eq!(terminal.commands, vec!["read_terminal"]);
    assert_eq!(
        terminal.config_keys,
        vec!["remote_terminal", "terminal_shell"]
    );
    assert_eq!(terminal.permissions, Vec::new());
    assert_eq!(terminal.policy_tags, vec!["shell"]);
    assert!(terminal.settings_schema.is_some());
    let setting_keys: Vec<&str> = terminal
        .settings_schema
        .as_ref()
        .unwrap()
        .keys
        .iter()
        .map(|key| key.key.as_str())
        .collect();
    assert_eq!(setting_keys, vec!["remote_terminal", "terminal_shell"]);
    let host_paths = &terminal.role_code_paths.host;
    assert!(host_paths.contains(&"crates/rete-link/src/host/terminal.rs".to_owned()));
    assert!(host_paths.contains(&"client/src-tauri/src/host/terminal/".to_owned()));
    let controller_paths = &terminal.role_code_paths.controller;
    assert!(controller_paths.contains(&"client/src/lib/terminal.ts".to_owned()));
    assert!(controller_paths.contains(&"client/src/lib/term-text.ts".to_owned()));
    assert!(
        terminal
            .depends_on
            .iter()
            .all(|dep| dep.module.as_str() == "core.identity")
    );
    assert_eq!(terminal.depends_on.len(), 3);
    assert!(
        terminal
            .protocol_variants
            .contains(&"SessionMode::Terminal".to_owned())
    );
    assert!(
        terminal
            .protocol_variants
            .contains(&"Refusal::TerminalUnavailable".to_owned())
    );

    // Mic: mid-session toggle on Desktop and Extension, exclusive sharing,
    // shared media.opus/usb.dock dependencies and Microphone permission.
    assert_eq!(mic.kind, rete_module::manifest::ModuleKind::Optional);
    assert_eq!(
        mic.session_modes,
        vec![SessionMode::Desktop, SessionMode::Extension]
    );
    assert_eq!(mic.sharing, Sharing::Exclusive);
    assert_eq!(mic.read_only_semantics, Some(ReadOnlyKind::InjectBlocked));
    assert_eq!(mic.protocol.as_ref().unwrap().extension_id, 2);
    assert_eq!(mic.actions, Vec::<String>::new());
    assert_eq!(mic.commands, Vec::<String>::new());
    assert_eq!(mic.config_keys, Vec::<String>::new());
    assert_eq!(mic.policy_tags, vec!["capture"]);
    assert!(mic.settings_schema.is_none());
    assert_eq!(mic.permissions.len(), 2);
    for grant in &mic.permissions {
        assert_eq!(grant.permission, Permission::Microphone);
        assert_eq!(grant.roles.len(), 1);
        assert_eq!(
            grant.platforms,
            vec![
                Platform::Windows,
                Platform::Macos,
                Platform::Linux,
                Platform::Android,
                Platform::Ios
            ]
        );
    }
    let mic_permission_roles: BTreeSet<Role> = mic
        .permissions
        .iter()
        .flat_map(|grant| grant.roles.iter().copied())
        .collect();
    assert_eq!(
        mic_permission_roles,
        BTreeSet::from([Role::Host, Role::Controller])
    );
    assert_eq!(
        mic.protocol_variants,
        vec!["HostMsg::Mic", "ControllerMsg::Mic"]
    );
    let deps: BTreeSet<(String, Role, Role)> = mic
        .depends_on
        .iter()
        .map(|dep| {
            (
                dep.module.as_str().to_owned(),
                dep.for_role,
                dep.target_role,
            )
        })
        .collect();
    assert_eq!(
        deps,
        BTreeSet::from([
            ("media.opus".to_owned(), Role::Host, Role::Host),
            ("media.opus".to_owned(), Role::Controller, Role::Controller),
            ("usb.dock".to_owned(), Role::Host, Role::Host),
        ])
    );
    let dock = mic
        .depends_on
        .iter()
        .find(|dep| dep.module.as_str() == "usb.dock")
        .unwrap();
    assert_eq!(dock.build_when.platforms, vec![Platform::Windows]);
    assert_eq!(dock.build_when.roles, vec![Role::Host]);
    assert_eq!(dock.runtime_when, Some(RuntimePath::UsbDevicePath));
}

#[test]
fn terminal_is_standalone_only_and_desktop_subsession_is_banned_n7() {
    let manifests = manifests();
    let terminal = manifest(&manifests, "terminal");
    let mic = manifest(&manifests, "media.mic");
    let gate = PureSessionModeGate;

    assert!(module_is_session_gated(terminal));
    assert!(module_is_session_gated(mic));

    for mode in SessionMode::ALL {
        let decision = gate.check_module(&ModuleModeInput::from_manifest(terminal, mode, None));
        if mode == SessionMode::Terminal {
            assert!(
                decision.is_allowed(),
                "terminal standalone mode must be allowed"
            );
        } else {
            assert!(
                !decision.is_allowed(),
                "terminal must be forbidden in {mode:?} (N7 bans Desktop sub-sessions)"
            );
        }
    }
    for mode in SessionMode::ALL {
        let allowed = matches!(mode, SessionMode::Desktop | SessionMode::Extension);
        let decision = gate.check_module(&ModuleModeInput::from_manifest(mic, mode, None));
        assert_eq!(decision.is_allowed(), allowed, "media.mic mode {mode:?}");
    }
    assert_eq!(pilot_mode_allowed(terminal, SessionMode::Desktop), false);
    assert_eq!(pilot_mode_allowed(terminal, SessionMode::Terminal), true);
    assert_eq!(pilot_mode_allowed(mic, SessionMode::Extension), true);

    let admission = SessionAdmissionInput {
        requested_mode: SessionMode::Terminal,
        host_view_only: false,
        ..SessionAdmissionInput::default()
    };
    assert_eq!(
        gate.admit(&admission),
        SessionAdmission::Open {
            effective_mode: SessionMode::Terminal,
            downgraded_from: None,
        }
    );
    let locked = SessionAdmissionInput {
        host_view_only: true,
        ..admission
    };
    assert_eq!(
        gate.admit(&locked),
        SessionAdmission::Refused(SessionRefusal::TerminalUnavailable)
    );
    let unsupported = SessionAdmissionInput {
        requested_mode: SessionMode::Terminal,
        support: rete_module::assembly::ModeSupport {
            terminal: false,
            ..rete_module::assembly::ModeSupport::all()
        },
        ..SessionAdmissionInput::default()
    };
    assert_eq!(
        gate.admit(&unsupported),
        SessionAdmission::Refused(SessionRefusal::TerminalUnavailable)
    );
}

#[test]
fn test_build_targets_consume_m0_17_features_and_keep_shared_dependencies() {
    assert_eq!(PILOT_MODULES, ["terminal", "media.mic"]);
    assert_eq!(TEST_BUILD_TARGETS.len(), 2);
    assert_eq!(
        build_feature_for_module("terminal"),
        Some(BuildFeature::TestNoTerminal)
    );
    assert_eq!(
        build_feature_for_module("media.mic"),
        Some(BuildFeature::TestNoMic)
    );
    assert_eq!(build_feature_for_module("media.opus"), None);

    let manifests = manifests();
    let full = compute_seed(
        &manifests,
        Profile::Full,
        &[Platform::Windows, Platform::Macos, Platform::Linux],
        Stage(1),
        None,
    )
    .expect("full seed");
    for target in &TEST_BUILD_TARGETS {
        let feature = BuildFeature::parse(target.feature).expect("known M0-17 feature");
        assert_eq!(
            target.module,
            match feature {
                BuildFeature::TestNoTerminal => "terminal",
                BuildFeature::TestNoMic => "media.mic",
            }
        );
        assert_eq!(
            target.roles,
            feature
                .excluded_units()
                .iter()
                .map(|u| u.role)
                .collect::<Vec<_>>()
                .as_slice()
        );
        assert_eq!(target.cargo_workspace, "client/src-tauri");
        assert!(target.cargo_features.contains(&"profile-full"));
        assert!(target.cargo_features.contains(&target.feature));
        let test_seed = compute_seed(
            &manifests,
            Profile::Full,
            &[Platform::Windows, Platform::Macos, Platform::Linux],
            Stage(1),
            Some(feature),
        )
        .expect("test seed");
        let excluded = feature.excluded_units();
        for unit in &excluded {
            assert!(!test_seed.contains(unit), "{} must be absent", unit);
            assert!(full.contains(unit), "{} must be in full", unit);
        }
        for module in target.shared_modules {
            let units: Vec<_> = full
                .iter()
                .filter(|unit| unit.module.as_str() == *module)
                .cloned()
                .collect();
            assert!(!units.is_empty(), "shared module {module} must be in full");
            for unit in units {
                assert!(
                    test_seed.contains(&unit),
                    "shared dependency {unit} must remain in {}",
                    target.feature
                );
            }
        }
        for artifact in target.shared_artifacts {
            assert!(
                artifact.contains("terminal")
                    || artifact.contains("opus")
                    || artifact.contains("dock")
                    || artifact.contains("audio")
            );
        }
    }

    let no_terminal = test_build_target("test-no-terminal").unwrap();
    assert!(no_terminal.exclusive_chunks.contains(&"xterm"));
    assert!(
        no_terminal
            .exclusive_code_paths
            .contains(&"crates/rete-link/src/host/terminal.rs")
    );
    assert!(no_terminal.exclusive_actions.contains(&"SetRemoteTerminal"));
    assert!(no_terminal.exclusive_commands.is_empty());
    assert!(no_terminal.exclusive_config_keys.is_empty());
    assert_eq!(no_terminal.m1_deferred_commands, &["read_terminal"]);
    assert_eq!(
        no_terminal.m1_deferred_config_keys,
        &["remote_terminal", "terminal_shell"]
    );
    assert!(no_terminal.exclusive_strings.contains(&"xterm"));
    assert!(no_terminal.exclusive_permissions.is_empty());
    assert!(no_terminal.shared_permissions.is_empty());
    assert!(
        no_terminal
            .shared_artifacts
            .contains(&"crates/rete-proto/src/terminal.rs")
    );

    let no_mic = test_build_target("test-no-mic").unwrap();
    assert!(no_mic.exclusive_chunks.contains(&"module-media-mic"));
    assert!(
        no_mic
            .exclusive_code_paths
            .contains(&"client/src-tauri/src/host/mic/")
    );
    assert!(no_mic.shared_modules.contains(&"media.opus"));
    assert!(no_mic.shared_modules.contains(&"usb.dock"));
    assert!(no_mic.shared_dependencies.contains(&"opus"));
    assert!(no_mic.shared_dependencies.contains(&"airhand-dock"));
    assert!(no_mic.shared_artifacts.contains(&"client/src/lib/opus.ts"));
    assert!(
        no_mic
            .shared_artifacts
            .contains(&"client/src-tauri/src/host/dock.rs")
    );
    assert!(no_mic.exclusive_strings.contains(&"data-mic-surface"));
    assert!(no_mic.exclusive_strings.contains(&"rete-mic"));
    assert!(no_mic.exclusive_permissions.is_empty());
    assert_eq!(no_mic.shared_permissions.len(), 1);
    assert_eq!(no_mic.shared_permissions[0].permission, "Microphone");
    assert_eq!(no_mic.shared_permissions[0].shared_with, &["media.audio"]);

    // The checked-in frontend target list mirrors the Rust constants.
    for target in &TEST_BUILD_TARGETS {
        assert!(PILOT_TARGETS_JSON.contains(target.feature));
        assert!(PILOT_TARGETS_JSON.contains(target.module));
        assert!(PILOT_TARGETS_JSON.contains(target.cargo_workspace));
        for feature in target.cargo_features {
            assert!(PILOT_TARGETS_JSON.contains(feature));
        }
        for chunk in target.exclusive_chunks {
            assert!(PILOT_TARGETS_JSON.contains(chunk));
        }
        for path in target.exclusive_code_paths {
            assert!(PILOT_TARGETS_JSON.contains(path));
        }
        for module in target.shared_modules {
            assert!(PILOT_TARGETS_JSON.contains(module));
        }
    }
    // M0-17 oracle keeps six gate-strength test-build cells.
    for feature in ["test-no-terminal", "test-no-mic"] {
        for platform in ["windows", "macos", "linux"] {
            let cell_id = format!("{feature}-{platform}");
            assert!(
                ORACLE_JSON.contains(&cell_id),
                "missing oracle cell {cell_id}"
            );
        }
    }
}

#[test]
fn mic_permission_is_shared_with_media_audio_and_not_mic_exclusive() {
    let manifests = manifests();
    assert_eq!(
        exclusive_permissions(&manifests, "test-no-terminal"),
        Vec::new()
    );
    assert_eq!(exclusive_permissions(&manifests, "test-no-mic"), Vec::new());

    let mic = manifest(&manifests, "media.mic");
    let audio = manifest(&manifests, "media.audio");
    for grant in &mic.permissions {
        let shared = audio.permissions.iter().any(|candidate| {
            candidate.permission == grant.permission
                && candidate
                    .roles
                    .iter()
                    .any(|role| grant.roles.contains(role))
                && candidate
                    .platforms
                    .iter()
                    .any(|platform| grant.platforms.contains(platform))
        });
        assert!(shared, "{:?} must be shared with media.audio", grant);
    }
    // media.mic has no permission that is absent from media.audio, so the
    // canonical Microphone permission remains in test-no-mic.
    assert!(
        mic.permissions
            .iter()
            .all(|grant| grant.permission == Permission::Microphone)
    );
    assert!(
        audio
            .permissions
            .iter()
            .any(|grant| grant.permission == Permission::Microphone)
    );
}

#[test]
fn pilot_modules_enter_capability_advertisements() {
    let manifests = manifests();
    // Host advertisements: terminal (ext 12, actions open-shell/send-input/resize)
    // and mic (ext 2, action receive) are both present on desktop platforms.
    for platform in [Platform::Windows, Platform::Macos, Platform::Linux] {
        let ad = generate_seed_advertisement(AdvertiseRole::Host, platform).unwrap();
        let terminal = ad
            .items
            .iter()
            .find(|item| item.extension_id == 12)
            .unwrap_or_else(|| panic!("terminal missing from host {platform:?} ad"));
        assert_eq!(terminal.roles & 1, 1);
        assert_eq!(terminal.actions_host, 0b111);
        assert_eq!(terminal.actions_controller, 0);
        assert_eq!(terminal.wire_min, 1);
        assert_eq!(terminal.wire_max, 1);
        let mic = ad
            .items
            .iter()
            .find(|item| item.extension_id == 2)
            .unwrap_or_else(|| panic!("media.mic missing from host {platform:?} ad"));
        assert_eq!(mic.roles & 1, 1);
        assert_eq!(mic.actions_host, 0b1);
        assert_eq!(mic.actions_controller, 0);
    }
    // Controller advertisements: mic (action send) is present; terminal has no
    // controller action table and is omitted from controller advertisements.
    for platform in [Platform::Windows, Platform::Macos, Platform::Linux] {
        let ad = generate_seed_advertisement(AdvertiseRole::Controller, platform).unwrap();
        let mic = ad
            .items
            .iter()
            .find(|item| item.extension_id == 2)
            .unwrap_or_else(|| panic!("media.mic missing from controller {platform:?} ad"));
        assert_eq!(mic.roles & 2, 2);
        assert_eq!(mic.actions_host, 0);
        assert_eq!(mic.actions_controller, 0b10);
        assert!(
            ad.items.iter().all(|item| item.extension_id != 12),
            "terminal must not be advertised by controller"
        );
    }
    let controller_web =
        generate_seed_advertisement(AdvertiseRole::Controller, Platform::Web).unwrap();
    assert!(
        controller_web
            .items
            .iter()
            .all(|item| item.extension_id != 2)
    );

    // Disabled (toggle or policy) modules stay advertised with zero bits; a
    // test build that omits the module removes the item entirely.
    for target in &TEST_BUILD_TARGETS {
        let module = target.module;
        let disabled = generate_advertisement(
            AdvertiseRole::Host,
            Platform::Windows,
            &manifests,
            |_, manifest| {
                if manifest.id.as_str() == module {
                    ModuleAdvertiseState::DISABLED
                } else {
                    ModuleAdvertiseState::ACTIVE
                }
            },
        )
        .unwrap();
        let extension = if module == "terminal" { 12 } else { 2 };
        let item = disabled
            .items
            .iter()
            .find(|item| item.extension_id == extension)
            .unwrap_or_else(|| panic!("{module} must remain advertised when disabled"));
        assert_eq!(item.actions_host, 0);
        assert_eq!(item.actions_controller, 0);

        let omitted = generate_advertisement(
            AdvertiseRole::Host,
            Platform::Windows,
            &manifests,
            |_, manifest| {
                if manifest.id.as_str() == module {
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
            omitted
                .items
                .iter()
                .all(|item| item.extension_id != extension),
            "{module} must be omitted by {}",
            target.feature
        );
    }
}

#[test]
fn terminal_and_mic_enter_decision_input_assembly() {
    let manifests = manifests();
    assert_eq!(INPUT_KINDS.len(), 11);
    assert!(INPUT_KINDS.contains(&rete_module::assembly::InputKind::SessionMode));

    // Terminal standalone request allows through all eleven input kinds.
    let terminal = pilot_request(&manifests, "terminal");
    expect_allow(&terminal);

    // N7: a Desktop request for terminal is forbidden, and view-only lock
    // refuses the standalone terminal session.
    let mut desktop_terminal = pilot_request(&manifests, "terminal");
    desktop_terminal.session.admission.requested_mode = SessionMode::Desktop;
    expect_deny(&desktop_terminal, ReasonCode::SessionModeForbidden);
    let mut locked_terminal = pilot_request(&manifests, "terminal");
    locked_terminal.session.admission.host_view_only = true;
    expect_deny(&locked_terminal, ReasonCode::SessionModeForbidden);

    // Layer 1, 2, 3, 5 and audit inputs affect terminal decisions.
    let mut excluded = pilot_request(&manifests, "terminal");
    excluded.profile_seed = ProfileSeed::Excluded;
    expect_deny(&excluded, ReasonCode::NotIncluded);
    let mut disabled = pilot_request(&manifests, "terminal");
    disabled.runtime_toggle = RuntimeToggle::Disabled;
    expect_deny(&disabled, ReasonCode::DisabledLocal);
    let mut denied = pilot_request(&manifests, "terminal");
    denied.local_policy = PolicyAction::Deny;
    expect_deny(&denied, ReasonCode::PolicyDenied);
    let mut unsupported = pilot_request(&manifests, "terminal");
    unsupported.capability = CapabilityResult::Unsupported;
    expect_deny(&unsupported, ReasonCode::PeerUnsupported);
    let mut no_audit = pilot_request(&manifests, "terminal");
    no_audit.audit = AuditAvailability::Unavailable;
    expect_deny(&no_audit, ReasonCode::AuditUnavailable);

    // Mic mid-session toggle on Desktop and Extension, with permission input
    // and shared media.opus/usb.dock dependency closure.
    let mic_manifest = manifest(&manifests, "media.mic");
    for mode in [SessionMode::Desktop, SessionMode::Extension] {
        let mut request = AssemblyRequest::new(mic_manifest);
        request.session.admission.requested_mode = mode;
        request.permissions = PermissionInput::new(Platform::Windows, &[Permission::Microphone]);
        request.dependencies = build_dependency_closure(
            &manifests,
            "media.mic",
            Role::Host,
            Platform::Windows,
            &[RuntimePath::UsbDevicePath],
        )
        .expect("mic closure builds")
        .root_inputs(&mut |_| Decision::allow(DecisionConstraints::unconstrained()));
        expect_allow(&request);
        // Missing permission denies the mic request.
        request.permissions = PermissionInput::new(Platform::Windows, &[]);
        expect_deny(&request, ReasonCode::PlatformUnavailable);
    }
    let mut mic_terminal = AssemblyRequest::new(mic_manifest);
    mic_terminal.session.admission.requested_mode = SessionMode::Terminal;
    expect_deny(&mic_terminal, ReasonCode::SessionModeForbidden);

    // usb.dock is only in the Windows host closure when the USB device path
    // runtime condition applies; denying it yields dependency_unavailable.
    let windows_closure = build_dependency_closure(
        &manifests,
        "media.mic",
        Role::Host,
        Platform::Windows,
        &[RuntimePath::UsbDevicePath],
    )
    .expect("windows mic closure");
    let modules: BTreeSet<String> = windows_closure
        .nodes
        .iter()
        .map(|node| node.module.as_str().to_owned())
        .collect();
    assert!(modules.contains("media.opus"));
    assert!(modules.contains("usb.dock"));
    let mut denied_dep = AssemblyRequest::new(mic_manifest);
    denied_dep.permissions = PermissionInput::new(Platform::Windows, &[Permission::Microphone]);
    denied_dep.dependencies = windows_closure.root_inputs(&mut |node| {
        if node.module.as_str() == "usb.dock" {
            Decision::deny(ReasonCode::DisabledLocal)
        } else {
            Decision::allow(DecisionConstraints::unconstrained())
        }
    });
    expect_deny(&denied_dep, ReasonCode::DependencyUnavailable);

    let macos_closure =
        build_dependency_closure(&manifests, "media.mic", Role::Host, Platform::Macos, &[])
            .expect("macos mic closure");
    let mac_modules: BTreeSet<String> = macos_closure
        .nodes
        .iter()
        .map(|node| node.module.as_str().to_owned())
        .collect();
    assert!(mac_modules.contains("media.opus"));
    assert!(!mac_modules.contains("usb.dock"));

    // Mic policy and audit inputs are assembled the same way as any risky module.
    let mut mic_denied = AssemblyRequest::new(mic_manifest);
    mic_denied.local_policy = PolicyAction::Deny;
    expect_deny(&mic_denied, ReasonCode::PolicyDenied);
    let mut mic_no_audit = AssemblyRequest::new(mic_manifest);
    mic_no_audit.audit = AuditAvailability::Unavailable;
    expect_deny(&mic_no_audit, ReasonCode::AuditUnavailable);

    // Entitlement layer passes free pilot modules; only ui.branding is paid.
    for id in ["terminal", "media.mic"] {
        let mut request = pilot_request(&manifests, id);
        request.entitlement = EntitlementState::Absent;
        expect_allow(&request);
    }
    // SessionGateInput policy narrowing applies only inside declared modes.
    let mut narrowed = AssemblyRequest::new(mic_manifest);
    narrowed.session = SessionGateInput {
        admission: SessionAdmissionInput::desktop(),
        policy_narrowing: Some(&[SessionMode::Terminal]),
    };
    expect_deny(&narrowed, ReasonCode::SessionModeForbidden);
}
