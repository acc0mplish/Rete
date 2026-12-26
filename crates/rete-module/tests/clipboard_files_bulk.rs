//! M2-01 clipboard.files bulk-module validation in the terminal/mic pilot
//! frame: seed registration, session-mode gating, capability advertisement
//! and disabled bits, decision assembly (free module, policy, approval,
//! read-only semantics, non-risky audit handling), dependency/policy-tag
//! sharing and profile/test-build classification.

use std::collections::BTreeSet;

use rete_module::advertisement::{
    AdvertiseRole, ModuleAdvertiseState, generate_advertisement, generate_seed_advertisement,
};
use rete_module::assembly::{
    AssemblyRequest, CapabilityResult, ModuleModeDecision, ModuleModeInput, PermissionInput,
    ProfileSeed, PureSessionModeGate, RuntimeToggle, SessionGateInput, SessionModeEnforcement,
    assemble, build_dependency_closure, module_is_session_gated,
};
use rete_module::constraints::Constraints as DecisionConstraints;
use rete_module::decision::Approver;
use rete_module::decision::{
    AuditAvailability, Decision, EntitlementState, PolicyAction, evaluate, is_risky,
};
use rete_module::manifest::seeds::seed_manifests;
use rete_module::manifest::{
    ModuleManifest, Permission, Platform, ReadOnlyKind, Role, SessionMode, Sharing,
};
use rete_module::pilot::pilot_mode_allowed;
use rete_module::policy::tag_modules;
use rete_module::profile::{BuildFeature, Profile, Stage, compute_seed};
use rete_module::reason::ReasonCode;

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
    evaluate(&assemble(request)).expect("assembled clipboard.files decision input is valid")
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

fn clipboard_request<'a>(manifests: &'a [ModuleManifest]) -> AssemblyRequest<'a> {
    AssemblyRequest::new(manifest(manifests, "clipboard.files"))
}

