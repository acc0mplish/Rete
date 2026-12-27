//! M2-04 capability contract tests on the real M2 registration surface:
//! the existing Optional 20 manifests (stable IDs, default enabled), their
//! profile/role/platform advertisement cells, disabled bits, SessionMode
//! matrix, refusal reasons, standalone information-limited refusal routes,
//! test-build exclusion/shared dependency retention, budget rules and the
//! synthetic 60000..=60002 test-build modules.
//!
//! PRD-2 section 8 is the source for every expected cell; the companion
//! traceability report is `docs/prd/M2-04-capability-contract-traceability.md`.

use std::collections::BTreeSet;
use std::fs;
use std::path::PathBuf;

use rete_module::advertisement::{
    AdvertiseRole, MAX_ACTIONS_PER_MODULE, MAX_ADVERTISED_MODULES, MAX_ADVERTISEMENT_BYTES,
    ModuleAdvertiseState, generate_advertisement, generate_seed_advertisement,
};
use rete_module::assembly::{
    AssemblyRequest, CapabilityResult, ModuleModeDecision, ModuleModeInput, PermissionInput,
    ProfileSeed, PureSessionModeGate, RuntimeToggle, SessionModeEnforcement, assemble,
    build_dependency_closure, module_is_session_gated,
};
use rete_module::constraints::Constraints;
use rete_module::decision::{Approver, Decision, DecisionError, PolicyAction, evaluate};
use rete_module::manifest::catalog;
use rete_module::manifest::seeds::seed_manifests;
use rete_module::manifest::{
    ModuleId, ModuleKind, ModuleManifest, Platform, Role, RuntimePath, SessionMode, ValidationMode,
};
use rete_module::pending::{RefusalModuleKind, RefusalRoute, refusal_route};
use rete_module::pilot::TEST_BUILD_TARGETS;
use rete_module::profile::{BuildFeature, Profile, SeedUnit, Stage, compute_seed};
use rete_module::reason::ReasonCode;

const EXISTING_OPTIONAL_IDS: [&str; 20] = [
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

const EXISTING_OPTIONAL_PROTOCOL_IDS: [(&str, u16); 13] = [
    ("media.audio", 1),
    ("media.mic", 2),
    ("media.camera", 3),
    ("input.gamepad", 4),
    ("display.virtual", 5),
    ("display.privacy", 6),
    ("display.extension", 7),
    ("app.remote", 8),
    ("session.annotation", 9),
    ("clipboard.text-image", 10),
    ("clipboard.files", 11),
    ("terminal", 12),
    ("session.direct", 16),
];

const CORE_SESSION_MODULES: [(&str, Role); 5] = [
    ("core.proto", Role::Host),
    ("core.link", Role::Host),
    ("core.host", Role::Host),
    ("core.controller", Role::Controller),
    ("core.identity", Role::Host),
];

const ALL_RUNTIME_PATHS: [RuntimePath; 4] = [
    RuntimePath::UsbDevicePath,
    RuntimePath::DirectPath,
    RuntimePath::RelayPath,
    RuntimePath::LocalNetwork,
];

fn manifests() -> Vec<ModuleManifest> {
    seed_manifests()
}

fn manifest<'a>(manifests: &'a [ModuleManifest], id: &str) -> &'a ModuleManifest {
    manifests
        .iter()
        .find(|item| item.id.as_str() == id)
        .unwrap_or_else(|| panic!("missing seed manifest {id}"))
}

fn existing_optional<'a>(manifests: &'a [ModuleManifest]) -> Vec<&'a ModuleManifest> {
    let mut selected: Vec<&ModuleManifest> = manifests
        .iter()
        .filter(|item| item.kind == ModuleKind::Optional && item.default_enabled)
        .collect();
    selected.sort_by_key(|item| item.id.as_str());
    selected
}

fn eval(request: &AssemblyRequest<'_>) -> rete_module::decision::Evaluation {
    evaluate(&assemble(request)).expect("assembled capability decision input is valid")
}

fn expect_deny(request: &AssemblyRequest<'_>, reason: ReasonCode) {
    let result = eval(request);
    assert_eq!(result.decision, Decision::deny(reason));
    assert_eq!(result.display_reason, Some(reason));
}

fn expect_allow(request: &AssemblyRequest<'_>, constraints: Constraints) {
    let result = eval(request);
    assert_eq!(result.decision, Decision::allow(constraints));
    assert_eq!(result.display_reason, None);
    assert!(result.input_failures.is_empty());
}

fn seed_unit_role(role: AdvertiseRole) -> Role {
    match role {
        AdvertiseRole::Host => Role::Host,
        AdvertiseRole::Controller => Role::Controller,
    }
}

fn role_actions<'a>(role: AdvertiseRole, manifest: &'a ModuleManifest) -> &'a [String] {
    match role {
        AdvertiseRole::Host => &manifest.advertised_actions.host,
        AdvertiseRole::Controller => &manifest.advertised_actions.controller,
    }
}

fn role_has_advertised_actions(role: AdvertiseRole, manifest: &ModuleManifest) -> bool {
    let actions = role_actions(role, manifest);
    actions.is_empty() || actions.iter().any(|name| !name.is_empty())
}

/// The profile/platform scenarios used by the M0-17 matrix. Relay and
/// web-console use their frozen multi-platform cell sets.
fn profile_platform_cells() -> Vec<(Profile, Vec<Platform>)> {
    let mut cells = Vec::new();
    for profile in [Profile::Full, Profile::Controller, Profile::Agent] {
        for platform in Platform::ALL {
            cells.push((profile, vec![platform]));
        }
    }
    cells.push((Profile::Relay, vec![Platform::Server]));
    cells.push((Profile::WebConsole, vec![Platform::Web, Platform::Server]));
    cells
}

