//! M2-04 capability contract tests on the session/wire boundary: the complete
//! compatibility matrix (old/old, old/new, new/old, new/new), upgrade guidance,
//! cross-crate advertisement codec/budget/CapabilityUpdate consistency,
//! SessionMode x module enforcement through the link adapter, exclusive
//! module_busy refusal, standalone coarse/detailed boundaries and
//! information-limited refusal routes, and the synthetic envelope test modules
//! 60000..=60002.
//!
//! Traceability: `docs/prd/M2-04-capability-contract-traceability.md`.

mod common;

use std::collections::BTreeSet;
use std::fs;
use std::path::PathBuf;
use std::sync::Arc;

use common::{
    EXT_COALESCE, EXT_DROP, EXT_NEVER, empty_params, endpoint, synthetic_protocol,
    synthetic_protocols,
};
use rete_link::Problem;
use rete_link::enforcement::{ExclusiveModuleArbiter, SessionModeEnforcer};
use rete_link::envelope::{
    AcceptConstraints, EnvelopeLane, EnvelopeSide, FrameOutcome, SubsessionState,
};
use rete_link::secure::controller_intro;
use rete_link::standalone::{
    ApprovalDecision, CoarseRefusal, DECLARED_STANDALONE_MODULES, DeclaredStandaloneModule,
    DetailedJudgment, DetailedRefusal, EntitlementDecision, FILES_MANAGER_EXTENSION,
    HostCoarseDecision, PORT_FORWARD_EXTENSION, PairingBehavior, StandaloneBoundary, VerdictStage,
    host_standalone_coarse,
};
use rete_module::advertisement::{
    AdvertiseRole as ModuleAdvertiseRole, AdvertisedItem as ModuleAdvertisedItem,
    ModuleAdvertiseState, generate_advertisement, generate_seed_advertisement,
};
use rete_module::assembly::{
    AssemblyRequest, CapabilityResult, ModeSupport, PermissionInput, assemble,
};
use rete_module::decision::{Decision, evaluate};
use rete_module::manifest::seeds::seed_manifests;
use rete_module::manifest::{
    ModuleKind, ModuleManifest, Platform, Role, SessionMode as ModuleSessionMode, Sharing,
};
use rete_module::pending::{RefusalModuleKind, RefusalRoute, refusal_route};
use rete_module::reason::ReasonCode;
use rete_proto::advertisement::{
    AdvertiseRole as ProtoAdvertiseRole, AdvertisedItem as ProtoAdvertisedItem,
    Advertisement as ProtoAdvertisement, AdvertisementError, AdvertisementTracker,
    CapabilitySender, MAX_ADVERTISED_MODULES, MAX_ADVERTISEMENT_BYTES, UpdateError, UpdateOutcome,
};
use rete_proto::envelope::EnvelopeKind;
use rete_proto::framing;
use rete_proto::handshake::{HostVerdict, Pattern, Refusal, SessionMode as WireSessionMode};
use rete_proto::negotiation::{
    SESSION_1, SESSION_2, SessionNegotiationError as NegotiationError, SessionPolicy,
    controller_accept, host_select, validate_peer_range,
};
use rete_proto::session::{ControllerMsg, HostMsg, QualitySettings};

fn legacy() -> SessionPolicy {
    SessionPolicy::legacy()
}

fn ranged(min: u16, max: u16, floor: u16) -> SessionPolicy {
    SessionPolicy::new(min, max, floor, true)
}

fn scalar_only(version: u16) -> SessionPolicy {
    SessionPolicy::new(version, version, version, false)
}

fn manifests() -> Vec<ModuleManifest> {
    seed_manifests()
}

fn manifest<'a>(manifests: &'a [ModuleManifest], id: &str) -> &'a ModuleManifest {
    manifests
        .iter()
        .find(|item| item.id.as_str() == id)
        .unwrap_or_else(|| panic!("missing seed manifest {id}"))
}

fn allowed_mode(manifest: &ModuleManifest) -> ModuleSessionMode {
    match manifest.id.as_str() {
        "terminal" => ModuleSessionMode::Terminal,
        "app.remote" => ModuleSessionMode::Application,
        "session.view-only" => ModuleSessionMode::ViewOnly,
        "session.device-action" => ModuleSessionMode::DeviceAction,
        _ => manifest
            .session_modes
            .first()
            .copied()
            .unwrap_or(ModuleSessionMode::Desktop),
    }
}

fn expected_mode_allowed(manifest: &ModuleManifest, mode: ModuleSessionMode) -> bool {
    if manifest.id.as_str() == "terminal" && mode == ModuleSessionMode::Desktop {
        return false;
    }
    let gated = manifest.kind == ModuleKind::Optional
        && (manifest.roles.contains(&Role::Host) || manifest.roles.contains(&Role::Controller));
    if !gated {
        return true;
    }
    if mode == ModuleSessionMode::ModuleStandalone {
        return manifest.session_modes.contains(&mode);
    }
    if manifest.session_modes.is_empty() {
        return mode == ModuleSessionMode::Desktop;
    }
    manifest.session_modes.contains(&mode)
}