#[test]
fn clipboard_files_seed_registration_matches_prd_1_section_7_and_prd_2_appendices() {
    let manifests = manifests();
    let files = manifest(&manifests, "clipboard.files");

    assert_eq!(
        files.kind,
        rete_module::manifest::ModuleKind::Optional,
        "clipboard.files is an existing Optional module"
    );
    assert_eq!(files.roles, vec![Role::Host, Role::Controller]);
    assert_eq!(
        files.platforms.host,
        vec![
            Platform::Windows,
            Platform::Macos,
            Platform::Linux,
            Platform::Ios
        ]
    );
    assert_eq!(
        files.platforms.controller,
        vec![
            Platform::Windows,
            Platform::Macos,
            Platform::Linux,
            Platform::Android,
            Platform::Ios,
            Platform::Web
        ]
    );
    for role_platforms in [
        &files.platforms.relay,
        &files.platforms.agent,
        &files.platforms.local,
        &files.platforms.server,
    ] {
        assert!(
            role_platforms.is_empty(),
            "no non-host/controller platforms"
        );
    }
    assert!(
        files.entitlement.is_none(),
        "clipboard.files is a free module"
    );
    assert!(files.default_enabled);
    assert_eq!(files.sharing, Sharing::Shared);
    assert_eq!(files.read_only_semantics, Some(ReadOnlyKind::DownloadOnly));
    assert_eq!(files.policy_tags, vec!["file-transfer"]);
    assert_eq!(files.advertise_priority, 1);
    assert_eq!(
        files.session_modes,
        vec![
            SessionMode::Desktop,
            SessionMode::Application,
            SessionMode::Extension
        ]
    );

    let protocol = files
        .protocol
        .as_ref()
        .expect("clipboard.files declares capability advertisement");
    assert_eq!(protocol.extension_id, 11);
    assert_eq!(protocol.wire_min, 1);
    assert_eq!(protocol.wire_max, 1);
    assert_eq!(protocol.wire_security_floor, 1);
    assert!(
        protocol.lanes.is_empty(),
        "existing variant keeps its own file lane rules"
    );
    assert_eq!(protocol.max_frame_bytes, 0);
    assert_eq!(protocol.queue_bytes, 0);
    assert_eq!(protocol.max_subsessions, 0);
    assert_eq!(files.tombstone_extension_id, None);
    assert_eq!(files.advertised_actions.host, vec!["read", "write"]);
    assert_eq!(files.advertised_actions.controller, vec!["read", "write"]);
    assert!(files.actions.is_empty());
    assert!(files.commands.is_empty());
    assert!(files.config_keys.is_empty());
    assert_eq!(files.tombstone_extension_id, None);
    assert_eq!(
        files.protocol_variants,
        vec![
            "HostMsg::Files",
            "ControllerMsg::Files",
            "FileMsg::Offer",
            "FileMsg::Ready",
            "FileMsg::List",
            "FileMsg::Listing",
            "FileMsg::Fetch",
            "FileMsg::Credit",
            "FileMsg::Cancel",
            "FileMsg::Failed"
        ]
    );

    // The only build dependency is the shared clipboard.backend on each role.
    let deps: BTreeSet<(String, Role, Role)> = files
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
            ("clipboard.backend".to_owned(), Role::Host, Role::Host),
            (
                "clipboard.backend".to_owned(),
                Role::Controller,
                Role::Controller
            ),
        ])
    );
    for dep in &files.depends_on {
        assert!(dep.build_when.platforms.is_empty());
        assert!(dep.build_when.roles.is_empty());
        assert_eq!(dep.build_when.for_role, dep.for_role);
        assert_eq!(dep.runtime_when, None);
    }

    // FileAccess is declared only on the Host/Controller platform cells in
    // the frozen Permission table (Android is not a FileAccess cell).
    let permission_roles: BTreeSet<Role> = files
        .permissions
        .iter()
        .flat_map(|grant| grant.roles.iter().copied())
        .collect();
    assert_eq!(
        permission_roles,
        BTreeSet::from([Role::Host, Role::Controller])
    );
    for grant in &files.permissions {
        assert_eq!(grant.permission, Permission::FileAccess);
        assert_eq!(grant.roles.len(), 1);
        let expected = if grant.roles.contains(&Role::Host) {
            vec![
                Platform::Windows,
                Platform::Macos,
                Platform::Linux,
                Platform::Ios,
            ]
        } else {
            vec![
                Platform::Windows,
                Platform::Macos,
                Platform::Linux,
                Platform::Ios,
                Platform::Web,
            ]
        };
        assert_eq!(
            grant.platforms, expected,
            "{:?} FileAccess cells",
            grant.roles
        );
    }

    // Shared protocol path allowlist: crates/rete-proto/src/files.rs is
    // owned by exactly core.proto and clipboard.files.
    let shared_path = "crates/rete-proto/src/files.rs";
    let owners: BTreeSet<&str> = manifests
        .iter()
        .filter(|candidate| {
            candidate
                .role_code_paths
                .host
                .iter()
                .chain(candidate.role_code_paths.controller.iter())
                .any(|path| path == shared_path)
        })
        .map(|candidate| candidate.id.as_str())
        .collect();
    assert_eq!(
        owners,
        BTreeSet::from(["clipboard.files", "core.proto"]),
        "shared proto path owners"
    );
    for role in [Role::Host, Role::Controller] {
        let paths = files.role_code_paths.for_role(role);
        assert!(paths.contains(&"client/src-tauri/src/clipfiles/".to_owned()));
        assert!(paths.contains(&"crates/rete-link/src/files/".to_owned()));
        assert!(paths.contains(&shared_path.to_owned()));
    }
    assert!(
        files
            .role_code_paths
            .controller
            .contains(&"client/src/lib/files.ts".to_owned())
    );
    assert!(files.role_code_paths.agent.is_empty());
    assert!(files.role_code_paths.relay.is_empty());
    assert!(files.role_code_paths.local.is_empty());
    assert!(files.role_code_paths.server.is_empty());
}