fn allowed_mode(manifest: &ModuleManifest) -> SessionMode {
    match manifest.id.as_str() {
        "terminal" => SessionMode::Terminal,
        "app.remote" => SessionMode::Application,
        "session.view-only" => SessionMode::ViewOnly,
        "session.device-action" => SessionMode::DeviceAction,
        _ => manifest
            .session_modes
            .first()
            .copied()
            .unwrap_or(SessionMode::Desktop),
    }
}

fn subject_role(manifest: &ModuleManifest) -> Role {
    for role in [Role::Host, Role::Controller, Role::Local] {
        if manifest.roles.contains(&role) {
            return role;
        }
    }
    panic!("{} has no Host/Controller/Local role", manifest.id);
}

fn subject_platform(manifest: &ModuleManifest, role: Role) -> Platform {
    manifest
        .platforms
        .for_role(role)
        .first()
        .copied()
        .unwrap_or(Platform::Macos)
}

fn baseline_request<'a>(
    manifests: &'a [ModuleManifest],
    manifest: &'a ModuleManifest,
) -> AssemblyRequest<'a> {
    let role = subject_role(manifest);
    let platform = subject_platform(manifest, role);
    let mut request = AssemblyRequest::new(manifest);
    request.subject.role = role;
    request.permissions = PermissionInput::all_granted(platform);
    request.session.admission.requested_mode = allowed_mode(manifest);
    let _ = manifests;
    request
}

/// Independent PRD-2 section 8 SessionMode x module gate expectation derived
/// from the manifest `session_modes` contract and the non-gated Local/Agent
/// rule. Terminal keeps the N7 Desktop ban.
fn expected_mode_allowed(manifest: &ModuleManifest, mode: SessionMode) -> bool {
    if manifest.id.as_str() == "terminal" && mode == SessionMode::Desktop {
        return false;
    }
    if !module_is_session_gated(manifest) {
        return true;
    }
    if mode == SessionMode::ModuleStandalone {
        return manifest
            .session_modes
            .contains(&SessionMode::ModuleStandalone);
    }
    if manifest.session_modes.is_empty() {
        return mode == SessionMode::Desktop;
    }
    manifest.session_modes.contains(&mode)
}

fn minimal_advertised_manifest(id: &str, extension_id: u16, priority: u8) -> ModuleManifest {
    let mut manifest = manifest(&manifests(), "media.mic").clone();
    manifest.id = ModuleId::new(id);
    manifest.max_datagram_rate_per_sec = None;
    manifest.roles = vec![Role::Host];
    manifest.platforms.host = vec![Platform::Windows];
    manifest.platforms.controller.clear();
    manifest.entitlement = None;
    manifest.advertise_priority = priority;
    manifest.advertised_actions = rete_module::manifest::AdvertisedActions {
        host: vec!["act".into()],
        controller: vec!["".into()],
    };
    manifest.protocol = Some(rete_module::manifest::ProtocolSpec {
        extension_id,
        wire_min: 1,
        wire_max: 1,
        wire_security_floor: 1,
        lanes: vec![],
        max_frame_bytes: 0,
        queue_bytes: 0,
        drop_policy: rete_module::manifest::DropPolicy::Never,
        max_subsessions: 0,
    });
    manifest
}

#[test]
fn existing_optional_20_registration_surface_is_exact() {
    let manifests = manifests();
    let existing = existing_optional(&manifests);
    assert_eq!(
        existing.len(),
        20,
        "the M2 registration denominator is the existing Optional 20"
    );
    let ids: BTreeSet<&str> = existing.iter().map(|item| item.id.as_str()).collect();
    let expected: BTreeSet<&str> = EXISTING_OPTIONAL_IDS.into_iter().collect();
    assert_eq!(ids, expected);

    let advertised: Vec<(&str, u16)> = existing
        .iter()
        .filter_map(|item| {
            item.protocol
                .as_ref()
                .map(|protocol| (item.id.as_str(), protocol.extension_id))
        })
        .collect();
    let advertised: BTreeSet<(&str, u16)> = advertised.into_iter().collect();
    let expected_advertised: BTreeSet<(&str, u16)> =
        EXISTING_OPTIONAL_PROTOCOL_IDS.into_iter().collect();
    assert_eq!(advertised, expected_advertised);

    // The remaining seven existing Optional modules are tombstones with no
    // advertisement item; ui.branding is a new Optional module outside this
    // denominator and is also non-advertised.
    for id in [
        "session.view-only",
        "session.device-action",
        "session.host-mute",
        "console.web",
        "console.tv",
        "devices.address-book",
        "system.update",
    ] {
        let item = manifest(&manifests, id);
        assert!(item.protocol.is_none(), "{id} is non-advertised");
        assert!(item.tombstone_extension_id.is_some(), "{id} is a tombstone");
    }
    let branding = manifest(&manifests, "ui.branding");
    assert!(!branding.default_enabled);
    assert!(branding.entitlement.is_some());
    assert!(branding.protocol.is_none());

    // All 61 shipping seeds carry no synthetic test module.
    let raw =
        fs::read_to_string(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("seeds/manifests.json"))
            .expect("shipping seed manifests");
    assert!(!raw.contains("synthetic.test"));
    for ext in [60_000, 60_001, 60_002] {
        assert!(
            !raw.contains(&ext.to_string()),
            "shipping manifests must not carry synthetic id {ext}"
        );
    }
}