fn module_role_to_proto(role: ModuleAdvertiseRole) -> ProtoAdvertiseRole {
    match role {
        ModuleAdvertiseRole::Host => ProtoAdvertiseRole::Host,
        ModuleAdvertiseRole::Controller => ProtoAdvertiseRole::Controller,
    }
}

fn push_uint(out: &mut Vec<u8>, value: u16) {
    if value < 24 {
        out.push(value as u8);
    } else if value <= u16::from(u8::MAX) {
        out.push(24);
        out.push(value as u8);
    } else {
        out.push(25);
        out.extend_from_slice(&value.to_be_bytes());
    }
}

fn raw_item(extension_id: u16, min: u16, max: u16, roles: u8, host: u16, ctrl: u16) -> Vec<u8> {
    let mut out = vec![0x86];
    for value in [extension_id, min, max, u16::from(roles), host, ctrl] {
        push_uint(&mut out, value);
    }
    out
}

fn raw_ad(items: &[Vec<u8>]) -> Vec<u8> {
    let mut out = Vec::new();
    if items.len() < 24 {
        out.push(0x80 | items.len() as u8);
    } else {
        out.push(0x98);
        out.push(items.len() as u8);
    }
    for item in items {
        out.extend_from_slice(item);
    }
    out
}

#[test]
fn compatibility_matrix_all_four_quadrants_and_thirteen_cells_are_fixed() {
    assert_eq!(SESSION_1, 1);
    assert_eq!(SESSION_2, 2);
    assert_eq!(legacy().range_wire(), None);
    assert_eq!(ranged(2, 2, 2).range_wire(), Some([2, 2]));
    assert_eq!(scalar_only(2).range_wire(), None);

    // Old controller x old host: existing SESSION 1 behavior.
    assert_eq!(host_select(legacy(), 1, None), Ok(1));
    assert_eq!(controller_accept(legacy(), 1, None), Ok(1));

    // Old controller x new host: explicit rejection, no silent downgrade.
    assert_eq!(
        host_select(ranged(2, 2, 2), 1, None),
        Err(NegotiationError::NoIntersection)
    );
    assert_eq!(
        controller_accept(legacy(), 2, None),
        Err(NegotiationError::SelectedOutOfRange {
            selected: 2,
            min: 1,
            max: 1
        })
    );

    // New controller x old host: explicit rejection.
    assert_eq!(
        host_select(legacy(), 2, Some([2, 2])),
        Err(NegotiationError::NoIntersection)
    );
    assert_eq!(
        controller_accept(ranged(2, 2, 2), 1, None),
        Err(NegotiationError::SelectedOutOfRange {
            selected: 1,
            min: 2,
            max: 2
        })
    );

    // Upgrade guidance: both directions are final and carry the newer/older
    // peer direction in the display problem and the client locales.
    let peer_newer = Problem::PeerIncompatible { peer: 2, ours: 1 };
    let peer_older = Problem::PeerIncompatible { peer: 1, ours: 2 };
    assert_eq!(
        peer_newer.to_string(),
        "incompatible end-to-end protocol (host 2, this computer 1)"
    );
    assert_eq!(
        peer_older.to_string(),
        "incompatible end-to-end protocol (host 1, this computer 2)"
    );
    assert!(peer_newer.is_final() && peer_older.is_final());
    let en = fs::read_to_string(
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../client/src/locales/en.ts"),
    )
    .expect("english locale is present");
    assert!(
        en.contains("please update Rete on this computer"),
        "newer peer must tell the local user to update Rete"
    );
    assert!(
        en.contains("ask its user to update Rete"),
        "older peer must tell the local user to update the peer"
    );
    let ko = fs::read_to_string(
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../client/src/locales/ko.ts"),
    )
    .expect("korean locale is present");
    assert!(ko.contains("reason.peer_unsupported.action"));
    assert!(ko.contains("업데이트"));
    let reason_hint = fs::read_to_string(
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../client/src/locales/en.ts"),
    )
    .unwrap();
    assert!(reason_hint.contains("Update the app on the remote device."));

    // New x new cell 3..13: range negotiation, missing selected equivalence,
    // invalid ranges, floors and local audit.
    assert_eq!(host_select(ranged(2, 2, 2), 2, Some([2, 3])), Ok(2));
    assert_eq!(controller_accept(ranged(2, 3, 2), 2, Some(2)), Ok(2));
    assert_eq!(host_select(scalar_only(2), 2, Some([2, 3])), Ok(2));
    assert_eq!(controller_accept(ranged(2, 3, 2), 2, None), Ok(2));
    assert_eq!(host_select(ranged(2, 2, 2), 2, None), Ok(2));
    assert_eq!(controller_accept(scalar_only(2), 2, None), Ok(2));
    assert_eq!(
        host_select(ranged(2, 3, 2), 4, Some([4, 5])),
        Err(NegotiationError::NoIntersection)
    );
    assert_eq!(
        host_select(ranged(2, 3, 2), 2, Some([3, 2])),
        Err(NegotiationError::InvalidRange)
    );
    assert_eq!(
        host_select(SessionPolicy::new(3, 2, 2, true), 2, Some([2, 3])),
        Err(NegotiationError::InvalidPolicy)
    );
    assert_eq!(
        validate_peer_range(2, Some([3, 2])),
        Err(NegotiationError::InvalidRange)
    );
    assert_eq!(
        host_select(ranged(2, 3, 2), 1, Some([2, 3])),
        Err(NegotiationError::InvalidRange)
    );
    assert_eq!(
        host_select(ranged(2, 3, 2), 4, Some([2, 3])),
        Err(NegotiationError::InvalidRange)
    );
    assert_eq!(host_select(ranged(3, 3, 3), 2, Some([2, 3])), Ok(3));
    assert_eq!(controller_accept(ranged(2, 3, 2), 3, Some(3)), Ok(3));
    assert_eq!(host_select(ranged(2, 3, 2), 3, Some([3, 4])), Ok(3));
    assert_eq!(controller_accept(ranged(3, 4, 3), 2, Some(3)), Ok(3));
    assert_eq!(
        controller_accept(ranged(3, 4, 3), 2, Some(2)),
        Err(NegotiationError::SelectedOutOfRange {
            selected: 2,
            min: 3,
            max: 4
        })
    );
    assert_eq!(
        controller_accept(ranged(3, 4, 3), 2, Some(5)),
        Err(NegotiationError::SelectedOutOfRange {
            selected: 5,
            min: 3,
            max: 4
        })
    );
    assert_eq!(
        controller_accept(ranged(2, 4, 2), 3, Some(2)),
        Err(NegotiationError::SelectedBelowScalar {
            selected: 2,
            scalar: 3
        })
    );
    let floor_error = controller_accept(ranged(2, 3, 3), 2, Some(2)).unwrap_err();
    assert_eq!(
        floor_error,
        NegotiationError::ControllerFloorExceeded {
            selected: 2,
            floor: 3
        }
    );
    assert_eq!(
        floor_error.audit_event().map(|event| event.name()),
        Some("session_floor_exceeded")
    );
    assert_eq!(
        host_select(ranged(2, 3, 3), 2, Some([2, 2])),
        Err(NegotiationError::HostFloorAboveSelection {
            selected: 2,
            floor: 3
        })
    );
    assert_eq!(host_select(ranged(2, 3, 3), 2, Some([2, 3])), Ok(3));
    assert_eq!(
        host_select(SessionPolicy::new(1, 1, 2, false), 1, None),
        Err(NegotiationError::InvalidPolicy)
    );

    // Refused verdicts never expose a capability advertisement, even if the
    // append bytes were populated; the selected version and capability are
    // ignored on refusal.
    let mut refused = HostVerdict {
        version: 2,
        refused: Some(Refusal::Incompatible),
        selected_session_version: Some(2),
        capabilities: Some(vec![0x81, 0x86, 1, 1, 1, 2, 0, 0]),
    };
    assert_eq!(refused.capability_advertisement().unwrap(), None);
    refused
        .set_capability_advertisement(&ProtoAdvertisement::empty())
        .unwrap();
    assert_eq!(refused.capabilities, None);
    assert_eq!(refused.selected_session_version, Some(2));
}

