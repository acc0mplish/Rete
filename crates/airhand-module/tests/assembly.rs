//! M0-24 decision input assembly adapter tests.
//!
//! The first denominator is the eleven judgment input kinds listed by
//! `INPUT_KINDS`. The session tests cover declared-mode rejection, view-only
//! downgrade, the N7 Desktop terminal ban, policy narrowing and the PRD-2
//! per-mode capability matrix regression.

#[allow(unused_imports)]
mod common;

use airhand_module::assembly::{
    AssemblyRequest, CapabilityResult, ClosureError, INPUT_KINDS, IdentityInput, InputKind,
    ModuleModeInput, PermissionInput, PolicyResultInput, ProfileSeed, PureSessionModeGate,
    RuntimeToggle, SessionAdmission, SessionAdmissionInput, SessionModeEnforcement, SessionRefusal,
    assemble, assemble_prewarm, build_dependency_closure, module_is_session_gated,
    permissions_available,
};
use airhand_module::constraints::Constraints;
use airhand_module::decision::{
    AudiencePolicy, AuditAvailability, Decision, DecisionInput, DependencyCondition,
    DependencyInput, EntitlementState, Evaluation, PolicyAction, StalePolicyState, evaluate,
};
use airhand_module::identity::{
    DeviceRole, RegistrationVerifyContext, VerifiedRegistration, pin_org_key_from_admin_channel,
    verify_registration_proof,
};
use airhand_module::manifest::seeds::seed_manifests;
use airhand_module::manifest::{
    ModuleManifest, Permission, Platform, Role, RuntimePath, SessionMode,
};
use airhand_module::reason::ReasonCode;
use common::{FixtureCrypto, NOW, TestApprovalChannel, org_a, pk_b, signed_fixture_proof};

type Check = Box<dyn Fn()>;

fn manifest_set() -> Vec<ModuleManifest> {
    seed_manifests()
}

fn manifest<'a>(manifests: &'a [ModuleManifest], id: &str) -> &'a ModuleManifest {
    manifests
        .iter()
        .find(|manifest| manifest.id.as_str() == id)
        .unwrap_or_else(|| panic!("missing seed manifest {id}"))
}

fn eval(request: &AssemblyRequest<'_>) -> Evaluation {
    evaluate(&assemble(request)).expect("assembled decision input is valid")
}

fn expect_deny(request: &AssemblyRequest<'_>, reason: ReasonCode) -> Evaluation {
    let result = eval(request);
    assert_eq!(result.decision, Decision::deny(reason));
    assert_eq!(result.display_reason, Some(reason));
    result
}

fn expect_allow(request: &AssemblyRequest<'_>, constraints: Constraints) -> Evaluation {
    let result = eval(request);
    assert_eq!(result.decision, Decision::allow(constraints));
    assert_eq!(result.display_reason, None);
    assert!(result.input_failures.is_empty());
    result
}

fn terminal_request<'a>(manifests: &'a [ModuleManifest]) -> AssemblyRequest<'a> {
    let mut request = AssemblyRequest::new(manifest(manifests, "terminal"));
    request.session.admission.requested_mode = SessionMode::Terminal;
    request
}

fn verified_fixture() -> VerifiedRegistration {
    let pin = pin_org_key_from_admin_channel(
        &FixtureCrypto,
        &TestApprovalChannel {
            approved: Some((org_a(), pk_b())),
        },
    )
    .expect("approval channel pins organization key");
    verify_registration_proof(
        &FixtureCrypto,
        signed_fixture_proof(&pk_b()),
        &RegistrationVerifyContext {
            now: NOW,
            pin: Some(&pin),
            expected_approval_code: None,
        },
    )
    .expect("fixture proof verifies")
}

fn with_policy_narrowing<'a>(request: &mut AssemblyRequest<'a>, narrowing: &'a [SessionMode]) {
    request.session.policy_narrowing = Some(narrowing);
}