#[test]
fn advertisement_profile_role_platform_filters_match_seed_matrix_for_all_modules() {
    let manifests = manifests();
    let existing_ids: BTreeSet<&str> = EXISTING_OPTIONAL_IDS.into_iter().collect();
    for (profile, platform_set) in profile_platform_cells() {
        let seed = compute_seed(&manifests, profile, &platform_set, Stage(1), None)
            .unwrap_or_else(|error| panic!("seed for {profile:?}/{platform_set:?}: {error}"));
        for ad_role in [AdvertiseRole::Host, AdvertiseRole::Controller] {
            let seed_role = seed_unit_role(ad_role);
            for platform in &platform_set {
                let ad = generate_advertisement(ad_role, *platform, &manifests, |_, item| {
                    ModuleAdvertiseState {
                        included: seed.contains(&SeedUnit::new(item.id.clone(), seed_role)),
                        runtime_enabled: true,
                        policy_disabled: false,
                    }
                })
                .unwrap();
                let actual: Vec<u16> = ad.items.iter().map(|item| item.extension_id).collect();

                let mut expected = Vec::new();
                for item in &manifests {
                    if !item.roles.contains(&seed_role) {
                        continue;
                    }
                    if !item.platforms.for_role(seed_role).contains(platform) {
                        continue;
                    }
                    if !seed.contains(&SeedUnit::new(item.id.clone(), seed_role)) {
                        continue;
                    }
                    if item.entitlement.is_some() {
                        continue;
                    }
                    let Some(protocol) = &item.protocol else {
                        continue;
                    };
                    if !role_has_advertised_actions(ad_role, item) {
                        continue;
                    }
                    if protocol.wire_min == 0 || protocol.wire_min > protocol.wire_max {
                        continue;
                    }
                    if protocol.wire_security_floor > protocol.wire_max {
                        continue;
                    }
                    expected.push(protocol.extension_id);
                }
                expected.sort_unstable();
                assert_eq!(
                    actual, expected,
                    "advertisement {ad_role:?} {profile:?} {platform:?}"
                );

                // Every advertisement item uses exactly the advertiser role
                // and zeroes the opposite role action bitset.
                for item in &ad.items {
                    assert_eq!(item.roles, ad_role.bits());
                    match ad_role {
                        AdvertiseRole::Host => assert_eq!(item.actions_controller, 0),
                        AdvertiseRole::Controller => assert_eq!(item.actions_host, 0),
                    }
                    assert!(tag_manifest(&manifests, item.extension_id).is_some());
                }
                assert!(ad.items.len() <= MAX_ADVERTISED_MODULES);
                assert!(ad.encode().len() <= MAX_ADVERTISEMENT_BYTES);

                // Existing Optional 20 are covered by this cell check.
                for id in &existing_ids {
                    let item = manifest(&manifests, id);
                    let Some(protocol) = &item.protocol else {
                        continue;
                    };
                    let included = seed.contains(&SeedUnit::new(item.id.clone(), seed_role))
                        && item.roles.contains(&seed_role)
                        && item.platforms.for_role(seed_role).contains(platform)
                        && role_has_advertised_actions(ad_role, item);
                    assert_eq!(
                        ad.items
                            .iter()
                            .any(|advertised| advertised.extension_id == protocol.extension_id),
                        included,
                        "{id} {ad_role:?} {profile:?} {platform:?}"
                    );
                }
            }
        }
    }
}

fn tag_manifest(manifests: &[ModuleManifest], extension_id: u16) -> Option<&ModuleManifest> {
    manifests.iter().find(|manifest| {
        manifest
            .protocol
            .as_ref()
            .is_some_and(|protocol| protocol.extension_id == extension_id)
    })
}

#[test]
fn disabled_toggle_and_policy_bits_are_zero_and_compile_exclusion_omits_items() {
    let manifests = manifests();
    for (id, extension_id) in EXISTING_OPTIONAL_PROTOCOL_IDS {
        let mut placements = Vec::new();
        for ad_role in [AdvertiseRole::Host, AdvertiseRole::Controller] {
            for platform in Platform::ALL {
                let ad = generate_seed_advertisement(ad_role, platform).unwrap();
                if ad
                    .items
                    .iter()
                    .any(|item| item.extension_id == extension_id)
                {
                    placements.push((ad_role, platform));
                }
            }
        }
        assert!(
            !placements.is_empty(),
            "{id} must be advertised in at least one role/platform cell"
        );

        let runtime_off = ModuleAdvertiseState {
            included: true,
            runtime_enabled: false,
            policy_disabled: false,
        };
        let policy_off = ModuleAdvertiseState {
            included: true,
            runtime_enabled: true,
            policy_disabled: true,
        };
        let excluded = ModuleAdvertiseState {
            included: false,
            runtime_enabled: true,
            policy_disabled: false,
        };

        for (ad_role, platform) in placements {
            let mut encoded = Vec::new();
            for state in [runtime_off, policy_off] {
                let ad = generate_advertisement(ad_role, platform, &manifests, |_, item| {
                    if item.id.as_str() == id {
                        state
                    } else {
                        ModuleAdvertiseState::ACTIVE
                    }
                })
                .unwrap();
                let item = ad
                    .items
                    .iter()
                    .find(|item| item.extension_id == extension_id)
                    .unwrap_or_else(|| {
                        panic!("{id} disabled item must remain in {ad_role:?}/{platform:?}")
                    });
                assert_eq!(item.roles, ad_role.bits());
                assert_eq!(item.actions_host, 0);
                assert_eq!(item.actions_controller, 0);
                assert_eq!(item.actions_host | item.actions_controller, 0);
                encoded.push(ad.encode());
            }
            assert_eq!(
                encoded[0], encoded[1],
                "runtime toggle and policy disable are indistinguishable for {id}"
            );

            let ad = generate_advertisement(ad_role, platform, &manifests, |_, item| {
                if item.id.as_str() == id {
                    excluded
                } else {
                    ModuleAdvertiseState::ACTIVE
                }
            })
            .unwrap();
            assert!(
                ad.items
                    .iter()
                    .all(|item| item.extension_id != extension_id),
                "not_included {id} must be omitted in {ad_role:?}/{platform:?}"
            );
        }
    }
}