#[test]
fn new_new_negotiation_advertisement_drives_module_by_module_decisions() {
    // Highest shared generation [2,3] x [2,2] is selected as 2.
    assert_eq!(host_select(ranged(2, 2, 2), 2, Some([2, 3])), Ok(2));
    assert_eq!(controller_accept(ranged(2, 3, 2), 2, Some(2)), Ok(2));

    let manifests = manifests();
    for platform in Platform::ALL {
        let host_ad = generate_seed_advertisement(ModuleAdvertiseRole::Host, platform).unwrap();
        let decoded = ProtoAdvertisement::decode(&host_ad.encode(), ProtoAdvertiseRole::Host)
            .expect("module-generated advertisement decodes in the wire codec");
        for item in &manifests {
            let Some(protocol) = &item.protocol else {
                continue;
            };
            let advertised = decoded.items.iter().find(|advertised| {
                advertised.extension_id == protocol.extension_id
                    && advertised.wire_min <= protocol.wire_max
                    && protocol.wire_min <= advertised.wire_max
                    && advertised.wire_min.max(protocol.wire_security_floor)
                        <= advertised.wire_max.min(protocol.wire_max)
            });
            let mut request = AssemblyRequest::new(item);
            request.subject.role = Role::Host;
            request.permissions = PermissionInput::all_granted(platform);
            request.session.admission.requested_mode = allowed_mode(item);
            request.capability = if advertised.is_some() {
                CapabilityResult::Supported
            } else {
                CapabilityResult::Unsupported
            };
            let evaluation = evaluate(&assemble(&request)).expect("valid decision input");
            if advertised.is_some() {
                assert!(
                    !matches!(
                        evaluation.decision,
                        Decision::Deny {
                            reason: ReasonCode::PeerUnsupported
                        }
                    ),
                    "{} advertised on {platform:?} must not be peer_unsupported",
                    item.id
                );
            } else {
                assert_eq!(
                    evaluation.decision,
                    Decision::Deny {
                        reason: ReasonCode::PeerUnsupported
                    },
                    "{} absent from {platform:?} host advertisement is peer_unsupported",
                    item.id
                );
            }
        }
    }
}

