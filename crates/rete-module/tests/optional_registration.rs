//! M2-02 existing Optional 20 registration, completeness and negative tests.

use std::collections::BTreeSet;

use rete_module::advertisement::{AdvertiseRole, ModuleAdvertiseState, generate_advertisement};
use rete_module::assembly::{
    AssemblyRequest, CapabilityResult, ModuleModeDecision, ModuleModeInput, PermissionInput,
    ProfileSeed, PureSessionModeGate, RuntimeToggle, SessionAdmissionInput, SessionGateInput,
    SessionModeEnforcement, assemble, build_dependency_closure,
};
use rete_module::audit::{AuditEventKind, AuditEventValue, classify_audit_event};
use rete_module::constraints::Constraints;
use rete_module::decision::{Decision, PolicyAction, Snapshot, SnapshotExceptionKind, evaluate};
use rete_module::manifest::seeds::seed_manifests;
use rete_module::manifest::{ModuleId, ModuleKind, Platform, Role, SessionMode};
use rete_module::optional::{
    EXISTING_OPTIONAL_MODULES, FacetStatus, OptionalFacet, OptionalRegistrationError,
    RUNTIME_TOGGLE_MAPPINGS, UI_SURFACE_SPECS, advertise_state, existing_optional_registrations,
    is_existing_optional, module_toggle_audit_event, module_toggle_audit_kind,
    representative_session_mode, runtime_toggle_mapping, ui_surface_spec,
    validate_optional_registrations, validate_seed_optional_registrations,
};
use rete_module::profile::Profile;

fn manifests() -> Vec<rete_module::manifest::ModuleManifest> {
    seed_manifests()
}

fn manifest<'a>(
    manifests: &'a [rete_module::manifest::ModuleManifest],
    id: &str,
) -> &'a rete_module::manifest::ModuleManifest {
    manifests
        .iter()
        .find(|item| item.id.as_str() == id)
        .unwrap_or_else(|| panic!("missing seed manifest {id}"))
}

fn selected_role(manifest: &rete_module::manifest::ModuleManifest) -> Role {
    if manifest.roles.contains(&Role::Host) {
        Role::Host
    } else if manifest.roles.contains(&Role::Controller) {
        Role::Controller
    } else if manifest.roles.contains(&Role::Local) {
        Role::Local
    } else {
        manifest.roles[0]
    }
}

fn selected_platform(manifest: &rete_module::manifest::ModuleManifest, role: Role) -> Platform {
    manifest
        .platforms
        .for_role(role)
        .first()
        .copied()
        .unwrap_or_else(|| panic!("no platform for {} role {}", manifest.id, role.key()))
}

fn request_for<'a>(
    manifests: &'a [rete_module::manifest::ModuleManifest],
    module: &str,
) -> AssemblyRequest<'a> {
    let manifest = manifest(manifests, module);
    let role = selected_role(manifest);
    let platform = selected_platform(manifest, role);
    let mut request = AssemblyRequest::new(manifest);
    request.subject.role = role;
    request.permissions = PermissionInput::all_granted(platform);
    request.session = SessionGateInput {
        admission: SessionAdmissionInput {
            requested_mode: representative_session_mode(manifest),
            host_view_only: false,
            support: rete_module::assembly::ModeSupport::all(),
        },
        policy_narrowing: None,
    };
    let closure = build_dependency_closure(manifests, module, role, platform, &[])
        .expect("optional module dependency closure builds");
    request.dependencies =
        closure.root_inputs(&mut |_node| Decision::allow(Constraints::unconstrained()));
    request
}