#[test]
fn ui_branding_tombstones_non_advertised_and_synthetic_ids_are_excluded_from_shipping_ads() {
    let manifests = manifests();
    let tombstone_ids: BTreeSet<u16> = manifests
        .iter()
        .filter_map(|item| item.tombstone_extension_id)
        .collect();
    assert_eq!(tombstone_ids.len(), 14);
    for id in [
        "session.view-only",
        "session.device-action",
        "session.host-mute",
    ] {
        assert!(
            tombstone_ids.contains(
                &manifest(&manifests, id)
                    .tombstone_extension_id
                    .expect("existing Optional tombstone id")
            )
        );
    }
    let non_advertised_ids: BTreeSet<u16> = manifests
        .iter()
        .filter(|item| item.protocol.is_none())
        .filter_map(|item| item.tombstone_extension_id)
        .collect();
    assert_eq!(non_advertised_ids, tombstone_ids);

    for ad_role in [AdvertiseRole::Host, AdvertiseRole::Controller] {
        for platform in Platform::ALL {
            let ad = generate_seed_advertisement(ad_role, platform).unwrap();
            for item in &ad.items {
                assert!(
                    !tombstone_ids.contains(&item.extension_id),
                    "tombstone {} leaked into {ad_role:?}/{platform:?}",
                    item.extension_id
                );
                assert!(
                    !(60_000..=60_002).contains(&item.extension_id),
                    "shipping advertisement must not contain synthetic {} on {ad_role:?}/{platform:?}",
                    item.extension_id
                );
                assert_ne!(item.extension_id, 0);
                assert!(
                    tag_manifest(&manifests, item.extension_id)
                        .is_some_and(|owner| owner.id.as_str() != "ui.branding")
                );
            }
            // ui.branding has no wire item.
            let branding_id = manifest(&manifests, "ui.branding");
            assert!(branding_id.protocol.is_none());
        }
    }
}

#[test]
fn advertise_priority_omission_and_64_module_4kib_caps_are_enforced() {
    assert_eq!(MAX_ADVERTISED_MODULES, 64);
    assert_eq!(MAX_ADVERTISEMENT_BYTES, 4096);
    assert_eq!(MAX_ACTIONS_PER_MODULE, 16);

    // 64 items fit; the 65th is omitted by lowest priority then ascending
    // extension id on ties.
    let mut items: Vec<ModuleManifest> = (0..63)
        .map(|i| minimal_advertised_manifest(&format!("m.{i}"), 400 + i, 5))
        .collect();
    items.push(minimal_advertised_manifest("tie.low", 300, 1));
    items.push(minimal_advertised_manifest("tie.high", 301, 1));
    items.push(minimal_advertised_manifest("lowest", 200, 0));
    let ad = generate_advertisement(AdvertiseRole::Host, Platform::Windows, &items, |_, _| {
        ModuleAdvertiseState::ACTIVE
    })
    .unwrap();
    let ids: Vec<u16> = ad.items.iter().map(|item| item.extension_id).collect();
    assert_eq!(ids.len(), 64);
    assert!(
        !ids.contains(&200),
        "strictly lowest priority is omitted first"
    );
    assert!(
        !ids.contains(&300),
        "smaller extension id wins the tie omission"
    );
    assert!(ids.contains(&301));
    assert_eq!(
        ad.encode().len() <= MAX_ADVERTISEMENT_BYTES,
        true,
        "64 mini modules stay inside the 4 KiB advertisement budget"
    );
    // The canonical encoder itself maxes below 4 KiB for 64 six-field items.
    assert!(ad.encode().len() < MAX_ADVERTISEMENT_BYTES);
}

#[test]
fn session_mode_matrix_matches_prd2_for_all_existing_optional_and_view_only_demotion() {
    let manifests = manifests();
    let gate = PureSessionModeGate;
    let existing = existing_optional(&manifests);
    assert_eq!(existing.len(), 20);

    for item in &existing {
        for mode in SessionMode::ALL {
            let expected = expected_mode_allowed(item, mode);
            let decision = gate.check_module(&ModuleModeInput::from_manifest(item, mode, None));
            assert_eq!(decision.is_allowed(), expected, "{} in {mode:?}", item.id);
            if expected {
                assert_eq!(decision, ModuleModeDecision::Allow);
            } else {
                assert_eq!(
                    decision,
                    ModuleModeDecision::Deny {
                        reason: ReasonCode::SessionModeForbidden
                    }
                );
            }
            if module_is_session_gated(item) {
                assert_eq!(
                    rete_module::pilot::pilot_mode_allowed(item, mode),
                    expected,
                    "pilot_mode_allowed {} in {mode:?}",
                    item.id
                );
            }
        }

        // View-only downgrade: Desktop + host lock becomes ViewOnly. Gated
        // modules without ViewOnly declaration refuse the module request;
        // non-gated Local modules stay allowed.
        let mut request = baseline_request(&manifests, item);
        request.session.admission.requested_mode = SessionMode::Desktop;
        request.session.admission.host_view_only = true;
        let effective = gate
            .admit(&request.session.admission)
            .effective_mode()
            .expect("view-only downgrade opens the session");
        assert_eq!(effective, SessionMode::ViewOnly);
        let result = eval(&request);
        let expected_view_only = expected_mode_allowed(item, SessionMode::ViewOnly);
        if expected_view_only {
            let constraints = result
                .decision
                .constraints()
                .unwrap_or_else(|| panic!("{} must allow after downgrade", item.id));
            assert_eq!(constraints, Constraints::unconstrained());
        } else {
            assert_eq!(
                result.decision,
                Decision::deny(ReasonCode::SessionModeForbidden),
                "{} must be refused immediately after view-only downgrade",
                item.id
            );
        }
    }
}