#[test]
fn module_advertisements_round_trip_and_respect_codec_budgets() {
    assert_eq!(
        rete_module::advertisement::MAX_ADVERTISEMENT_BYTES,
        MAX_ADVERTISEMENT_BYTES
    );
    assert_eq!(
        rete_module::advertisement::MAX_ADVERTISED_MODULES,
        MAX_ADVERTISED_MODULES
    );
    assert_eq!(MAX_ADVERTISEMENT_BYTES, 4096);
    assert_eq!(MAX_ADVERTISED_MODULES, 64);

    for module_role in [ModuleAdvertiseRole::Host, ModuleAdvertiseRole::Controller] {
        let proto_role = module_role_to_proto(module_role);
        for platform in Platform::ALL {
            let ad = generate_seed_advertisement(module_role, platform).unwrap();
            let bytes = ad.encode();
            assert!(bytes.len() <= MAX_ADVERTISEMENT_BYTES);
            let decoded = ProtoAdvertisement::decode(&bytes, proto_role).unwrap();
            assert_eq!(decoded.items.len(), ad.items.len());
            for (expected, actual) in ad.items.iter().zip(&decoded.items) {
                let ModuleAdvertisedItem {
                    extension_id,
                    wire_min,
                    wire_max,
                    roles,
                    actions_host,
                    actions_controller,
                } = *expected;
                assert_eq!(
                    *actual,
                    ProtoAdvertisedItem {
                        extension_id,
                        wire_min,
                        wire_max,
                        roles,
                        actions_host,
                        actions_controller,
                    }
                );
            }
            assert_eq!(decoded.encode().unwrap(), bytes);
        }
    }

    // 64-module sender cap and 64-module decoder count cap.
    let sixty_five: Vec<ProtoAdvertisedItem> = (1..=65u16)
        .map(|extension_id| ProtoAdvertisedItem {
            extension_id,
            wire_min: 1,
            wire_max: 1,
            roles: 1,
            actions_host: 1,
            actions_controller: 0,
        })
        .collect();
    assert_eq!(
        ProtoAdvertisement {
            items: sixty_five.clone()
        }
        .encode(),
        Err(AdvertisementError::TooManyModules)
    );
    let raw_sixty_five = raw_ad(
        &(1..=65u16)
            .map(|ext| raw_item(ext, 1, 1, 1, 1, 0))
            .collect::<Vec<_>>(),
    );
    assert_eq!(
        ProtoAdvertisement::decode(&raw_sixty_five, ProtoAdvertiseRole::Host),
        Err(AdvertisementError::TooManyModules)
    );

    // 4 KiB decoder cap (and sender encode keeps 64 items well under it).
    let too_large = vec![0x80u8; MAX_ADVERTISEMENT_BYTES + 1];
    assert_eq!(
        ProtoAdvertisement::decode(&too_large, ProtoAdvertiseRole::Host),
        Err(AdvertisementError::TooLarge)
    );

    // Synthetic 60000..=60002 ids decode as known advertised test-build ids.
    let synthetic_items = [60_000u16, 60_001, 60_002]
        .into_iter()
        .map(|extension_id| ProtoAdvertisedItem {
            extension_id,
            wire_min: 1,
            wire_max: 1,
            roles: 1,
            actions_host: 0,
            actions_controller: 0,
        })
        .collect::<Vec<_>>();
    let synthetic_bytes = ProtoAdvertisement {
        items: synthetic_items,
    }
    .encode()
    .unwrap();
    let decoded = ProtoAdvertisement::decode(&synthetic_bytes, ProtoAdvertiseRole::Host).unwrap();
    assert_eq!(decoded.items.len(), 3);
}