fn input_kind_cells() -> Vec<(InputKind, Check)> {
    vec![
        (
            InputKind::ProfileSeed,
            Box::new(|| {
                let manifests = manifest_set();
                let mut request = AssemblyRequest::new(manifest(&manifests, "session.direct"));
                request.profile_seed = ProfileSeed::Excluded;
                expect_deny(&request, ReasonCode::NotIncluded);
                request.profile_seed = ProfileSeed::Included;
                expect_allow(&request, Constraints::unconstrained());
            }),
        ),
        (
            InputKind::RuntimeToggle,
            Box::new(|| {
                let manifests = manifest_set();
                let mut request = AssemblyRequest::new(manifest(&manifests, "session.direct"));
                request.runtime_toggle = RuntimeToggle::Disabled;
                expect_deny(&request, ReasonCode::DisabledLocal);
                request.runtime_toggle = RuntimeToggle::Enabled;
                expect_allow(&request, Constraints::unconstrained());
            }),
        ),
        (
            InputKind::HostLocalPolicy,
            Box::new(|| {
                let manifests = manifest_set();
                let mut request = AssemblyRequest::new(manifest(&manifests, "session.direct"));
                request.local_policy = PolicyAction::Deny;
                expect_deny(&request, ReasonCode::PolicyDenied);
                request.local_policy = PolicyAction::Allow;
                expect_allow(&request, Constraints::unconstrained());
            }),
        ),
        (
            InputKind::PlatformPermission,
            Box::new(|| {
                let manifests = manifest_set();
                let mic = manifest(&manifests, "media.mic");
                let mut request = AssemblyRequest::new(mic);
                request.permissions = PermissionInput::new(Platform::Macos, &[]);
                expect_deny(&request, ReasonCode::PlatformUnavailable);
                request.permissions =
                    PermissionInput::new(Platform::Macos, &[Permission::Microphone]);
                expect_allow(&request, Constraints::unconstrained());
                assert!(!permissions_available(
                    mic,
                    Role::Host,
                    Platform::Macos,
                    &[]
                ));
                assert!(!permissions_available(
                    mic,
                    Role::Controller,
                    Platform::Macos,
                    &[]
                ));
                assert!(permissions_available(
                    mic,
                    Role::Host,
                    Platform::Server,
                    &[]
                ));
            }),
        ),
        (
            InputKind::SessionMode,
            Box::new(|| {
                let manifests = manifest_set();
                let mic = manifest(&manifests, "media.mic");
                let mut request = AssemblyRequest::new(mic);
                request.session.admission.requested_mode = SessionMode::Terminal;
                expect_deny(&request, ReasonCode::SessionModeForbidden);
                request.session.admission.requested_mode = SessionMode::Desktop;
                expect_allow(&request, Constraints::unconstrained());
            }),
        ),
        (
            InputKind::DependencyClosure,
            Box::new(|| {
                let manifests = manifest_set();
                let mic = manifest(&manifests, "media.mic");
                let closure = build_dependency_closure(
                    &manifests,
                    "media.mic",
                    Role::Host,
                    Platform::Windows,
                    &[RuntimePath::UsbDevicePath],
                )
                .expect("closure builds");
                let mut request = AssemblyRequest::new(mic);
                request.permissions =
                    PermissionInput::new(Platform::Windows, &[Permission::Microphone]);
                request.dependencies =
                    closure.root_inputs(&mut |node| match node.module.as_str() {
                        "media.opus" => Decision::allow(Constraints::unconstrained()),
                        "usb.dock" => Decision::deny(ReasonCode::DisabledLocal),
                        other => panic!("unexpected dependency node {other}"),
                    });
                expect_deny(&request, ReasonCode::DependencyUnavailable);

                let runtime_excluded = build_dependency_closure(
                    &manifests,
                    "media.mic",
                    Role::Host,
                    Platform::Windows,
                    &[],
                )
                .expect("closure builds");
                let mut healthy = AssemblyRequest::new(mic);
                healthy.permissions =
                    PermissionInput::new(Platform::Windows, &[Permission::Microphone]);
                healthy.dependencies = runtime_excluded.root_inputs(&mut |node| {
                    assert_ne!(node.module.as_str(), "usb.dock");
                    Decision::allow(Constraints::unconstrained())
                });
                expect_allow(&healthy, Constraints::unconstrained());
            }),
        ),
        (
            InputKind::CapabilityResult,
            Box::new(|| {
                let manifests = manifest_set();
                let mut request = AssemblyRequest::new(manifest(&manifests, "session.direct"));
                request.capability = CapabilityResult::Unsupported;
                expect_deny(&request, ReasonCode::PeerUnsupported);
                request.capability = CapabilityResult::Supported;
                expect_allow(&request, Constraints::unconstrained());
            }),
        ),
        (
            InputKind::PolicyResult,
            Box::new(|| {
                let manifests = manifest_set();
                let terminal = manifest(&manifests, "terminal");
                let identity = verified_fixture();
                let mut request = terminal_request(&manifests);
                request.manifest = terminal;
                request.identity = IdentityInput::Registered {
                    registration: &identity,
                };
                request.policy = PolicyResultInput {
                    audiences: vec![AudiencePolicy::module_action(
                        "device-a",
                        PolicyAction::Deny,
                    )],
                    stale: StalePolicyState::Fresh,
                };
                expect_deny(&request, ReasonCode::PolicyDenied);

                request.policy = PolicyResultInput {
                    audiences: vec![AudiencePolicy::module_action(
                        "device-a",
                        PolicyAction::TimeLimited { expires_at: 900 },
                    )],
                    stale: StalePolicyState::Fresh,
                };
                let expected = Constraints::time_limited(900);
                expect_allow(&request, expected);

                request.policy = PolicyResultInput {
                    audiences: Vec::new(),
                    stale: StalePolicyState::ExpiredBeyondRetention,
                };
                expect_deny(&request, ReasonCode::PolicyDenied);
            }),
        ),
        (
            InputKind::EntitlementResult,
            Box::new(|| {
                let manifests = manifest_set();
                let branding = manifest(&manifests, "ui.branding");
                let mut request = AssemblyRequest::new(branding);
                request.subject.role = Role::Local;
                request.entitlement = EntitlementState::Valid;
                expect_allow(&request, Constraints::unconstrained());
                request.entitlement = EntitlementState::Absent;
                expect_deny(&request, ReasonCode::EntitlementRequired);
                request.entitlement = EntitlementState::Expired;
                expect_deny(&request, ReasonCode::EntitlementExpired);

                let mut direct = AssemblyRequest::new(manifest(&manifests, "session.direct"));
                direct.entitlement = EntitlementState::Absent;
                expect_allow(&direct, Constraints::unconstrained());
            }),
        ),
        (
            InputKind::AuditAvailability,
            Box::new(|| {
                let manifests = manifest_set();
                let mut terminal = terminal_request(&manifests);
                terminal.audit = AuditAvailability::Unavailable;
                expect_deny(&terminal, ReasonCode::AuditUnavailable);

                let mut direct = AssemblyRequest::new(manifest(&manifests, "session.direct"));
                direct.audit = AuditAvailability::Unavailable;
                expect_allow(&direct, Constraints::unconstrained());
            }),
        ),
        (
            InputKind::Identity,
            Box::new(|| {
                let manifests = manifest_set();
                let identity = verified_fixture();
                assert_eq!(identity.role(), DeviceRole::Both);
                let mut request = terminal_request(&manifests);
                request.policy = PolicyResultInput {
                    audiences: vec![AudiencePolicy::module_action(
                        "device-a",
                        PolicyAction::Deny,
                    )],
                    stale: StalePolicyState::Fresh,
                };
                request.identity = IdentityInput::Unregistered;
                expect_allow(&request, Constraints::unconstrained());
                assert!(!request.identity.is_registered());
                assert_eq!(request.identity.org_id(), None);

                request.identity = IdentityInput::Registered {
                    registration: &identity,
                };
                assert!(request.identity.is_registered());
                assert_eq!(request.identity.org_id(), Some(identity.org_id()));
                assert_eq!(request.identity.device_id(), Some(identity.device_id()));
                assert_eq!(
                    request
                        .identity
                        .group_membership()
                        .expect("registered membership")
                        .len(),
                    identity.groups().len()
                );
                expect_deny(&request, ReasonCode::PolicyDenied);

                // Unregistered devices use local policy only: org audience
                // bundles and their stale state do not apply.
                request.identity = IdentityInput::Unregistered;
                request.local_policy = PolicyAction::Allow;
                request.policy.stale = StalePolicyState::ExpiredBeyondRetention;
                expect_allow(&request, Constraints::unconstrained());
                request.identity = IdentityInput::Registered {
                    registration: &identity,
                };
                expect_deny(&request, ReasonCode::PolicyDenied);
            }),
        ),
    ]
}