#[test]
fn existing_optional_rejection_reasons_and_constraints_are_contract_fixed() {
    let manifests = manifests();
    let mut dependency_reason_tested = 0usize;
    let mut session_mode_tested = 0usize;
    for item in existing_optional(&manifests) {
        let base = baseline_request(&manifests, item);
        if item.id.as_str() == "terminal" || item.id.as_str() == "media.mic" {
            // Risky pilot modules with enough platform permission and audit
            // stay allowed in their declared mode.
        }
        let evaluation = eval(&base);
        assert!(
            evaluation.decision.is_allow(),
            "{} baseline must allow: {:?}",
            item.id,
            evaluation.decision
        );
        assert_eq!(
            evaluation.decision.constraints(),
            Some(Constraints::unconstrained()),
            "{} legacy manifest has no subsession cap",
            item.id
        );

        // peer_unsupported
        let mut request = baseline_request(&manifests, item);
        request.capability = CapabilityResult::Unsupported;
        expect_deny(&request, ReasonCode::PeerUnsupported);

        // policy_denied
        let mut request = baseline_request(&manifests, item);
        request.local_policy = PolicyAction::Deny;
        expect_deny(&request, ReasonCode::PolicyDenied);

        // approval_required -> Pending bound to module/subject
        let mut request = baseline_request(&manifests, item);
        request.local_policy = PolicyAction::ApprovalRequired {
            approver: Approver::HostUser,
            expires_at: 500,
        };
        let result = eval(&request);
        let Decision::Pending {
            approval,
            constraints,
        } = result.decision
        else {
            panic!("{} must produce Pending for approval_required", item.id);
        };
        assert_eq!(approval.approver, Approver::HostUser);
        assert_eq!(approval.module, item.id);
        assert_eq!(approval.peer, request.subject.peer);
        assert_eq!(approval.params_hash, request.subject.params_hash);
        assert_eq!(approval.expires_at, 500);
        assert_eq!(constraints, Constraints::unconstrained());

        // read_only applies only to modules in the frozen PRD-1 section 6 table
        let mut request = baseline_request(&manifests, item);
        request.local_policy = PolicyAction::ReadOnly;
        if item.read_only_semantics.is_some() {
            let result = eval(&request);
            assert_eq!(result.decision, Decision::allow(Constraints::read_only()));
        } else {
            let error = evaluate(&assemble(&request))
                .expect_err("read_only on a module without semantics is an input error");
            assert_eq!(
                error,
                DecisionError::ReadOnlySemanticsUnsupported {
                    module: item.id.clone()
                }
            );
        }

        // time_limited -> expiry constraint
        let mut request = baseline_request(&manifests, item);
        request.local_policy = PolicyAction::TimeLimited { expires_at: 900 };
        let result = eval(&request);
        assert_eq!(
            result.decision,
            Decision::allow(Constraints::time_limited(900))
        );

        // dependency_unavailable for modules with an active dependency edge
        let role = subject_role(item);
        let platform = subject_platform(item, role);
        let closure = build_dependency_closure(
            &manifests,
            item.id.clone(),
            role,
            platform,
            &ALL_RUNTIME_PATHS,
        )
        .expect("dependency closure builds");
        let active_edges = closure
            .edges
            .iter()
            .filter(|edge| {
                edge.from == closure.root
                    && edge.condition == rete_module::decision::DependencyCondition::Active
            })
            .count();
        if active_edges > 0 {
            let mut request = baseline_request(&manifests, item);
            request.dependencies = closure.root_inputs(&mut |node| {
                if node.role == role || node.module.as_str() != item.id.as_str() {
                    Decision::deny(ReasonCode::DisabledLocal)
                } else {
                    Decision::allow(Constraints::unconstrained())
                }
            });
            expect_deny(&request, ReasonCode::DependencyUnavailable);
            dependency_reason_tested += 1;
        } else {
            assert!(
                item.depends_on.iter().all(|dep| dep.for_role != role),
                "{} declares a dependency but none was active",
                item.id
            );
        }

        // session_mode_forbidden for every gated module
        if module_is_session_gated(item) {
            let forbidden = SessionMode::ALL
                .into_iter()
                .find(|mode| !expected_mode_allowed(item, *mode))
                .unwrap_or_else(|| panic!("{} has no forbidden mode", item.id));
            let mut request = baseline_request(&manifests, item);
            request.session.admission.requested_mode = forbidden;
            expect_deny(&request, ReasonCode::SessionModeForbidden);
            session_mode_tested += 1;
        }

        // module_busy and temporarily_unavailable input conditions
        let assembled = assemble(&base);
        let mut busy = assembled.clone();
        busy.conditions.module_busy = true;
        assert_eq!(
            evaluate(&busy).unwrap().decision,
            Decision::deny(ReasonCode::ModuleBusy)
        );
        let mut transient = assembled;
        transient.conditions.temporarily_unavailable = true;
        assert_eq!(
            evaluate(&transient).unwrap().decision,
            Decision::deny(ReasonCode::TemporarilyUnavailable)
        );
    }
    assert!(
        dependency_reason_tested >= 10,
        "most existing Optional modules must exercise dependency_unavailable, tested {dependency_reason_tested}"
    );
    assert_eq!(
        session_mode_tested, 16,
        "all 16 gated existing Optional modules"
    );
}