#[test]
fn capability_update_after_advertisement_stays_consistent_for_both_roles() {
    let manifests = manifests();
    for (module_role, proto_role, platform) in [
        (
            ModuleAdvertiseRole::Host,
            ProtoAdvertiseRole::Host,
            Platform::Windows,
        ),
        (
            ModuleAdvertiseRole::Controller,
            ProtoAdvertiseRole::Controller,
            Platform::Windows,
        ),
    ] {
        let initial_ad = generate_seed_advertisement(module_role, platform).unwrap();
        let initial_bytes = initial_ad.encode();
        let initial_decoded = ProtoAdvertisement::decode(&initial_bytes, proto_role).unwrap();
        let mut tracker = AdvertisementTracker::new(proto_role, initial_decoded.clone());
        assert_eq!(tracker.generation(), 0);
        assert_eq!(tracker.advertisement(), &initial_decoded);
        let mic_initial = initial_decoded
            .items
            .iter()
            .find(|item| item.extension_id == 2)
            .expect("media.mic is advertised for both roles on Windows");
        assert!(
            (mic_initial.actions_host | mic_initial.actions_controller) != 0,
            "active media.mic item carries action bits"
        );

        // Runtime toggle off: module remains advertised with zero bits and the
        // full list is sent in a control-lane CapabilityUpdate generation 1.
        let updated_ad = generate_advertisement(module_role, platform, &manifests, |_, item| {
            if item.id.as_str() == "media.mic" {
                ModuleAdvertiseState {
                    included: true,
                    runtime_enabled: false,
                    policy_disabled: false,
                }
            } else {
                ModuleAdvertiseState::ACTIVE
            }
        })
        .unwrap();
        let updated_bytes = updated_ad.encode();
        let updated_decoded = ProtoAdvertisement::decode(&updated_bytes, proto_role).unwrap();
        let mic_updated = updated_decoded
            .items
            .iter()
            .find(|item| item.extension_id == 2)
            .expect("disabled media.mic stays advertised");
        assert_eq!(mic_updated.actions_host, 0);
        assert_eq!(mic_updated.actions_controller, 0);

        let mut sender = CapabilitySender::new(proto_role, Pattern::Known);
        let update = sender.next_update(updated_bytes.clone()).unwrap();
        assert_eq!(update.capability_generation, 1);
        assert_eq!(sender.generation(), 1);

        // Control-lane wire roundtrip in both directions.
        match proto_role {
            ProtoAdvertiseRole::Host => {
                let wire = framing::to_vec(&HostMsg::CapabilityUpdate(update.clone()));
                let decoded: HostMsg = framing::decode_known(&wire).unwrap();
                match decoded {
                    HostMsg::CapabilityUpdate(back) => assert_eq!(back, update),
                    other => panic!("expected HostMsg::CapabilityUpdate, got {other:?}"),
                }
            }
            ProtoAdvertiseRole::Controller => {
                let wire = framing::to_vec(&ControllerMsg::CapabilityUpdate(update.clone()));
                let decoded: ControllerMsg = framing::decode_known(&wire).unwrap();
                match decoded {
                    ControllerMsg::CapabilityUpdate(back) => assert_eq!(back, update),
                    other => panic!("expected ControllerMsg::CapabilityUpdate, got {other:?}"),
                }
            }
        }

        let outcome = tracker.apply_update(&update);
        assert_eq!(
            outcome,
            UpdateOutcome::Applied {
                previous_generation: 0,
                new_generation: 1
            }
        );
        assert_eq!(tracker.generation(), 1);
        assert_eq!(tracker.advertisement(), &updated_decoded);

        // Stale generations are discarded without changing the advertisement.
        assert_eq!(
            tracker.apply_update(&update),
            UpdateOutcome::StaleGeneration {
                current_generation: 1,
                received_generation: 1
            }
        );
        assert_eq!(tracker.advertisement(), &updated_decoded);

        // Malformed/over-budget updates are rejected and retain the previous
        // advertisement and generation.
        let malformed = rete_proto::advertisement::CapabilityUpdate {
            capability_generation: 2,
            capabilities: vec![0xff],
        };
        assert!(matches!(
            tracker.apply_update(&malformed),
            UpdateOutcome::Rejected(_)
        ));
        assert_eq!(tracker.generation(), 1);
        assert_eq!(tracker.advertisement(), &updated_decoded);

        // First-pattern safety-code gate blocks capability updates until the
        // user confirms the safety code.
        let mut first = CapabilitySender::new(proto_role, Pattern::First);
        assert!(first.safety_gate_closed());
        assert!(!first.may_send_capability_update());
        assert!(!first.may_use_peer_advertisement());
        assert_eq!(
            first.next_update(initial_bytes.clone()),
            Err(UpdateError::SafetyCodeUnconfirmed)
        );
        first.confirm_safety_code();
        assert!(first.next_update(initial_bytes).is_ok());
    }

    // Handshake slots carry the same canonical advertisement; verdict refusal
    // drops capability bytes.
    let host_ad =
        generate_seed_advertisement(ModuleAdvertiseRole::Host, Platform::Windows).unwrap();
    let controller_ad =
        generate_seed_advertisement(ModuleAdvertiseRole::Controller, Platform::Windows).unwrap();
    let host_proto =
        ProtoAdvertisement::decode(&host_ad.encode(), ProtoAdvertiseRole::Host).unwrap();
    let controller_proto =
        ProtoAdvertisement::decode(&controller_ad.encode(), ProtoAdvertiseRole::Controller)
            .unwrap();
    let mut intro = controller_intro(
        "ctl",
        "test",
        QualitySettings::default(),
        true,
        vec![],
        false,
    );
    intro
        .set_capability_advertisement(&controller_proto)
        .unwrap();
    assert_eq!(
        intro.capability_advertisement().unwrap(),
        Some(controller_proto)
    );
    intro.validate_handshake_budget().unwrap();
    let mut verdict = HostVerdict {
        version: 2,
        refused: None,
        selected_session_version: Some(2),
        capabilities: None,
    };
    verdict.set_capability_advertisement(&host_proto).unwrap();
    assert_eq!(
        verdict.capability_advertisement().unwrap(),
        Some(host_proto)
    );
    verdict.validate_handshake_budget().unwrap();
    let refused = HostVerdict {
        version: 2,
        refused: Some(Refusal::Incompatible),
        selected_session_version: None,
        capabilities: None,
    };
    assert_eq!(refused.capability_advertisement().unwrap(), None);
}