#[test]
fn decision_input_kinds_denominator_11_all_pass() {
    let cells = input_kind_cells();
    assert_eq!(cells.len(), INPUT_KINDS.len());
    assert_eq!(cells.len(), 11);
    for kind in INPUT_KINDS {
        assert_eq!(
            kind.name(),
            match kind {
                InputKind::ProfileSeed => "profile_seed",
                InputKind::RuntimeToggle => "runtime_toggle",
                InputKind::HostLocalPolicy => "host_local_policy",
                InputKind::PlatformPermission => "platform_permission",
                InputKind::SessionMode => "session_mode",
                InputKind::DependencyClosure => "dependency_closure",
                InputKind::CapabilityResult => "capability_result",
                InputKind::PolicyResult => "policy_result",
                InputKind::EntitlementResult => "entitlement_result",
                InputKind::AuditAvailability => "audit_availability",
                InputKind::Identity => "identity",
            }
        );
        assert!(
            cells.iter().any(|(cell_kind, _)| *cell_kind == kind),
            "missing input kind cell {}",
            kind.name()
        );
    }
    for (kind, check) in cells {
        let _ = kind;
        check();
    }
}

#[test]
fn non_gated_modules_are_allowed_in_all_session_modes() {
    let manifests = manifest_set();
    let gate = PureSessionModeGate;
    for id in [
        "core.proto",
        "core.identity",
        "media.opus",
        "display.topology",
        "console.web",
        "agent.headless",
        "ui.branding",
    ] {
        let module = manifest(&manifests, id);
        assert!(
            !module_is_session_gated(module),
            "{id} is not an Optional Host/Controller module"
        );
        let empty: [SessionMode; 0] = [];
        for mode in SessionMode::ALL {
            assert!(
                gate.check_module(&ModuleModeInput::from_manifest(module, mode, None))
                    .is_allowed(),
                "{id} must allow non-gated mode {mode:?}"
            );
            assert!(
                gate.check_module(&ModuleModeInput::from_manifest(module, mode, Some(&empty)))
                    .is_allowed(),
                "{id} must not be narrowed by the session mode gate in {mode:?}"
            );
        }
    }
    for id in [
        "terminal",
        "media.mic",
        "display.virtual",
        "clipboard.files",
        "files.manager",
    ] {
        assert!(
            module_is_session_gated(manifest(&manifests, id)),
            "{id} is gated"
        );
    }

    let mut core_proto = AssemblyRequest::new(manifest(&manifests, "core.proto"));
    core_proto.session.admission.requested_mode = SessionMode::Terminal;
    expect_allow(&core_proto, Constraints::unconstrained());
    let mut opus = AssemblyRequest::new(manifest(&manifests, "media.opus"));
    opus.session.admission.requested_mode = SessionMode::Terminal;
    expect_allow(&opus, Constraints::unconstrained());
    let mut topology = AssemblyRequest::new(manifest(&manifests, "display.topology"));
    topology.subject.role = Role::Host;
    topology.session.admission.requested_mode = SessionMode::ViewOnly;
    expect_allow(&topology, Constraints::unconstrained());
    let mut branding = AssemblyRequest::new(manifest(&manifests, "ui.branding"));
    branding.subject.role = Role::Local;
    branding.session.admission.requested_mode = SessionMode::Terminal;
    expect_allow(&branding, Constraints::unconstrained());
}