#[test]
fn desktop_core_session_remains_allowed_while_optional_modules_are_denied_or_pending() {
    let manifests = manifests();
    for item in existing_optional(&manifests) {
        let mut failures: Vec<AssemblyRequest<'_>> = Vec::new();

        let mut peer = baseline_request(&manifests, item);
        peer.capability = CapabilityResult::Unsupported;
        failures.push(peer);

        let mut policy = baseline_request(&manifests, item);
        policy.local_policy = PolicyAction::Deny;
        failures.push(policy);

        let mut pending = baseline_request(&manifests, item);
        pending.local_policy = PolicyAction::ApprovalRequired {
            approver: Approver::HostUser,
            expires_at: 600,
        };
        failures.push(pending);

        let mut transient = baseline_request(&manifests, item);
        transient.profile_seed = ProfileSeed::Excluded;
        failures.push(transient);

        let mut toggled = baseline_request(&manifests, item);
        toggled.runtime_toggle = RuntimeToggle::Disabled;
        failures.push(toggled);

        for failure in &failures {
            let denied = eval(failure);
            assert!(
                !denied.decision.is_allow(),
                "{} must fail under its module-local input",
                item.id
            );
            for (core_id, role) in CORE_SESSION_MODULES {
                let core = manifest(&manifests, core_id);
                let mut request = AssemblyRequest::new(core);
                request.subject.role = role;
                request.permissions = PermissionInput::all_granted(Platform::Macos);
                request.session.admission.requested_mode = SessionMode::Desktop;
                expect_allow(&request, Constraints::unconstrained());
            }
        }
    }
}

#[test]
fn standalone_information_limited_peers_receive_masked_or_coarse_refusal_routes() {
    for reason in ReasonCode::ALL {
        // Paired/informed peers receive the exact reason on the module-kind channel.
        assert_eq!(
            refusal_route(RefusalModuleKind::Envelope, reason, true),
            RefusalRoute::EnvelopeRefuse { reason }
        );
        assert_eq!(
            refusal_route(RefusalModuleKind::LegacyVariant, reason, true),
            RefusalRoute::ModuleRefusal { reason }
        );
        assert_eq!(
            refusal_route(RefusalModuleKind::Standalone, reason, true),
            RefusalRoute::ModuleRefusal { reason }
        );

        // Information-limited peers: envelope reason collapses to
        // temporarily_unavailable, legacy/standalone get coarse termination
        // only with no ModuleRefusal.
        assert_eq!(
            refusal_route(RefusalModuleKind::Envelope, reason, false),
            RefusalRoute::EnvelopeRefuse {
                reason: ReasonCode::TemporarilyUnavailable
            }
        );
        assert_eq!(
            refusal_route(RefusalModuleKind::LegacyVariant, reason, false),
            RefusalRoute::CoarseOnly
        );
        assert_eq!(
            refusal_route(RefusalModuleKind::Standalone, reason, false),
            RefusalRoute::CoarseOnly
        );
        assert_eq!(RefusalRoute::CoarseOnly.reason(), None);
    }

    // policy_denied and entitlement_required must not leak to an uninformed peer.
    for reason in [
        ReasonCode::PolicyDenied,
        ReasonCode::EntitlementRequired,
        ReasonCode::EntitlementExpired,
        ReasonCode::ApprovalDenied,
        ReasonCode::ModuleBusy,
    ] {
        assert_eq!(
            refusal_route(RefusalModuleKind::Envelope, reason, false).reason(),
            Some(ReasonCode::TemporarilyUnavailable)
        );
        assert_eq!(
            refusal_route(RefusalModuleKind::LegacyVariant, reason, false).reason(),
            None
        );
    }

    // Standalone declared modules are the two envelope modules whose manifest
    // session_modes include ModuleStandalone.
    let manifests = manifests();
    for id in ["files.manager", "net.port-forward"] {
        let item = manifest(&manifests, id);
        assert!(item.session_modes.contains(&SessionMode::ModuleStandalone));
        let protocol = item.protocol.as_ref().expect("envelope module");
        assert!(!protocol.lanes.is_empty());
        assert!(protocol.max_subsessions > 0);
    }
}