#[test]
fn existing_optional_registration_table_is_complete_and_consistent() {
    let manifests = manifests();
    let registrations = existing_optional_registrations(&manifests);
    let summary = validate_optional_registrations(&registrations, &manifests)
        .expect("existing Optional 20 registration must be complete");
    assert_eq!(summary.modules, 20);
    assert_eq!(summary.facets, 20 * OptionalFacet::ALL.len());

    assert_eq!(registrations.len(), 20);
    let actual_ids: Vec<&str> = registrations
        .iter()
        .map(|registration| registration.module.as_str())
        .collect();
    assert_eq!(actual_ids, EXISTING_OPTIONAL_MODULES);
    assert_eq!(
        actual_ids.iter().copied().collect::<BTreeSet<_>>().len(),
        20,
        "duplicate registrations are rejected"
    );
    assert_eq!(RUNTIME_TOGGLE_MAPPINGS.len(), 20);
    assert_eq!(UI_SURFACE_SPECS.len(), 20);
    assert_eq!(
        RUNTIME_TOGGLE_MAPPINGS
            .iter()
            .map(|mapping| mapping.module)
            .collect::<BTreeSet<_>>(),
        actual_ids.iter().copied().collect::<BTreeSet<_>>()
    );
    assert_eq!(
        UI_SURFACE_SPECS
            .iter()
            .map(|spec| spec.module)
            .collect::<BTreeSet<_>>(),
        actual_ids.iter().copied().collect::<BTreeSet<_>>()
    );

    for id in [
        "files.manager",
        "automation.cli",
        "automation.mcp",
        "net.port-forward",
        "session.recording",
        "ops.wall",
        "ops.power",
        "agent.headless",
        "ui.branding",
    ] {
        assert!(
            !is_existing_optional(id),
            "{id} is outside the M2-02 denominator"
        );
    }

    for registration in &registrations {
        assert_eq!(registration.facets.len(), OptionalFacet::ALL.len());
        let seen: BTreeSet<OptionalFacet> = registration
            .facets
            .iter()
            .map(|entry| entry.facet)
            .collect();
        assert_eq!(seen, OptionalFacet::ALL.into_iter().collect());
        for entry in &registration.facets {
            assert!(
                !entry.status.detail().trim().is_empty(),
                "{} facet {} must carry evidence or an N/A reason",
                registration.module,
                entry.facet
            );
            if matches!(entry.status, FacetStatus::NotApplicable(_)) {
                assert!(
                    entry.status.detail().contains(' ') || !entry.status.detail().is_empty(),
                    "{} facet {} N/A must have a reason",
                    registration.module,
                    entry.facet
                );
            }
        }
        let seeded = manifest(&manifests, &registration.module);
        assert_eq!(seeded.kind, ModuleKind::Optional);
        assert!(seeded.protocol.is_some() || seeded.tombstone_extension_id.is_some());
        assert!(ui_surface_spec(&registration.module).is_some());
    }

    // Toggle config mapping is a complete partition of the seed config_keys.
    for registration in &registrations {
        let module = registration.module.as_str();
        let mapping = runtime_toggle_mapping(module).expect("toggle mapping");
        let seeded = manifest(&manifests, module);
        let mut mapped: Vec<&str> = mapping.setting_keys.to_vec();
        if let Some(key) = mapping.enable_key {
            mapped.push(key);
        }
        let mapped: BTreeSet<&str> = mapped.into_iter().collect();
        let seed_keys: BTreeSet<&str> = seeded.config_keys.iter().map(String::as_str).collect();
        assert_eq!(mapped, seed_keys, "{module} config key mapping");
    }
}