#[test]
fn session_mode_enforcer_matches_prd2_matrix_and_view_only_downgrade_for_all_modules() {
    let manifests = manifests();
    let enforcer = SessionModeEnforcer::new();
    for item in &manifests {
        for mode in ModuleSessionMode::ALL {
            let expected = expected_mode_allowed(item, mode);
            let decision = enforcer.check_module(item.id.as_str(), mode, None);
            assert_eq!(
                decision.is_allowed(),
                expected,
                "link session gate {} in {mode:?}",
                item.id
            );
        }
    }

    // View-only downgrade on the wire admission path, then module gate.
    let admission = enforcer.admit_wire(WireSessionMode::Desktop, true, ModeSupport::all());
    assert_eq!(
        admission,
        rete_module::assembly::SessionAdmission::Open {
            effective_mode: ModuleSessionMode::ViewOnly,
            downgraded_from: Some(ModuleSessionMode::Desktop),
        }
    );
    assert!(enforcer.downgrades_to_view_only(WireSessionMode::Desktop, true));
    assert!(!enforcer.downgrades_to_view_only(WireSessionMode::Terminal, true));
    let existing = manifests
        .iter()
        .filter(|item| item.kind == ModuleKind::Optional && item.default_enabled);
    let mut gated = 0usize;
    for item in existing {
        if item.roles.contains(&Role::Host) || item.roles.contains(&Role::Controller) {
            gated += 1;
            let expected = expected_mode_allowed(item, ModuleSessionMode::ViewOnly);
            let allowed =
                enforcer.module_allowed(item.id.as_str(), WireSessionMode::ViewOnly, None);
            assert_eq!(allowed, expected, "view-only downgrade request {}", item.id);
            if !allowed {
                assert_eq!(
                    enforcer.check_wire_module(item.id.as_str(), WireSessionMode::ViewOnly, None),
                    rete_module::assembly::ModuleModeDecision::Deny {
                        reason: ReasonCode::SessionModeForbidden
                    }
                );
            }
        }
    }
    assert_eq!(gated, 16);
    // SessionPolicy narrowing can only remove declared modes.
    let allowed = enforcer.module_allowed(
        "media.mic",
        WireSessionMode::Extension(rete_proto::handshake::ExtensionResolution {
            width: 1920,
            height: 1080,
        }),
        Some(&[ModuleSessionMode::Desktop]),
    );
    assert!(!allowed);
}

#[test]
fn exclusive_modules_report_module_busy_and_never_preempt_the_holder() {
    let manifests = manifests();
    let exclusive: BTreeSet<&str> = manifests
        .iter()
        .filter(|item| item.sharing == Sharing::Exclusive)
        .map(|item| item.id.as_str())
        .collect();
    assert_eq!(
        exclusive,
        BTreeSet::from(["media.mic", "display.privacy", "display.virtual"])
    );
    for id in exclusive {
        let arbiter = Arc::new(ExclusiveModuleArbiter::new());
        let lease = arbiter.acquire(id, 1).unwrap();
        assert_eq!(
            arbiter.acquire(id, 2).err(),
            Some(ReasonCode::ModuleBusy),
            "{id} must refuse the second session with module_busy"
        );
        assert_eq!(arbiter.holder(id).unwrap().session_id, 1);
        drop(lease);
        assert!(
            arbiter.acquire(id, 2).is_ok(),
            "{id} becomes available after the holder drops"
        );
    }
    let arbiter = Arc::new(ExclusiveModuleArbiter::new());
    let _first = arbiter.acquire("clipboard.files", 1).unwrap();
    assert!(
        arbiter.acquire("clipboard.files", 2).is_ok(),
        "Shared modules are not exclusive"
    );
}