#[test]
fn test_build_exclusion_omits_module_advertisement_and_keeps_shared_dependencies() {
    let manifests = manifests();
    for platform in [Platform::Windows, Platform::Macos, Platform::Linux] {
        let full = compute_seed(&manifests, Profile::Full, &[platform], Stage(1), None).unwrap();
        for feature in BuildFeature::ALL {
            let test_seed = compute_seed(
                &manifests,
                Profile::Full,
                &[platform],
                Stage(1),
                Some(feature),
            )
            .unwrap();
            let expected_excluded: BTreeSet<SeedUnit> =
                feature.excluded_units().into_iter().collect();
            let actual_excluded: BTreeSet<SeedUnit> =
                full.difference(&test_seed).cloned().collect();
            assert_eq!(
                actual_excluded, expected_excluded,
                "{feature:?} {platform:?}"
            );
            assert!(test_seed.is_subset(&full));

            // Shared dependencies and other included units stay in the seed.
            let shared_retained: Vec<SeedUnit> = full
                .iter()
                .filter(|unit| {
                    let item = manifest(&manifests, unit.module.as_str());
                    item.kind == ModuleKind::Shared
                })
                .cloned()
                .collect();
            assert!(!shared_retained.is_empty());
            for unit in &shared_retained {
                assert!(
                    test_seed.contains(unit),
                    "{feature:?}/{platform:?} dropped shared dependency {unit}"
                );
            }
            // media.mic's shared dependency media.opus/usb.dock remain
            // specifically after test-no-mic.
            if feature == BuildFeature::TestNoMic {
                assert!(test_seed.contains(&SeedUnit::new("media.opus", Role::Host)));
                assert!(test_seed.contains(&SeedUnit::new("media.opus", Role::Controller)));
                if platform != Platform::Macos {
                    assert!(test_seed.contains(&SeedUnit::new("usb.dock", Role::Host)));
                }
            }

            // Advertisement built from the test seed omits only the excluded
            // module's items on the platforms where the full build had them.
            for ad_role in [AdvertiseRole::Host, AdvertiseRole::Controller] {
                let seed_role = seed_unit_role(ad_role);
                let full_ad = generate_advertisement(ad_role, platform, &manifests, |_, item| {
                    ModuleAdvertiseState {
                        included: full.contains(&SeedUnit::new(item.id.clone(), seed_role)),
                        runtime_enabled: true,
                        policy_disabled: false,
                    }
                })
                .unwrap();
                let test_ad = generate_advertisement(ad_role, platform, &manifests, |_, item| {
                    ModuleAdvertiseState {
                        included: test_seed.contains(&SeedUnit::new(item.id.clone(), seed_role)),
                        runtime_enabled: true,
                        policy_disabled: false,
                    }
                })
                .unwrap();
                let excluded_modules: BTreeSet<u16> = feature
                    .excluded_units()
                    .into_iter()
                    .map(|unit| {
                        manifest(&manifests, unit.module.as_str())
                            .protocol
                            .as_ref()
                            .expect("excluded pilot module is advertised")
                            .extension_id
                    })
                    .collect();
                let full_ids: BTreeSet<u16> =
                    full_ad.items.iter().map(|item| item.extension_id).collect();
                let test_ids: BTreeSet<u16> =
                    test_ad.items.iter().map(|item| item.extension_id).collect();
                assert_eq!(
                    full_ids
                        .difference(&test_ids)
                        .copied()
                        .collect::<BTreeSet<_>>(),
                    full_ids
                        .intersection(&excluded_modules)
                        .copied()
                        .collect::<BTreeSet<_>>(),
                    "{feature:?}/{platform:?}/{ad_role:?}"
                );
                assert!(test_ids.is_subset(&full_ids));
            }
        }
    }

    // The pilot target table mirrors the two test builds and their shared
    // dependencies.
    let pilot_features: BTreeSet<&str> = TEST_BUILD_TARGETS
        .iter()
        .map(|target| target.feature)
        .collect();
    assert_eq!(
        pilot_features,
        BTreeSet::from(["test-no-terminal", "test-no-mic"])
    );
    let no_mic = TEST_BUILD_TARGETS
        .iter()
        .find(|target| target.feature == "test-no-mic")
        .unwrap();
    assert_eq!(no_mic.shared_modules, &["media.opus", "usb.dock"]);
    assert!(no_mic.shared_dependencies.contains(&"opus"));
    let no_terminal = TEST_BUILD_TARGETS
        .iter()
        .find(|target| target.feature == "test-no-terminal")
        .unwrap();
    assert_eq!(no_terminal.shared_modules, &["core.proto"]);
    assert!(
        no_terminal
            .shared_artifacts
            .contains(&"crates/rete-proto/src/terminal.rs")
    );
}

#[test]
fn synthetic_test_modules_60000_60002_are_test_only_and_advertised_only_in_test_builds() {
    let manifests = manifests();
    let core_proto = manifest(&manifests, "core.proto").clone();
    let mut synthetic = Vec::new();
    for (extension_id, id, coalesce_key) in [
        (60_000u16, "synthetic.test.never", None),
        (60_001u16, "synthetic.test.drop-oldest", None),
        (
            60_002u16,
            "synthetic.test.coalesce",
            Some("synthetic-coalesce"),
        ),
    ] {
        let mut item = core_proto.clone();
        item.id = ModuleId::new(id);
        item.protocol = Some(
            catalog::synthetic_protocol_spec(extension_id)
                .expect("synthetic extension has a frozen protocol spec"),
        );
        item.tombstone_extension_id = None;
        item.advertise_priority = 0;
        item.advertised_actions = rete_module::manifest::AdvertisedActions {
            host: Vec::new(),
            controller: Vec::new(),
        };
        item.coalesce_key = coalesce_key.map(str::to_owned);
        item.protocol_variants.clear();
        item.role_code_paths = rete_module::manifest::RoleCodePaths::default();
        item.validate_in(ValidationMode::Test)
            .unwrap_or_else(|error| panic!("{id} test-build validation: {error}"));
        assert!(
            item.validate().is_err(),
            "{id} must be rejected by release-mode validation"
        );
        let protocol = item.protocol.as_ref().unwrap();
        assert_eq!(protocol.extension_id, extension_id);
        assert_eq!(protocol.lanes.len(), 2);
        assert_eq!(protocol.max_frame_bytes, 2_097_152);
        assert_eq!(protocol.queue_bytes, 1_048_576);
        assert_eq!(protocol.max_subsessions, 4);
        assert_eq!(
            protocol.drop_policy,
            match extension_id {
                60_000 => rete_module::manifest::DropPolicy::Never,
                60_001 => rete_module::manifest::DropPolicy::DropOldest,
                60_002 => rete_module::manifest::DropPolicy::CoalesceLatest,
                _ => unreachable!(),
            }
        );
        assert_eq!(
            catalog::synthetic_coalesce_key(extension_id),
            Some(coalesce_key)
        );
        synthetic.push(item);
    }

    let mut with_synthetic = manifests;
    with_synthetic.extend(synthetic);
    assert_eq!(with_synthetic.len(), 64);
    let host = generate_advertisement(
        AdvertiseRole::Host,
        Platform::Windows,
        &with_synthetic,
        |_, _| ModuleAdvertiseState::ACTIVE,
    )
    .unwrap();
    let host_ids: BTreeSet<u16> = host.items.iter().map(|item| item.extension_id).collect();
    for ext in [60_000, 60_001, 60_002] {
        assert!(
            host_ids.contains(&ext),
            "test-build host ad must include {ext}"
        );
    }
    let shipping_host =
        generate_seed_advertisement(AdvertiseRole::Host, Platform::Windows).unwrap();
    assert!(
        shipping_host
            .items
            .iter()
            .all(|item| !(60_000..=60_002).contains(&item.extension_id))
    );
    let shipping_controller =
        generate_seed_advertisement(AdvertiseRole::Controller, Platform::Windows).unwrap();
    assert!(
        shipping_controller
            .items
            .iter()
            .all(|item| !(60_000..=60_002).contains(&item.extension_id))
    );
}