#[test]
fn existing_optional_toggle_off_zeros_advertisement_bits_and_denies_disabled_local() {
    let manifests = manifests();
    let gate = PureSessionModeGate;

    for module in EXISTING_OPTIONAL_MODULES {
        let seeded = manifest(&manifests, module);
        let role = selected_role(seeded);
        let platform = selected_platform(seeded, role);

        // Local runtime toggle off -> advertisement bit zero / tombstone absent.
        match &seeded.protocol {
            Some(protocol) => {
                let extension_id = protocol.extension_id;
                let advertise_role = if seeded.roles.contains(&Role::Host) {
                    AdvertiseRole::Host
                } else {
                    AdvertiseRole::Controller
                };
                let active =
                    generate_advertisement(advertise_role, platform, &manifests, |_, item| {
                        if item.id.as_str() == module {
                            advertise_state(true, true, false)
                        } else {
                            ModuleAdvertiseState::ACTIVE
                        }
                    })
                    .unwrap();
                let active_item = active
                    .items
                    .iter()
                    .find(|item| item.extension_id == extension_id)
                    .unwrap_or_else(|| panic!("{module} active advertisement item missing"));
                let active_bits = active_item.actions_host | active_item.actions_controller;
                assert_ne!(active_bits, 0, "{module} active advertisement bits");

                for state in [
                    advertise_state(true, false, false),
                    advertise_state(true, true, true),
                ] {
                    let disabled =
                        generate_advertisement(advertise_role, platform, &manifests, |_, item| {
                            if item.id.as_str() == module {
                                state
                            } else {
                                ModuleAdvertiseState::ACTIVE
                            }
                        })
                        .unwrap();
                    let disabled_item = disabled
                        .items
                        .iter()
                        .find(|item| item.extension_id == extension_id)
                        .unwrap_or_else(|| panic!("{module} disabled item stays advertised"));
                    assert_eq!(disabled_item.actions_host, 0, "{module} host bits");
                    assert_eq!(
                        disabled_item.actions_controller, 0,
                        "{module} controller bits"
                    );
                }

                let included =
                    generate_advertisement(advertise_role, platform, &manifests, |_, item| {
                        if item.id.as_str() == module {
                            advertise_state(false, true, false)
                        } else {
                            ModuleAdvertiseState::ACTIVE
                        }
                    })
                    .unwrap();
                assert!(
                    included
                        .items
                        .iter()
                        .all(|item| item.extension_id != extension_id),
                    "{module} compile exclusion omits the item"
                );
            }
            None => {
                let extension_id = seeded
                    .tombstone_extension_id
                    .expect("non-advertised existing Optional keeps a tombstone id");
                for advertise_role in [AdvertiseRole::Host, AdvertiseRole::Controller] {
                    for candidate_platform in Platform::ALL {
                        for state in [
                            advertise_state(true, true, false),
                            advertise_state(true, false, false),
                            advertise_state(true, true, true),
                        ] {
                            let ad = generate_advertisement(
                                advertise_role,
                                candidate_platform,
                                &manifests,
                                |_, item| {
                                    if item.id.as_str() == module {
                                        state
                                    } else {
                                        ModuleAdvertiseState::ACTIVE
                                    }
                                },
                            )
                            .unwrap();
                            assert!(
                                ad.items
                                    .iter()
                                    .all(|item| item.extension_id != extension_id),
                                "{module} tombstone {extension_id} must not be advertised"
                            );
                        }
                    }
                }
            }
        }

        // Runtime toggle off -> disabled_local; policy deny -> policy_denied;
        // enabled -> allow; peer unsupported -> peer_unsupported.
        let enabled = request_for(&manifests, module);
        let evaluation = evaluate(&assemble(&enabled)).expect("enabled decision input valid");
        assert_eq!(
            evaluation.decision,
            Decision::allow(Constraints::unconstrained()),
            "{module} enabled decision"
        );

        let mut runtime_off = request_for(&manifests, module);
        runtime_off.runtime_toggle = RuntimeToggle::Disabled;
        let evaluation = evaluate(&assemble(&runtime_off)).expect("disabled decision input valid");
        assert_eq!(
            evaluation.decision,
            Decision::deny(rete_module::reason::ReasonCode::DisabledLocal),
            "{module} local runtime disabled"
        );
        assert_eq!(
            evaluation.display_reason,
            Some(rete_module::reason::ReasonCode::DisabledLocal)
        );

        let mut policy_off = request_for(&manifests, module);
        policy_off.local_policy = PolicyAction::Deny;
        let evaluation = evaluate(&assemble(&policy_off)).expect("policy deny input valid");
        assert_eq!(
            evaluation.decision,
            Decision::deny(rete_module::reason::ReasonCode::PolicyDenied),
            "{module} policy deny"
        );

        let mut not_included = request_for(&manifests, module);
        not_included.profile_seed = ProfileSeed::Excluded;
        assert_eq!(
            evaluate(&assemble(&not_included)).unwrap().decision,
            Decision::deny(rete_module::reason::ReasonCode::NotIncluded)
        );

        let mut peer_unsupported = request_for(&manifests, module);
        peer_unsupported.capability = CapabilityResult::Unsupported;
        assert_eq!(
            evaluate(&assemble(&peer_unsupported)).unwrap().decision,
            Decision::deny(rete_module::reason::ReasonCode::PeerUnsupported)
        );

        // Snapshot capture + local runtime disable exception contract.
        let snapshot = Snapshot::capture(module, Decision::allow(Constraints::unconstrained()), 10);
        let outcome = snapshot
            .evaluate_exception(SnapshotExceptionKind::LocalRuntimeDisabled)
            .expect("local runtime disable exception applies");
        assert_eq!(
            outcome.decision,
            Decision::deny(rete_module::reason::ReasonCode::DisabledLocal)
        );
        assert!(outcome.terminate_subsession);
        assert!(outcome.core_session_continues);
        assert_eq!(
            outcome.audit_reason,
            rete_module::reason::ReasonCode::DisabledLocal
        );

        // Session mode gate: gated Host/Controller modules enforce declared
        // modes; Local modules are outside the gate. Terminal also enforces N7.
        let in_mode = representative_session_mode(seeded);
        let decision = gate.check_module(&ModuleModeInput::from_manifest(seeded, in_mode, None));
        assert!(
            decision.is_allowed(),
            "{module} representative mode {in_mode:?} must be allowed"
        );
        for mode in SessionMode::ALL {
            let expected = if rete_module::assembly::module_is_session_gated(seeded) {
                let declared = if seeded.session_modes.is_empty() {
                    mode == SessionMode::Desktop
                } else {
                    seeded.session_modes.contains(&mode)
                };
                declared
                    && !(module == "terminal" && mode == SessionMode::Desktop)
                    && mode != SessionMode::ModuleStandalone
            } else {
                true
            };
            let actual = gate
                .check_module(&ModuleModeInput::from_manifest(seeded, mode, None))
                .is_allowed();
            assert_eq!(actual, expected, "{module} session mode {mode:?}");
        }
        if rete_module::assembly::module_is_session_gated(seeded) {
            assert!(matches!(
                gate.check_module(&ModuleModeInput::from_manifest(seeded, in_mode, Some(&[]),)),
                ModuleModeDecision::Deny { .. }
            ));
        }

        // Dependency closure builds for every declared role on its platform.
        for declared_role in &seeded.roles {
            let candidate = seeded.platforms.for_role(*declared_role);
            for platform in candidate {
                let closure =
                    build_dependency_closure(&manifests, module, *declared_role, *platform, &[])
                        .unwrap_or_else(|error| {
                            panic!("{module}@{:?} closure failed: {error}", declared_role)
                        });
                assert_eq!(closure.root.module.as_str(), module);
                assert_eq!(closure.root.role, *declared_role);
            }
        }
    }
}