#[test]
fn session_mode_outside_declaration_is_rejected() {
    assert_eq!(manifest_set().len(), 61);
    let manifests = manifest_set();
    let gate = PureSessionModeGate;

    let mic = manifest(&manifests, "media.mic");
    let denied = gate.check_module(&ModuleModeInput {
        module: &mic.id,
        declared_modes: &mic.session_modes,
        gated: module_is_session_gated(mic),
        effective_mode: SessionMode::Terminal,
        policy_narrowing: None,
    });
    assert_eq!(
        denied,
        airhand_module::assembly::ModuleModeDecision::Deny {
            reason: ReasonCode::SessionModeForbidden
        }
    );

    let terminal = manifest(&manifests, "terminal");
    for mode in [
        SessionMode::Desktop,
        SessionMode::Application,
        SessionMode::Extension,
        SessionMode::ViewOnly,
        SessionMode::DeviceAction,
        SessionMode::ModuleStandalone,
    ] {
        assert_eq!(
            gate.check_module(&ModuleModeInput {
                module: &terminal.id,
                declared_modes: &terminal.session_modes,
                gated: module_is_session_gated(terminal),
                effective_mode: mode,
                policy_narrowing: None,
            }),
            airhand_module::assembly::ModuleModeDecision::Deny {
                reason: ReasonCode::SessionModeForbidden
            },
            "terminal must be forbidden in {mode:?}"
        );
    }
    assert!(
        gate.check_module(&ModuleModeInput {
            module: &terminal.id,
            declared_modes: &terminal.session_modes,
            gated: module_is_session_gated(terminal),
            effective_mode: SessionMode::Terminal,
            policy_narrowing: None,
        })
        .is_allowed()
    );

    let files = manifest(&manifests, "files.manager");
    assert!(
        gate.check_module(&ModuleModeInput {
            module: &files.id,
            declared_modes: &files.session_modes,
            gated: module_is_session_gated(files),
            effective_mode: SessionMode::ModuleStandalone,
            policy_narrowing: None,
        })
        .is_allowed()
    );
    let recording = manifest(&manifests, "session.recording");
    assert_eq!(
        gate.check_module(&ModuleModeInput {
            module: &recording.id,
            declared_modes: &recording.session_modes,
            gated: module_is_session_gated(recording),
            effective_mode: SessionMode::ModuleStandalone,
            policy_narrowing: None,
        }),
        airhand_module::assembly::ModuleModeDecision::Deny {
            reason: ReasonCode::SessionModeForbidden
        }
    );

    let mut request = AssemblyRequest::new(&manifests[0]);
    request.manifest = &terminal;
    request.session.admission.requested_mode = SessionMode::Desktop;
    expect_deny(&request, ReasonCode::SessionModeForbidden);
}