#[test]
fn clipboard_files_session_mode_gate_matches_prd_2_matrix() {
    let manifests = manifests();
    let files = manifest(&manifests, "clipboard.files");
    let gate = PureSessionModeGate;

    assert!(module_is_session_gated(files));
    for mode in SessionMode::ALL {
        let allowed = matches!(
            mode,
            SessionMode::Desktop | SessionMode::Application | SessionMode::Extension
        );
        let decision = gate.check_module(&ModuleModeInput::from_manifest(files, mode, None));
        assert_eq!(
            decision.is_allowed(),
            allowed,
            "clipboard.files in {mode:?}"
        );
        if allowed {
            assert_eq!(decision, ModuleModeDecision::Allow);
        } else {
            assert_eq!(
                decision,
                ModuleModeDecision::Deny {
                    reason: ReasonCode::SessionModeForbidden
                }
            );
        }
        assert_eq!(pilot_mode_allowed(files, mode), allowed);
    }

    // Policy narrowing can only remove declared modes.
    assert_eq!(
        gate.check_module(&ModuleModeInput::from_manifest(
            files,
            SessionMode::Application,
            Some(&[SessionMode::Desktop]),
        )),
        ModuleModeDecision::Deny {
            reason: ReasonCode::SessionModeForbidden
        }
    );
    assert_eq!(
        gate.check_module(&ModuleModeInput::from_manifest(
            files,
            SessionMode::Desktop,
            Some(&[SessionMode::Desktop]),
        )),
        ModuleModeDecision::Allow
    );

    for mode in [
        SessionMode::Desktop,
        SessionMode::Application,
        SessionMode::Extension,
    ] {
        let mut request = clipboard_request(&manifests);
        request.session.admission.requested_mode = mode;
        expect_allow(&request);
    }
    for mode in [
        SessionMode::Terminal,
        SessionMode::ViewOnly,
        SessionMode::DeviceAction,
        SessionMode::ModuleStandalone,
    ] {
        let mut request = clipboard_request(&manifests);
        request.session.admission.requested_mode = mode;
        expect_deny(&request, ReasonCode::SessionModeForbidden);
    }

    // View-only downgrade forbids clipboard.files.
    let mut downgraded = clipboard_request(&manifests);
    downgraded.session.admission.host_view_only = true;
    expect_deny(&downgraded, ReasonCode::SessionModeForbidden);

    // Application/Extension policy narrowing remains inside declared modes.
    let mut narrowed = clipboard_request(&manifests);
    narrowed.session = SessionGateInput {
        admission: rete_module::assembly::SessionAdmissionInput {
            requested_mode: SessionMode::Extension,
            host_view_only: false,
            support: rete_module::assembly::ModeSupport::all(),
        },
        policy_narrowing: Some(&[SessionMode::Desktop]),
    };
    expect_deny(&narrowed, ReasonCode::SessionModeForbidden);
}

#[test]
fn clipboard_files_capability_advertisement_and_disabled_bits() {
    let manifests = manifests();
    let host_platforms = [
        Platform::Windows,
        Platform::Macos,
        Platform::Linux,
        Platform::Ios,
    ];
    let controller_platforms = [
        Platform::Windows,
        Platform::Macos,
        Platform::Linux,
        Platform::Android,
        Platform::Ios,
        Platform::Web,
    ];

    for platform in Platform::ALL {
        let host = generate_seed_advertisement(AdvertiseRole::Host, platform).unwrap();
        let host_item = host.items.iter().find(|item| item.extension_id == 11);
        assert_eq!(
            host_item.is_some(),
            host_platforms.contains(&platform),
            "host advertisement for clipboard.files on {platform:?}"
        );
        if let Some(item) = host_item {
            assert_eq!(item.roles & 1, 1);
            assert_eq!(item.roles & 2, 0);
            assert_eq!(item.actions_host, 0b11, "read+write bits");
            assert_eq!(item.actions_controller, 0);
            assert_eq!((item.wire_min, item.wire_max), (1, 1));
        }

        let controller = generate_seed_advertisement(AdvertiseRole::Controller, platform).unwrap();
        let controller_item = controller.items.iter().find(|item| item.extension_id == 11);
        assert_eq!(
            controller_item.is_some(),
            controller_platforms.contains(&platform),
            "controller advertisement for clipboard.files on {platform:?}"
        );
        if let Some(item) = controller_item {
            assert_eq!(item.roles & 2, 2);
            assert_eq!(item.roles & 1, 0);
            assert_eq!(item.actions_host, 0);
            assert_eq!(item.actions_controller, 0b11, "read+write bits");
            assert_eq!((item.wire_min, item.wire_max), (1, 1));
        }
    }

    // Runtime toggle off and policy disabled remain advertised with zero bits;
    // compile exclusion omits the item entirely.
    let disabled_states = [
        ModuleAdvertiseState {
            included: true,
            runtime_enabled: false,
            policy_disabled: false,
        },
        ModuleAdvertiseState {
            included: true,
            runtime_enabled: true,
            policy_disabled: true,
        },
    ];
    for role in [AdvertiseRole::Host, AdvertiseRole::Controller] {
        let platform = match role {
            AdvertiseRole::Host => Platform::Macos,
            AdvertiseRole::Controller => Platform::Web,
        };
        let role_bits = role.bits();
        for state in disabled_states {
            let ad = generate_advertisement(role, platform, &manifests, |_, item| {
                if item.id.as_str() == "clipboard.files" {
                    state
                } else {
                    ModuleAdvertiseState::ACTIVE
                }
            })
            .unwrap();
            let item = ad
                .items
                .iter()
                .find(|item| item.extension_id == 11)
                .expect("disabled clipboard.files stays advertised");
            assert_eq!(item.roles, role_bits);
            assert_eq!(item.actions_host, 0);
            assert_eq!(item.actions_controller, 0);
        }

        let omitted = generate_advertisement(role, platform, &manifests, |_, item| {
            if item.id.as_str() == "clipboard.files" {
                ModuleAdvertiseState {
                    included: false,
                    runtime_enabled: true,
                    policy_disabled: false,
                }
            } else {
                ModuleAdvertiseState::ACTIVE
            }
        })
        .unwrap();
        assert!(
            omitted.items.iter().all(|item| item.extension_id != 11),
            "not_included clipboard.files is omitted from {role:?} advertisement"
        );
    }
}