#[test]
fn existing_optional_registration_audit_events_are_module_kind() {
    assert_eq!(module_toggle_audit_kind(), AuditEventKind::Module);
    assert_eq!(
        module_toggle_audit_event(true),
        AuditEventValue::ModuleEnabled
    );
    assert_eq!(
        module_toggle_audit_event(false),
        AuditEventValue::ModuleDisabled
    );
    for module in EXISTING_OPTIONAL_MODULES {
        let id = ModuleId::new(module);
        for enabled in [true, false] {
            let classification =
                classify_audit_event(module_toggle_audit_event(enabled), None, Some(&id))
                    .expect("toggle event classifies");
            assert_eq!(classification.kind(), Some(AuditEventKind::Module));
        }
    }
}

#[test]
fn existing_optional_config_toggle_mapping_reads_existing_keys() {
    let manifests = manifests();
    let default_lookup = |_key: &str| None::<bool>;
    for module in EXISTING_OPTIONAL_MODULES {
        let mapping = runtime_toggle_mapping(module).expect("mapping exists");
        assert!(
            mapping.enabled_from(&default_lookup),
            "{module} defaults enabled when config key is absent"
        );
        let seeded = manifest(&manifests, module);
        assert!(seeded.default_enabled);
    }

    assert!(
        !runtime_toggle_mapping("media.audio")
            .unwrap()
            .enabled_from(&|key| (key == "play_remote_sound").then_some(false))
    );
    assert!(
        runtime_toggle_mapping("media.audio")
            .unwrap()
            .enabled_from(&|key| (key == "play_remote_sound").then_some(true))
    );
    assert!(
        !runtime_toggle_mapping("terminal")
            .unwrap()
            .enabled_from(&|key| (key == "remote_terminal").then_some(false))
    );
    // terminal_shell is a setting key, not the enable toggle.
    assert!(
        runtime_toggle_mapping("terminal")
            .unwrap()
            .enabled_from(&|key| (key == "terminal_shell").then_some(false))
    );
    assert!(
        !runtime_toggle_mapping("display.privacy")
            .unwrap()
            .enabled_from(&|key| (key == "privacy_mode").then_some(false))
    );
    assert!(
        runtime_toggle_mapping("display.privacy")
            .unwrap()
            .enabled_from(&|key| (key == "privacy_saver").then_some(false))
    );
    assert!(
        runtime_toggle_mapping("devices.address-book")
            .unwrap()
            .enabled_from(&|key| (key == "device").then_some(false))
    );
}