#[test]
fn view_only_downgrade_is_enforced() {
    let manifests = manifest_set();
    let gate = PureSessionModeGate;
    let mut admission = SessionAdmissionInput::desktop();
    admission.host_view_only = true;
    assert_eq!(
        gate.admit(&admission),
        SessionAdmission::Open {
            effective_mode: SessionMode::ViewOnly,
            downgraded_from: Some(SessionMode::Desktop),
        }
    );
    let effective = gate.admit(&admission).effective_mode().unwrap();
    assert_eq!(effective, SessionMode::ViewOnly);

    let audio = manifest(&manifests, "media.audio");
    assert!(
        gate.check_module(&ModuleModeInput {
            module: &audio.id,
            declared_modes: &audio.session_modes,
            gated: module_is_session_gated(audio),
            effective_mode: effective,
            policy_narrowing: None,
        })
        .is_allowed()
    );
    let direct = manifest(&manifests, "session.direct");
    assert!(
        gate.check_module(&ModuleModeInput {
            module: &direct.id,
            declared_modes: &direct.session_modes,
            gated: module_is_session_gated(direct),
            effective_mode: effective,
            policy_narrowing: None,
        })
        .is_allowed()
    );
    for id in [
        "media.mic",
        "media.camera",
        "input.gamepad",
        "clipboard.files",
        "terminal",
    ] {
        let module = manifest(&manifests, id);
        assert_eq!(
            gate.check_module(&ModuleModeInput {
                module: &module.id,
                declared_modes: &module.session_modes,
                gated: module_is_session_gated(module),
                effective_mode: effective,
                policy_narrowing: None,
            }),
            airhand_module::assembly::ModuleModeDecision::Deny {
                reason: ReasonCode::SessionModeForbidden
            },
            "{id} must be forbidden in downgraded view-only mode"
        );
    }
    let virtual_display = manifest(&manifests, "display.virtual");
    assert_eq!(
        gate.check_module(&ModuleModeInput {
            module: &virtual_display.id,
            declared_modes: &virtual_display.session_modes,
            gated: module_is_session_gated(virtual_display),
            effective_mode: effective,
            policy_narrowing: None,
        }),
        airhand_module::assembly::ModuleModeDecision::Deny {
            reason: ReasonCode::SessionModeForbidden
        }
    );

    let mut locked_terminal = SessionAdmissionInput::desktop();
    locked_terminal.requested_mode = SessionMode::Terminal;
    locked_terminal.host_view_only = true;
    assert_eq!(
        gate.admit(&locked_terminal),
        SessionAdmission::Refused(SessionRefusal::TerminalUnavailable)
    );
    for (mode, refusal) in [
        (
            SessionMode::Application,
            SessionRefusal::ApplicationUnavailable,
        ),
        (SessionMode::Extension, SessionRefusal::ExtensionUnavailable),
        (SessionMode::DeviceAction, SessionRefusal::ViewOnlyLocked),
        (
            SessionMode::ModuleStandalone,
            SessionRefusal::ViewOnlyLocked,
        ),
    ] {
        let mut input = SessionAdmissionInput::desktop();
        input.requested_mode = mode;
        input.host_view_only = true;
        assert_eq!(gate.admit(&input), SessionAdmission::Refused(refusal));
    }

    let mut request = AssemblyRequest::new(audio);
    request.session.admission.host_view_only = true;
    expect_allow(&request, Constraints::unconstrained());
    request.manifest = manifest(&manifests, "media.mic");
    expect_deny(&request, ReasonCode::SessionModeForbidden);
}