#[test]
fn clipboard_files_bulk_path_contract_is_reconfirmed() {
    let manifests = manifests();
    let files = manifest(&manifests, "clipboard.files");
    assert_eq!(files.kind, ModuleKind::Optional);
    assert!(files.default_enabled);
    assert_eq!(files.roles, vec![Role::Host, Role::Controller]);
    assert_eq!(
        files.read_only_semantics,
        Some(rete_module::manifest::ReadOnlyKind::DownloadOnly)
    );
    assert_eq!(files.policy_tags, vec!["file-transfer"]);
    assert_eq!(
        files.session_modes,
        vec![
            SessionMode::Desktop,
            SessionMode::Application,
            SessionMode::Extension
        ]
    );
    assert_eq!(
        files
            .permissions
            .iter()
            .filter(|grant| grant.permission == rete_module::manifest::Permission::FileAccess)
            .flat_map(|grant| grant.roles.iter().copied())
            .collect::<BTreeSet<_>>(),
        BTreeSet::from([Role::Host, Role::Controller])
    );
    let protocol = files.protocol.as_ref().expect("ext 11 advertisement");
    assert_eq!(protocol.extension_id, 11);
    assert!(
        protocol.lanes.is_empty()
            && protocol.max_frame_bytes == 0
            && protocol.queue_bytes == 0
            && protocol.max_subsessions == 0,
        "clipboard.files keeps the M2-01 legacy file-transfer bulk path, not envelope lanes"
    );
    let deps: BTreeSet<(&str, Role, Role)> = files
        .depends_on
        .iter()
        .map(|dep| (dep.module.as_str(), dep.for_role, dep.target_role))
        .collect();
    assert_eq!(
        deps,
        BTreeSet::from([
            ("clipboard.backend", Role::Host, Role::Host),
            ("clipboard.backend", Role::Controller, Role::Controller),
        ])
    );

    for ad_role in [AdvertiseRole::Host, AdvertiseRole::Controller] {
        let ad = generate_seed_advertisement(ad_role, Platform::Windows).unwrap();
        let item = ad
            .items
            .iter()
            .find(|item| item.extension_id == 11)
            .expect("clipboard.files is advertised on Windows");
        match ad_role {
            AdvertiseRole::Host => {
                assert_eq!(item.actions_host, 0b11);
                assert_eq!(item.actions_controller, 0);
            }
            AdvertiseRole::Controller => {
                assert_eq!(item.actions_host, 0);
                assert_eq!(item.actions_controller, 0b11);
            }
        }
    }

    let full = compute_seed(
        &manifests,
        Profile::Full,
        &[Platform::Windows],
        Stage(1),
        None,
    )
    .unwrap();
    assert!(full.contains(&SeedUnit::new("clipboard.files", Role::Host)));
    assert!(full.contains(&SeedUnit::new("clipboard.files", Role::Controller)));
    assert!(full.contains(&SeedUnit::new("clipboard.backend", Role::Host)));
    assert!(full.contains(&SeedUnit::new("clipboard.backend", Role::Controller)));
    let controller = compute_seed(
        &manifests,
        Profile::Controller,
        &[Platform::Windows],
        Stage(1),
        None,
    )
    .unwrap();
    assert!(!controller.contains(&SeedUnit::new("clipboard.files", Role::Host)));
    assert!(controller.contains(&SeedUnit::new("clipboard.files", Role::Controller)));
    let agent = compute_seed(
        &manifests,
        Profile::Agent,
        &[Platform::Linux],
        Stage(1),
        None,
    )
    .unwrap();
    assert!(!agent.contains(&SeedUnit::new("clipboard.files", Role::Host)));
    assert!(!agent.contains(&SeedUnit::new("clipboard.files", Role::Controller)));
    let web = compute_seed(
        &manifests,
        Profile::WebConsole,
        &[Platform::Web, Platform::Server],
        Stage(1),
        None,
    )
    .unwrap();
    assert!(web.contains(&SeedUnit::new("clipboard.files", Role::Controller)));
    assert!(web.contains(&SeedUnit::new("clipboard.backend", Role::Controller)));
    for feature in BuildFeature::ALL {
        let test_seed = compute_seed(
            &manifests,
            Profile::Full,
            &[Platform::Windows],
            Stage(1),
            Some(feature),
        )
        .unwrap();
        assert!(test_seed.contains(&SeedUnit::new("clipboard.files", Role::Host)));
        assert!(test_seed.contains(&SeedUnit::new("clipboard.files", Role::Controller)));
    }
}