#[test]
fn existing_optional_profile_gate_keeps_19_cell_contract() {
    let manifests = manifests();
    let full = rete_module::profile::current_seed(&manifests, Profile::Full, &Platform::ALL)
        .expect("full seed builds");
    for module in EXISTING_OPTIONAL_MODULES {
        assert!(
            full.iter().any(|unit| unit.module.as_str() == module),
            "{module} must remain in the full profile seed"
        );
    }
    let no_terminal = rete_module::profile::compute_seed(
        &manifests,
        Profile::Full,
        &Platform::ALL,
        rete_module::profile::CURRENT_STAGE,
        Some(rete_module::profile::BuildFeature::TestNoTerminal),
    )
    .expect("test-no-terminal seed builds");
    assert!(
        no_terminal
            .iter()
            .all(|unit| unit.module.as_str() != "terminal")
    );
    let no_mic = rete_module::profile::compute_seed(
        &manifests,
        Profile::Full,
        &Platform::ALL,
        rete_module::profile::CURRENT_STAGE,
        Some(rete_module::profile::BuildFeature::TestNoMic),
    )
    .expect("test-no-mic seed builds");
    assert!(
        no_mic
            .iter()
            .all(|unit| unit.module.as_str() != "media.mic")
    );
}

#[test]
fn negative_removing_any_registration_facet_or_module_fails_completeness() {
    let manifests = manifests();
    let base = existing_optional_registrations(&manifests);
    assert!(validate_optional_registrations(&base, &manifests).is_ok());

    // Removing one facet row from a module fails.
    let mut missing_facet = base.clone();
    let target = missing_facet
        .iter_mut()
        .find(|row| row.module == "media.audio")
        .unwrap();
    let index = target
        .facets
        .iter()
        .position(|entry| entry.facet == OptionalFacet::RuntimeToggle)
        .unwrap();
    target.facets.remove(index);
    let errors = validate_optional_registrations(&missing_facet, &manifests)
        .expect_err("removing one facet must fail");
    assert!(errors.iter().any(|error| matches!(
        error,
        OptionalRegistrationError::MissingFacet {
            module,
            facet: OptionalFacet::RuntimeToggle
        } if module == "media.audio"
    )));

    // Removing an entire module from the table fails.
    let mut missing_module = base.clone();
    missing_module.retain(|row| row.module != "clipboard.files");
    let errors = validate_optional_registrations(&missing_module, &manifests)
        .expect_err("removing a module must fail");
    assert!(errors.contains(&OptionalRegistrationError::MissingModule(
        "clipboard.files".to_owned()
    )));

    // Duplicate module and duplicate facet are rejected.
    let mut duplicate_module = base.clone();
    duplicate_module.push(base[0].clone());
    assert!(
        validate_optional_registrations(&duplicate_module, &manifests)
            .unwrap_err()
            .contains(&OptionalRegistrationError::DuplicateModule(
                base[0].module.clone()
            ))
    );

    let mut duplicate_facet = base.clone();
    let target = duplicate_facet
        .iter_mut()
        .find(|row| row.module == "terminal")
        .unwrap();
    let copy = target.facets[0].clone();
    target.facets.push(copy);
    assert!(
        validate_optional_registrations(&duplicate_facet, &manifests)
            .unwrap_err()
            .iter()
            .any(|error| matches!(
                error,
                OptionalRegistrationError::DuplicateFacet { module, .. } if module == "terminal"
            ))
    );

    // Unknown module is rejected.
    let mut unknown = base.clone();
    unknown.push(rete_module::optional::OptionalRegistration {
        module: "files.manager".to_owned(),
        facets: base[0].facets.clone(),
    });
    assert!(
        validate_optional_registrations(&unknown, &manifests)
            .unwrap_err()
            .contains(&OptionalRegistrationError::UnknownModule(
                "files.manager".to_owned()
            ))
    );

    // Empty evidence/N/A detail is rejected.
    let mut empty_detail = base.clone();
    let target = empty_detail
        .iter_mut()
        .find(|row| row.module == "system.update")
        .unwrap();
    let facet = target
        .facets
        .iter_mut()
        .find(|entry| entry.facet == OptionalFacet::UiSurface)
        .unwrap();
    facet.status = FacetStatus::Registered(String::new());
    assert!(
        validate_optional_registrations(&empty_detail, &manifests)
            .unwrap_err()
            .iter()
            .any(|error| matches!(
                error,
                OptionalRegistrationError::EmptyFacetDetail { module, facet: OptionalFacet::UiSurface }
                    if module == "system.update"
            ))
    );

    // The convenience wrapper passes on the frozen seed corpus.
    assert!(validate_seed_optional_registrations(&manifests).is_ok());
}