#[test]
fn desktop_terminal_ban_n7_is_always_enforced() {
    let manifests = manifest_set();
    let gate = PureSessionModeGate;
    let terminal = manifest(&manifests, "terminal");
    let desktop_declared = [SessionMode::Desktop, SessionMode::Terminal];
    assert_eq!(
        gate.check_module(&ModuleModeInput {
            module: &terminal.id,
            declared_modes: &desktop_declared,
            gated: module_is_session_gated(terminal),
            effective_mode: SessionMode::Desktop,
            policy_narrowing: None,
        }),
        airhand_module::assembly::ModuleModeDecision::Deny {
            reason: ReasonCode::SessionModeForbidden
        }
    );

    let mut request = AssemblyRequest::new(terminal);
    request.session.admission = SessionAdmissionInput {
        requested_mode: SessionMode::Desktop,
        host_view_only: false,
        support: Default::default(),
    };
    expect_deny(&request, ReasonCode::SessionModeForbidden);
    request.session.admission.requested_mode = SessionMode::Terminal;
    expect_allow(&request, Constraints::unconstrained());

    let mut desktop = SessionAdmissionInput::desktop();
    desktop.host_view_only = false;
    assert_eq!(
        gate.admit(&desktop),
        SessionAdmission::Open {
            effective_mode: SessionMode::Desktop,
            downgraded_from: None,
        }
    );
}

#[test]
fn policy_can_only_narrow_the_session_mode_gate() {
    let manifests = manifest_set();
    let gate = PureSessionModeGate;
    let mic = manifest(&manifests, "media.mic");
    let extension_only = [SessionMode::Extension];
    let desktop_only = [SessionMode::Desktop];
    let terminal_only = [SessionMode::Terminal];

    assert!(
        gate.check_module(&ModuleModeInput {
            module: &mic.id,
            declared_modes: &mic.session_modes,
            gated: module_is_session_gated(mic),
            effective_mode: SessionMode::Extension,
            policy_narrowing: Some(&extension_only),
        })
        .is_allowed()
    );
    assert_eq!(
        gate.check_module(&ModuleModeInput {
            module: &mic.id,
            declared_modes: &mic.session_modes,
            gated: module_is_session_gated(mic),
            effective_mode: SessionMode::Extension,
            policy_narrowing: Some(&desktop_only),
        }),
        airhand_module::assembly::ModuleModeDecision::Deny {
            reason: ReasonCode::SessionModeForbidden
        }
    );
    assert_eq!(
        gate.check_module(&ModuleModeInput {
            module: &mic.id,
            declared_modes: &mic.session_modes,
            gated: module_is_session_gated(mic),
            effective_mode: SessionMode::Terminal,
            policy_narrowing: Some(&terminal_only),
        }),
        airhand_module::assembly::ModuleModeDecision::Deny {
            reason: ReasonCode::SessionModeForbidden
        }
    );

    let mut request = AssemblyRequest::new(mic);
    request.subject.role = Role::Controller;
    request.permissions = PermissionInput::all_granted(Platform::Macos);
    request.session.admission.requested_mode = SessionMode::Extension;
    let narrow = [SessionMode::Desktop];
    with_policy_narrowing(&mut request, &narrow);
    expect_deny(&request, ReasonCode::SessionModeForbidden);
}