#[test]
fn standalone_coarse_detailed_boundary_and_information_limited_refusal_are_fixed() {
    let manifests = manifests();
    assert_eq!(
        DECLARED_STANDALONE_MODULES,
        ["files.manager", "net.port-forward"]
    );
    for (id, extension_id) in [
        ("files.manager", FILES_MANAGER_EXTENSION),
        ("net.port-forward", PORT_FORWARD_EXTENSION),
    ] {
        let item = manifest(&manifests, id);
        assert_eq!(item.protocol.as_ref().unwrap().extension_id, extension_id);
        assert!(
            item.session_modes
                .contains(&ModuleSessionMode::ModuleStandalone)
        );
        assert_eq!(item.session_modes.len(), 2);
    }

    // Coarse stage has exactly three causes; all policy/product/approval/peer
    // causes are detailed-stage only.
    let coarse: Vec<StandaloneBoundary> = StandaloneBoundary::ALL
        .into_iter()
        .filter(|cause| cause.stage() == VerdictStage::Coarse)
        .collect();
    assert_eq!(
        coarse,
        vec![
            StandaloneBoundary::VersionIncompatible,
            StandaloneBoundary::PairingRequired,
            StandaloneBoundary::StandaloneModeUnsupported,
        ]
    );
    assert_eq!(StandaloneBoundary::ALL.len(), 16);
    for cause in StandaloneBoundary::ALL {
        assert!(!cause.allows_fallback());
        match cause.stage() {
            VerdictStage::Coarse => {
                assert!(cause.coarse_refusal().is_some());
                assert!(cause.detailed_refusal().is_none());
            }
            VerdictStage::Detailed => {
                assert!(cause.coarse_refusal().is_none());
                assert!(cause.detailed_refusal().is_some());
            }
        }
        let expected_pairing = if matches!(
            cause,
            StandaloneBoundary::VersionIncompatible | StandaloneBoundary::PairingRequired
        ) {
            PairingBehavior::NeverStore
        } else {
            PairingBehavior::Store
        };
        assert_eq!(cause.pairing_behavior(), expected_pairing);
    }
    for cause in [
        StandaloneBoundary::PolicyDenied,
        StandaloneBoundary::ApprovalDenied,
        StandaloneBoundary::EntitlementRequired,
        StandaloneBoundary::EntitlementExpired,
        StandaloneBoundary::PeerUnsupported,
        StandaloneBoundary::SessionModeForbidden,
        StandaloneBoundary::ModuleBusy,
        StandaloneBoundary::TemporarilyUnavailable,
    ] {
        assert_eq!(cause.stage(), VerdictStage::Detailed);
        assert_eq!(cause.pairing_behavior(), PairingBehavior::Store);
    }

    let declared = |host_files: bool, host_platform_files: bool| DeclaredStandaloneModule {
        module: "files.manager",
        extension_id: FILES_MANAGER_EXTENSION,
        host_included: host_files,
        host_platform_supported: host_platform_files,
        controller_included: true,
        controller_platform_supported: true,
    };
    let port_down = DeclaredStandaloneModule {
        module: "net.port-forward",
        extension_id: PORT_FORWARD_EXTENSION,
        host_included: false,
        host_platform_supported: false,
        controller_included: true,
        controller_platform_supported: true,
    };
    assert_eq!(
        host_standalone_coarse(false, true, &[declared(true, true)]),
        HostCoarseDecision::Refuse(CoarseRefusal::Incompatible)
    );
    assert_eq!(
        host_standalone_coarse(true, false, &[declared(true, true)]),
        HostCoarseDecision::Refuse(CoarseRefusal::PairingRequired)
    );
    assert_eq!(
        host_standalone_coarse(true, true, &[declared(false, true), port_down.clone()]),
        HostCoarseDecision::Refuse(CoarseRefusal::ModuleStandaloneUnavailable)
    );
    assert_eq!(
        host_standalone_coarse(true, true, &[declared(true, false), port_down]),
        HostCoarseDecision::Refuse(CoarseRefusal::ModuleStandaloneUnavailable)
    );
    assert_eq!(
        host_standalone_coarse(true, true, &[declared(true, true)]),
        HostCoarseDecision::Accept
    );
    for cause in [
        CoarseRefusal::Incompatible,
        CoarseRefusal::PairingRequired,
        CoarseRefusal::ModuleStandaloneUnavailable,
    ] {
        assert!(!cause.allows_fallback());
        let verdict = HostCoarseDecision::Refuse(cause).verdict(2, Some(2));
        assert_eq!(verdict.refused, Some(cause.refusal()));
        assert_eq!(verdict.capabilities, None);
        assert_eq!(verdict.selected_session_version, None);
    }
    assert!(!CoarseRefusal::Incompatible.stores_pairing());
    assert!(!CoarseRefusal::PairingRequired.stores_pairing());
    assert!(CoarseRefusal::ModuleStandaloneUnavailable.stores_pairing());
    let accepted = HostCoarseDecision::Accept.verdict(2, Some(2));
    assert_eq!(accepted.refused, None);
    assert_eq!(accepted.selected_session_version, Some(2));
    assert_eq!(accepted.capabilities, None, "blind negotiation");

    // Detailed judgment ordering and approval Pending semantics.
    let default = DetailedJudgment::default();
    assert_eq!(default.evaluate(), None);
    let cases: [(DetailedJudgment, Option<DetailedRefusal>); 7] = [
        (
            DetailedJudgment {
                peer_supports_module: false,
                ..default
            },
            Some(DetailedRefusal::PeerUnsupported),
        ),
        (
            DetailedJudgment {
                runtime_enabled: false,
                ..default
            },
            Some(DetailedRefusal::DisabledLocal),
        ),
        (
            DetailedJudgment {
                policy_allowed: false,
                ..default
            },
            Some(DetailedRefusal::PolicyDenied),
        ),
        (
            DetailedJudgment {
                entitlement: EntitlementDecision::Required,
                ..default
            },
            Some(DetailedRefusal::EntitlementRequired),
        ),
        (
            DetailedJudgment {
                entitlement: EntitlementDecision::Expired,
                ..default
            },
            Some(DetailedRefusal::EntitlementExpired),
        ),
        (
            DetailedJudgment {
                approval: ApprovalDecision::Denied,
                ..default
            },
            Some(DetailedRefusal::ApprovalDenied),
        ),
        (
            DetailedJudgment {
                approval: ApprovalDecision::Required,
                ..default
            },
            None,
        ),
    ];
    for (judgment, expected) in cases {
        assert_eq!(judgment.evaluate(), expected);
    }
    assert_eq!(
        DetailedJudgment {
            approval: ApprovalDecision::Approved,
            ..default
        }
        .evaluate(),
        None
    );

    // Information-limited peers receive a masked envelope reason or coarse
    // termination only; paired peers receive the exact detailed reason.
    for reason in ReasonCode::ALL {
        assert_eq!(
            refusal_route(RefusalModuleKind::Envelope, reason, true),
            RefusalRoute::EnvelopeRefuse { reason }
        );
        assert_eq!(
            refusal_route(RefusalModuleKind::Envelope, reason, false),
            RefusalRoute::EnvelopeRefuse {
                reason: ReasonCode::TemporarilyUnavailable
            }
        );
        for kind in [
            RefusalModuleKind::LegacyVariant,
            RefusalModuleKind::Standalone,
        ] {
            assert_eq!(
                refusal_route(kind, reason, true),
                RefusalRoute::ModuleRefusal { reason }
            );
            assert_eq!(refusal_route(kind, reason, false), RefusalRoute::CoarseOnly);
        }
    }
}