#[test]
fn clipboard_files_decision_input_assembly_policy_approval_and_audit() {
    let manifests = manifests();
    let files = manifest(&manifests, "clipboard.files");
    assert!(!is_risky("clipboard.files"));
    assert!(
        rete_module::decision::read_only_semantics(&files.id) == Some(ReadOnlyKind::DownloadOnly)
    );

    // Healthy requests on every declared mode and on both roles/platforms.
    let mut host = clipboard_request(&manifests);
    host.permissions = PermissionInput::new(Platform::Macos, &[Permission::FileAccess]);
    expect_allow(&host);

    let mut controller = clipboard_request(&manifests);
    controller.subject.role = Role::Controller;
    controller.permissions = PermissionInput::new(Platform::Web, &[Permission::FileAccess]);
    expect_allow(&controller);

    // Platform permission is an input, not a layer.
    let mut no_permission = clipboard_request(&manifests);
    no_permission.permissions = PermissionInput::new(Platform::Macos, &[]);
    expect_deny(&no_permission, ReasonCode::PlatformUnavailable);

    // Five layers and input conditions.
    let mut excluded = clipboard_request(&manifests);
    excluded.profile_seed = ProfileSeed::Excluded;
    expect_deny(&excluded, ReasonCode::NotIncluded);

    let mut disabled = clipboard_request(&manifests);
    disabled.runtime_toggle = RuntimeToggle::Disabled;
    expect_deny(&disabled, ReasonCode::DisabledLocal);

    let mut denied = clipboard_request(&manifests);
    denied.local_policy = PolicyAction::Deny;
    expect_deny(&denied, ReasonCode::PolicyDenied);

    let mut unsupported = clipboard_request(&manifests);
    unsupported.capability = CapabilityResult::Unsupported;
    expect_deny(&unsupported, ReasonCode::PeerUnsupported);

    // clipboard.files is a free non-risky module: entitlement absence and
    // audit unavailability do not block it (PRD-1 section 6, E-08).
    let mut free = clipboard_request(&manifests);
    free.entitlement = EntitlementState::Absent;
    expect_allow(&free);
    let mut audit_unavailable = clipboard_request(&manifests);
    audit_unavailable.audit = AuditAvailability::Unavailable;
    expect_allow(&audit_unavailable);

    // read_only policy maps to the manifest's DownloadOnly semantics.
    let mut read_only = clipboard_request(&manifests);
    read_only.local_policy = PolicyAction::ReadOnly;
    let evaluation = eval(&read_only);
    assert_eq!(
        evaluation.decision,
        Decision::allow(DecisionConstraints::read_only())
    );
    assert!(evaluation.decision.is_allow());

    // approval_required yields Pending bound to the module and subject.
    let mut approval = clipboard_request(&manifests);
    approval.local_policy = PolicyAction::ApprovalRequired {
        approver: Approver::HostUser,
        expires_at: 500,
    };
    let evaluation = eval(&approval);
    let Decision::Pending {
        approval: request,
        constraints,
    } = evaluation.decision
    else {
        panic!("expected Pending approval decision");
    };
    assert_eq!(request.module.as_str(), "clipboard.files");
    assert_eq!(request.approver, Approver::HostUser);
    assert_eq!(request.peer, approval.subject.peer);
    assert_eq!(request.params_hash, approval.subject.params_hash);
    assert_eq!(request.expires_at, 500);
    assert_eq!(constraints, DecisionConstraints::unconstrained());

    // Dependency closure includes clipboard.backend and its denial maps to
    // dependency_unavailable.
    let closure = build_dependency_closure(
        &manifests,
        "clipboard.files",
        Role::Host,
        Platform::Windows,
        &[],
    )
    .expect("clipboard.files closure builds");
    let modules: BTreeSet<String> = closure
        .nodes
        .iter()
        .map(|node| node.module.as_str().to_owned())
        .collect();
    assert!(modules.contains("clipboard.backend"));
    assert!(modules.contains("core.proto"));
    let mut denied_dep = clipboard_request(&manifests);
    denied_dep.permissions = PermissionInput::new(Platform::Windows, &[Permission::FileAccess]);
    denied_dep.dependencies = closure.root_inputs(&mut |node| {
        if node.module.as_str() == "clipboard.backend" {
            Decision::deny(ReasonCode::DisabledLocal)
        } else {
            Decision::allow(DecisionConstraints::unconstrained())
        }
    });
    expect_deny(&denied_dep, ReasonCode::DependencyUnavailable);
}