#[test]
fn dependency_closure_is_role_scoped_and_transitive() {
    let manifests = manifest_set();

    let mic_closure = build_dependency_closure(
        &manifests,
        "media.mic",
        Role::Host,
        Platform::Windows,
        &[RuntimePath::UsbDevicePath],
    )
    .expect("closure builds");
    assert_eq!(mic_closure.root.module.as_str(), "media.mic");
    assert_eq!(mic_closure.root.role, Role::Host);
    let active: Vec<_> = mic_closure
        .edges
        .iter()
        .map(|edge| (edge.to.module.as_str(), edge.condition))
        .collect();
    assert!(active.contains(&("media.opus", DependencyCondition::Active)));
    assert!(active.contains(&("usb.dock", DependencyCondition::Active)));
    assert!(
        mic_closure
            .edges
            .iter()
            .all(|edge| edge.to.role == Role::Host)
    );

    let runtime_excluded =
        build_dependency_closure(&manifests, "media.mic", Role::Host, Platform::Windows, &[])
            .expect("closure builds");
    let usb_edge = runtime_excluded
        .edges
        .iter()
        .find(|edge| edge.to.module.as_str() == "usb.dock")
        .expect("usb edge exists");
    assert_eq!(
        usb_edge.condition,
        DependencyCondition::ExcludedByRuntimeCondition
    );
    let inputs = runtime_excluded.root_inputs(&mut |node| {
        assert_ne!(node.module.as_str(), "usb.dock");
        Decision::allow(Constraints::unconstrained())
    });
    assert!(inputs.iter().any(|input| {
        input.module.as_str() == "usb.dock"
            && input.condition == DependencyCondition::ExcludedByRuntimeCondition
    }));

    let build_excluded = build_dependency_closure(
        &manifests,
        "input.gamepad",
        Role::Host,
        Platform::Macos,
        &[],
    )
    .expect("closure builds");
    assert!(
        build_excluded
            .edges
            .iter()
            .all(|edge| edge.condition == DependencyCondition::ExcludedByBuildCondition)
    );

    let transitive = build_dependency_closure(
        &manifests,
        "core.ui-shell",
        Role::Local,
        Platform::Macos,
        &[],
    )
    .expect("closure builds");
    let node_names: Vec<_> = transitive
        .nodes
        .iter()
        .map(|node| (node.module.as_str(), node.role))
        .collect();
    assert!(node_names.contains(&("core.ui-shell", Role::Local)));
    assert!(node_names.contains(&("core.controller", Role::Controller)));
    assert!(node_names.contains(&("codec.riv", Role::Controller)));
    assert!(node_names.contains(&("session.diagnostics", Role::Controller)));
    assert!(node_names.contains(&("media.metal-decode", Role::Controller)));
    assert!(
        transitive
            .edges
            .iter()
            .any(|edge| edge.from.module.as_str() == "core.ui-shell"
                && edge.to.module.as_str() == "core.controller"
                && edge.to.role == Role::Controller)
    );

    let linux = build_dependency_closure(
        &manifests,
        "core.ui-shell",
        Role::Local,
        Platform::Linux,
        &[],
    )
    .expect("closure builds");
    assert!(
        !linux
            .nodes
            .iter()
            .any(|node| node.module.as_str() == "media.metal-decode")
    );
    assert!(
        linux
            .edges
            .iter()
            .any(|edge| edge.to.module.as_str() == "media.metal-decode"
                && edge.condition == DependencyCondition::ExcludedByBuildCondition)
    );

    let dependency_with_constraints = DependencyInput {
        module: "media.opus".into(),
        condition: DependencyCondition::Active,
        decision: Decision::allow(Constraints::time_limited(42)),
    };
    let mut request = AssemblyRequest::new(manifest(&manifests, "media.mic"));
    request.permissions = PermissionInput::new(Platform::Windows, &[Permission::Microphone]);
    request.dependencies = vec![dependency_with_constraints];
    expect_allow(&request, Constraints::time_limited(42));

    let missing =
        build_dependency_closure(&manifests, "not.a.module", Role::Host, Platform::Macos, &[])
            .expect_err("unknown root manifest is rejected");
    assert_eq!(
        missing,
        ClosureError::ManifestNotFound("not.a.module".into())
    );
}

#[test]
fn prewarm_assembles_pure_inputs_without_session_side_effects() {
    let manifests = manifest_set();
    let mut direct = AssemblyRequest::new(manifest(&manifests, "session.direct"));
    let mut terminal = terminal_request(&manifests);
    terminal.audit = AuditAvailability::Available;
    let requests = [direct.clone(), terminal.clone()];
    let prewarmed = assemble_prewarm(&requests);
    assert_eq!(prewarmed.len(), 2);
    assert_eq!(prewarmed[0], assemble(&direct));
    assert_eq!(prewarmed[1], assemble(&terminal));

    direct.session.admission.requested_mode = SessionMode::ViewOnly;
    terminal.session.admission.requested_mode = SessionMode::Desktop;
    let results: Vec<DecisionInput> = assemble_prewarm(&[direct, terminal]);
    assert!(results[0].conditions.session_mode_forbidden == false);
    assert!(results[1].conditions.session_mode_forbidden == true);

    let mut base = AssemblyRequest::new(manifest(&manifests, "files.manager"));
    base.base_constraints = Constraints::unconstrained().with_subsession_limit(2);
    let assembled = assemble(&base);
    assert_eq!(assembled.base_constraints.subsession_limit, 2);
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Feature {
    Terminal,
    Mic,
    Camera,
    Gamepad,
    Clipboard,
    Audio,
    Direct,
    Envelope,
}

const FEATURES: [Feature; 8] = [
    Feature::Terminal,
    Feature::Mic,
    Feature::Camera,
    Feature::Gamepad,
    Feature::Clipboard,
    Feature::Audio,
    Feature::Direct,
    Feature::Envelope,
];

fn feature_module(feature: Feature) -> &'static str {
    match feature {
        Feature::Terminal => "terminal",
        Feature::Mic => "media.mic",
        Feature::Camera => "media.camera",
        Feature::Gamepad => "input.gamepad",
        Feature::Clipboard => "clipboard.files",
        Feature::Audio => "media.audio",
        Feature::Direct => "session.direct",
        Feature::Envelope => "files.manager",
    }
}