#[test]
fn synthetic_60000_60002_envelope_paths_are_reconfirmed() {
    assert_eq!(synthetic_protocols().len(), 3);
    for protocol in synthetic_protocols() {
        assert_eq!(
            protocol.lanes,
            vec![EnvelopeLane::Control, EnvelopeLane::Bulk]
        );
        assert_eq!(protocol.max_frame_bytes, 2_097_152);
        assert_eq!(protocol.queue_bytes, 1_048_576);
        assert_eq!(protocol.max_subsessions, 4);
        assert_eq!(protocol.wire_min, 1);
        assert_eq!(protocol.wire_max, 1);
        assert_eq!(protocol.wire_security_floor, 1);
    }
    assert_eq!(
        synthetic_protocol(EXT_NEVER).drop_policy,
        rete_link::envelope::DropPolicy::Never
    );
    assert_eq!(
        synthetic_protocol(EXT_DROP).drop_policy,
        rete_link::envelope::DropPolicy::DropOldest
    );
    assert_eq!(
        synthetic_protocol(EXT_COALESCE).drop_policy,
        rete_link::envelope::DropPolicy::CoalesceLatest
    );

    for ext in [EXT_NEVER, EXT_DROP, EXT_COALESCE] {
        let mut host = endpoint(EnvelopeSide::Host);
        let mut ctrl = endpoint(EnvelopeSide::Controller);
        let module = synthetic_protocol(ext);

        let sent = ctrl.send_open(ext, &empty_params()).unwrap();
        assert_eq!(sent.subsession_id, 1);
        let open_frame = ctrl.pop_outbound().unwrap();
        assert_eq!(open_frame.header.as_ref().unwrap().kind, EnvelopeKind::Open);
        assert_eq!(
            host.receive_cbor(&open_frame.payload).outcome,
            FrameOutcome::Opened { subsession_id: 1 }
        );
        assert_eq!(host.subsession_state(1), Some(SubsessionState::Opening));

        let accept = host
            .send_accept(1, AcceptConstraints::for_module(&module))
            .unwrap();
        assert_eq!(accept.wire_version, 1);
        let accept_frame = host.pop_outbound().unwrap();
        assert_eq!(
            ctrl.receive_cbor(&accept_frame.payload).outcome,
            FrameOutcome::Accepted {
                subsession_id: 1,
                selected_wire: 1,
                delivered_held: 0,
                discarded_held: 0,
            }
        );
        assert_eq!(host.subsession_state(1), Some(SubsessionState::Active));
        assert_eq!(ctrl.subsession_state(1), Some(SubsessionState::Active));

        assert!(matches!(
            ctrl.send_data(1, Some(vec![1, 2, 3]), None).unwrap(),
            rete_link::envelope::SendOutcome::Queued { .. }
        ));
        let data_frame = ctrl.pop_outbound().unwrap();
        assert_eq!(data_frame.lane, EnvelopeLane::Bulk);
        assert_eq!(
            host.receive_cbor(&data_frame.payload).outcome,
            FrameOutcome::DataDelivered { subsession_id: 1 }
        );

        let close = host.send_close(1, Some("temporarily_unavailable")).unwrap();
        assert_eq!(close.kind, EnvelopeKind::Close);
        let close_frame = host.pop_outbound().unwrap();
        assert_eq!(
            ctrl.receive_cbor(&close_frame.payload).outcome,
            FrameOutcome::Closed {
                subsession_id: 1,
                reason: Some(14),
            }
        );
        assert_eq!(host.subsession_state(1), Some(SubsessionState::Closed));
        assert_eq!(ctrl.subsession_state(1), Some(SubsessionState::Closed));
    }
}