#[test]
fn clipboard_files_shares_file_transfer_tag_and_test_build_classification() {
    let manifests = manifests();
    let files = manifest(&manifests, "clipboard.files");
    let manager = manifest(&manifests, "files.manager");

    // Frozen PRD-3 section 9 tag expansion table.
    assert_eq!(
        tag_modules("file-transfer"),
        Some(&["files.manager", "clipboard.files"][..])
    );
    assert_eq!(files.policy_tags, vec!["file-transfer"]);
    assert_eq!(manager.policy_tags, vec!["file-transfer"]);

    // Profile seeds: clipboard.files stays in full/controller/test builds and
    // web-console, and is absent from the agent seed (no dedicated test build).
    let full = compute_seed(
        &manifests,
        Profile::Full,
        &[Platform::Windows, Platform::Macos, Platform::Linux],
        Stage(1),
        None,
    )
    .expect("full seed");
    assert!(full.contains(&rete_module::profile::SeedUnit::new(
        "clipboard.files",
        Role::Host
    )));
    assert!(full.contains(&rete_module::profile::SeedUnit::new(
        "clipboard.files",
        Role::Controller
    )));
    for feature in BuildFeature::ALL {
        let seed = compute_seed(
            &manifests,
            Profile::Full,
            &[Platform::Windows, Platform::Macos, Platform::Linux],
            Stage(1),
            Some(feature),
        )
        .expect("test seed");
        assert!(
            seed.contains(&rete_module::profile::SeedUnit::new(
                "clipboard.files",
                Role::Host
            )),
            "{} keeps clipboard.files@Host",
            feature.as_str()
        );
        assert!(
            seed.contains(&rete_module::profile::SeedUnit::new(
                "clipboard.files",
                Role::Controller
            )),
            "{} keeps clipboard.files@Controller",
            feature.as_str()
        );
    }
    assert_eq!(BuildFeature::ALL.len(), 2);
    assert!(BuildFeature::parse("test-no-clipboard-files").is_err());

    let controller = compute_seed(
        &manifests,
        Profile::Controller,
        &[Platform::Windows, Platform::Macos, Platform::Linux],
        Stage(1),
        None,
    )
    .expect("controller seed");
    assert!(!controller.contains(&rete_module::profile::SeedUnit::new(
        "clipboard.files",
        Role::Host
    )));
    assert!(controller.contains(&rete_module::profile::SeedUnit::new(
        "clipboard.files",
        Role::Controller
    )));

    let agent = compute_seed(
        &manifests,
        Profile::Agent,
        &[Platform::Windows, Platform::Macos, Platform::Linux],
        Stage(1),
        None,
    )
    .expect("agent seed");
    assert!(!agent.contains(&rete_module::profile::SeedUnit::new(
        "clipboard.files",
        Role::Host
    )));
    assert!(!agent.contains(&rete_module::profile::SeedUnit::new(
        "clipboard.files",
        Role::Controller
    )));

    let web = compute_seed(
        &manifests,
        Profile::WebConsole,
        &[Platform::Web, Platform::Server],
        Stage(1),
        None,
    )
    .expect("web-console seed");
    assert!(web.contains(&rete_module::profile::SeedUnit::new(
        "clipboard.files",
        Role::Controller
    )));

    // Shared dependency classification: clipboard.backend is a Shared module
    // and is retained in the full closure; the proto files.rs path is shared
    // with core.proto.
    let backend = manifest(&manifests, "clipboard.backend");
    assert_eq!(backend.kind, rete_module::manifest::ModuleKind::Shared);
    assert!(full.contains(&rete_module::profile::SeedUnit::new(
        "clipboard.backend",
        Role::Host
    )));
    assert!(full.contains(&rete_module::profile::SeedUnit::new(
        "clipboard.backend",
        Role::Controller
    )));
    let shared_proto = "crates/rete-proto/src/files.rs";
    for id in ["core.proto", "clipboard.files"] {
        let candidate = manifest(&manifests, id);
        assert!(
            candidate
                .role_code_paths
                .host
                .contains(&shared_proto.to_owned()),
            "{id} declares shared proto path"
        );
        assert!(
            candidate
                .role_code_paths
                .controller
                .contains(&shared_proto.to_owned()),
            "{id} declares shared proto path for controller"
        );
    }
}