/// PRD-2 section 8 SessionMode x module matrix, written independently from the
/// frozen table in the PRD.
const PRD2_MATRIX: [(SessionMode, [bool; 8]); 7] = [
    (
        SessionMode::Desktop,
        [false, true, true, true, true, true, true, true],
    ),
    (
        SessionMode::Terminal,
        [true, false, false, false, false, false, true, false],
    ),
    (
        SessionMode::Application,
        [false, false, false, false, true, false, true, false],
    ),
    (
        SessionMode::Extension,
        [false, true, false, true, true, true, true, false],
    ),
    (
        SessionMode::ViewOnly,
        [false, false, false, false, false, true, true, false],
    ),
    (
        SessionMode::DeviceAction,
        [false, false, false, false, false, false, false, false],
    ),
    (
        SessionMode::ModuleStandalone,
        [false, false, false, false, false, false, false, true],
    ),
];

/// Current gate allowed features by mode from code inspection (PRD-2 matrix
/// commentary). Allowed cells here must never shrink.
const CURRENT_ALLOWED: [(SessionMode, &[Feature]); 7] = [
    (
        SessionMode::Desktop,
        &[
            Feature::Mic,
            Feature::Camera,
            Feature::Gamepad,
            Feature::Clipboard,
            Feature::Audio,
            Feature::Direct,
            Feature::Envelope,
        ],
    ),
    (SessionMode::Terminal, &[Feature::Terminal, Feature::Direct]),
    (
        SessionMode::Application,
        &[Feature::Clipboard, Feature::Direct],
    ),
    (
        SessionMode::Extension,
        &[
            Feature::Mic,
            Feature::Gamepad,
            Feature::Clipboard,
            Feature::Audio,
            Feature::Direct,
        ],
    ),
    (SessionMode::ViewOnly, &[Feature::Audio, Feature::Direct]),
    (SessionMode::DeviceAction, &[]),
    (SessionMode::ModuleStandalone, &[Feature::Envelope]),
];

#[test]
fn prd2_matrix_allowed_cells_match_session_mode_gate() {
    let manifests = manifest_set();
    let gate = PureSessionModeGate;
    for (mode, expected) in PRD2_MATRIX {
        for (index, feature) in FEATURES.into_iter().enumerate() {
            let module = manifest(&manifests, feature_module(feature));
            let decision = gate.check_module(&ModuleModeInput {
                module: &module.id,
                declared_modes: &module.session_modes,
                gated: module_is_session_gated(module),
                effective_mode: mode,
                policy_narrowing: None,
            });
            assert_eq!(
                decision.is_allowed(),
                expected[index],
                "{feature:?} in {mode:?}"
            );
        }
    }
}

#[test]
fn current_per_mode_allowed_features_are_not_reduced() {
    let manifests = manifest_set();
    let gate = PureSessionModeGate;
    for (mode, allowed) in CURRENT_ALLOWED {
        for feature in allowed {
            let module = manifest(&manifests, feature_module(*feature));
            assert!(
                gate.check_module(&ModuleModeInput {
                    module: &module.id,
                    declared_modes: &module.session_modes,
                    gated: module_is_session_gated(module),
                    effective_mode: mode,
                    policy_narrowing: None,
                })
                .is_allowed(),
                "regression: {feature:?} was allowed in {mode:?}"
            );
        }
    }
    let extension_mic = manifest(&manifests, "media.mic");
    let extension_gamepad = manifest(&manifests, "input.gamepad");
    for module in [extension_mic, extension_gamepad] {
        assert!(
            gate.check_module(&ModuleModeInput {
                module: &module.id,
                declared_modes: &module.session_modes,
                gated: module_is_session_gated(module),
                effective_mode: SessionMode::Extension,
                policy_narrowing: None,
            })
            .is_allowed()
        );
    }
    let standalone_files = manifest(&manifests, "files.manager");
    let standalone_ports = manifest(&manifests, "net.port-forward");
    for module in [standalone_files, standalone_ports] {
        assert!(
            gate.check_module(&ModuleModeInput {
                module: &module.id,
                declared_modes: &module.session_modes,
                gated: module_is_session_gated(module),
                effective_mode: SessionMode::ModuleStandalone,
                policy_narrowing: None,
            })
            .is_allowed()
        );
    }
}
