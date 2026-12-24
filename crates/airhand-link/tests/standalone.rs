//! M0-16: ModuleStandalone negotiation state machine, coarse/detailed
//! boundary, blind negotiation, intermediate-state limits, synthetic
//! one-side compile-skew refusal, agent-profile coarse rejection and real
//! handshake integration tests.

mod common;

use airhand_link::Problem;
use airhand_link::envelope::{
    EnvelopeEndpoint, EnvelopeSide, FrameOutcome, ModuleProtocol, OpenRejectCause,
};
use airhand_link::host::{Pairing, PairingState, PairingStore};
use airhand_link::secure::{
    Gate, Identity, InitiatorParams, ResponderParams, controller_intro, initiate_with_policy,
    respond,
};
use airhand_link::standalone::{
    ApprovalDecision, BoundaryCause, CoarseRefusal, ControllerAdvertisementOutcome,
    ControllerOpenError, ControllerOpenOutcome, ControllerStandalonePhase,
    ControllerStandaloneSession, ControllerTick, DECLARED_STANDALONE_MODULES, DetailedJudgment,
    DetailedRefusal, EntitlementDecision, FILES_MANAGER_EXTENSION, HOST_ADVERTISEMENT_TIMEOUT_MS,
    HOST_INTERMEDIATE_LIMIT, HostCoarseDecision, HostDiscardCause, HostOpenOutcome,
    HostRequestDisposition, HostStandalonePhase, HostStandaloneSession, IntermediateLimitError,
    IntermediateStateLimits, PEER_INTERMEDIATE_LIMIT, PORT_FORWARD_EXTENSION, PairingBehavior,
    StandaloneBoundary, VerdictStage, advertised_standalone_modules, host_standalone_coarse,
    pairing_after_confirm_timeout,
};
use airhand_link::wire::read_frame;
use airhand_module::manifest::catalog::protocol_spec;
use airhand_module::manifest::seeds::seed_manifests;
use airhand_module::manifest::{
    Platform as ModulePlatform, Role as ModuleRole, SessionMode as ModuleSessionMode,
};
use airhand_module::profile::{Profile, compute_seed};
use airhand_proto::advertisement::{Advertisement, UpdateOutcome};
use airhand_proto::envelope::EnvelopeKind;
use airhand_proto::framing;
use airhand_proto::handshake::{
    Confirm, ControllerIntro, HostVerdict, MAX_MSG, Refusal, SessionMode,
};
use airhand_proto::minicbor::Encode;
use airhand_proto::negotiation::SessionPolicy;
use airhand_proto::session::{HostMsg, QualitySettings};
use common::{empty_params, from_spec};

const PAIR_CODE: u32 = 123_456;
const CODE: &str = "482913";

fn declared(
    files: (bool, bool, bool, bool),
    port: (bool, bool, bool, bool),
) -> Vec<airhand_link::standalone::DeclaredStandaloneModule> {
    use airhand_link::standalone::DeclaredStandaloneModule;
    vec![
        DeclaredStandaloneModule {
            module: "files.manager",
            extension_id: FILES_MANAGER_EXTENSION,
            host_included: files.0,
            host_platform_supported: files.1,
            controller_included: files.2,
            controller_platform_supported: files.3,
        },
        DeclaredStandaloneModule {
            module: "net.port-forward",
            extension_id: PORT_FORWARD_EXTENSION,
            host_included: port.0,
            host_platform_supported: port.1,
            controller_included: port.2,
            controller_platform_supported: port.3,
        },
    ]
}

fn both_available() -> Vec<airhand_link::standalone::DeclaredStandaloneModule> {
    declared((true, true, true, true), (true, true, true, true))
}

fn host_ready(
    declared: Vec<airhand_link::standalone::DeclaredStandaloneModule>,
    confirm_ms: u64,
    ad_ms: u64,
) -> HostStandaloneSession {
    let mut host = HostStandaloneSession::synthetic(declared).unwrap();
    let update = host.confirm(confirm_ms).unwrap();
    assert_eq!(update.capability_generation, 0);
    host.mark_initial_advertisement_sent(ad_ms).unwrap();
    host
}

#[test]
fn coarse_standalone_accepts_if_any_declared_module_is_available() {
    let any_files = declared((true, true, false, false), (false, false, false, false));
    assert_eq!(
        host_standalone_coarse(true, true, &any_files),
        HostCoarseDecision::Accept
    );
    let any_port = declared((false, true, false, false), (true, true, false, false));
    assert_eq!(
        host_standalone_coarse(true, true, &any_port),
        HostCoarseDecision::Accept
    );
    let all_unavailable = declared((true, false, true, false), (false, true, true, false));
    assert_eq!(
        host_standalone_coarse(true, true, &all_unavailable),
        HostCoarseDecision::Refuse(CoarseRefusal::ModuleStandaloneUnavailable)
    );
    assert_eq!(
        host_standalone_coarse(true, true, &[]),
        HostCoarseDecision::Refuse(CoarseRefusal::ModuleStandaloneUnavailable)
    );
}

#[test]
fn coarse_rejections_are_exactly_version_pairing_and_standalone_unavailable() {
    let unavailable = declared((false, true, false, false), (false, true, false, false));
    let available = both_available();
    assert_eq!(
        host_standalone_coarse(false, true, &available),
        HostCoarseDecision::Refuse(CoarseRefusal::Incompatible)
    );
    assert_eq!(
        host_standalone_coarse(true, false, &available),
        HostCoarseDecision::Refuse(CoarseRefusal::PairingRequired)
    );
    assert_eq!(
        host_standalone_coarse(true, true, &unavailable),
        HostCoarseDecision::Refuse(CoarseRefusal::ModuleStandaloneUnavailable)
    );
    // Ordering: version before pairing before standalone availability.
    assert_eq!(
        host_standalone_coarse(false, false, &unavailable),
        HostCoarseDecision::Refuse(CoarseRefusal::Incompatible)
    );
    assert_eq!(
        host_standalone_coarse(true, false, &unavailable),
        HostCoarseDecision::Refuse(CoarseRefusal::PairingRequired)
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
    assert_eq!(
        accepted.capabilities, None,
        "blind negotiation: no verdict advertisement"
    );
}

#[test]
fn standalone_boundary_enumerates_all_coarse_and_detailed_causes() {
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
        assert_eq!(
            cause.pairing_behavior(),
            if matches!(
                cause,
                StandaloneBoundary::VersionIncompatible | StandaloneBoundary::PairingRequired
            ) {
                PairingBehavior::NeverStore
            } else {
                PairingBehavior::Store
            }
        );
    }
    for detailed in DetailedRefusal::ALL {
        assert_eq!(detailed.pairing_behavior(), PairingBehavior::Store);
        assert!(!detailed.allows_fallback());
        assert!(StandaloneBoundary::ALL.iter().any(|cause| {
            cause.stage() == VerdictStage::Detailed && cause.detailed_refusal() == Some(detailed)
        }));
    }
    // Policy, product/entitlement, approval and peer compiler skew are all
    // detailed-stage only.
    for boundary in [
        StandaloneBoundary::PolicyDenied,
        StandaloneBoundary::EntitlementRequired,
        StandaloneBoundary::EntitlementExpired,
        StandaloneBoundary::ApprovalDenied,
        StandaloneBoundary::PeerUnsupported,
        StandaloneBoundary::DisabledLocal,
    ] {
        assert_eq!(boundary.stage(), VerdictStage::Detailed);
        assert_eq!(boundary.coarse_refusal(), None);
    }
}

#[test]
fn pairing_storage_table_enumerates_every_boundary_row() {
    let mut never_store = 0;
    let mut store = 0;
    let mut retain = 0;
    for cause in BoundaryCause::ALL {
        assert!(!cause.allows_fallback());
        match cause.pairing_behavior() {
            PairingBehavior::NeverStore => never_store += 1,
            PairingBehavior::Store => store += 1,
            PairingBehavior::RetainIfAlreadyStored => retain += 1,
        }
    }
    assert_eq!(never_store, 5);
    assert_eq!(store, 9);
    assert_eq!(retain, 1);
    assert_eq!(
        BoundaryCause::ConfirmNotReceived.pairing_behavior(),
        PairingBehavior::RetainIfAlreadyStored
    );
    for cause in [
        BoundaryCause::VersionMismatch,
        BoundaryCause::PairingRequired,
        BoundaryCause::DeviceActionRequiresPaired,
        BoundaryCause::PairingCodeFailedOrCancelled,
        BoundaryCause::RateLimited,
    ] {
        assert_eq!(cause.pairing_behavior(), PairingBehavior::NeverStore);
    }
    for cause in [
        BoundaryCause::StandaloneUnavailable,
        BoundaryCause::ApplicationUnavailable,
        BoundaryCause::ExtensionUnavailable,
        BoundaryCause::ViewOnlyLocked,
        BoundaryCause::PolicyDenied,
        BoundaryCause::EntitlementDenied,
        BoundaryCause::ApprovalDenied,
        BoundaryCause::ModulePeerUnsupported,
    ] {
        assert_eq!(cause.pairing_behavior(), PairingBehavior::Store);
    }
    assert!(!pairing_after_confirm_timeout(false));
    assert!(pairing_after_confirm_timeout(true));
}

#[test]
fn detailed_stage_rejects_policy_entitlement_approval_and_toggle_only() {
    let cases = [
        (
            DetailedJudgment {
                policy_allowed: false,
                ..Default::default()
            },
            DetailedRefusal::PolicyDenied,
        ),
        (
            DetailedJudgment {
                entitlement: EntitlementDecision::Required,
                ..Default::default()
            },
            DetailedRefusal::EntitlementRequired,
        ),
        (
            DetailedJudgment {
                entitlement: EntitlementDecision::Expired,
                ..Default::default()
            },
            DetailedRefusal::EntitlementExpired,
        ),
        (
            DetailedJudgment {
                approval: ApprovalDecision::Denied,
                ..Default::default()
            },
            DetailedRefusal::ApprovalDenied,
        ),
        (
            DetailedJudgment {
                runtime_enabled: false,
                ..Default::default()
            },
            DetailedRefusal::DisabledLocal,
        ),
    ];
    for (judgment, expected) in cases {
        let mut host = host_ready(both_available(), 1_000, 1_001);
        let outcome = host.open_declared_module(FILES_MANAGER_EXTENSION, judgment, 1_002);
        assert_eq!(
            outcome,
            HostOpenOutcome::Refused {
                extension_id: Some(FILES_MANAGER_EXTENSION),
                reason: expected,
            }
        );
        assert_eq!(host.phase(), HostStandalonePhase::Refused);
        assert_eq!(host.refusal(), Some(expected));
        assert!(!host.is_intermediate());
        assert_eq!(host.fallback_mode(), None);
        assert_eq!(
            expected.reason_code().to_string(),
            expected.reason_code().to_string()
        );
        assert_ne!(expected.reason_code(), 0);
        assert!(!expected.allows_fallback());
    }
}

#[test]
fn blind_negotiation_follows_order_diagram_and_generations() {
    let declared = both_available();
    let mut controller = ControllerStandaloneSession::synthetic(declared.clone()).unwrap();
    let mut intro = controller_intro(
        "ctl",
        "test",
        QualitySettings::default(),
        false,
        vec![],
        false,
    );
    controller.apply_intro(&mut intro).unwrap();
    assert_eq!(intro.mode, SessionMode::ModuleStandalone);
    let intro_wire = framing::to_vec(&intro);
    let decoded_intro: ControllerIntro = framing::decode_known(&intro_wire).unwrap();
    assert_eq!(decoded_intro.mode, SessionMode::ModuleStandalone);
    assert_eq!(
        decoded_intro.capability_advertisement().unwrap(),
        Some(controller.own_advertisement().clone())
    );
    let mut mode_encoder = airhand_proto::minicbor::Encoder::new(Vec::new());
    SessionMode::ModuleStandalone
        .encode(&mut mode_encoder, &mut ())
        .unwrap();
    assert_eq!(
        mode_encoder.into_writer(),
        vec![6],
        "ModuleStandalone wire value is u8 6"
    );

    let host_ad =
        advertised_standalone_modules(airhand_proto::advertisement::AdvertiseRole::Host, &declared);
    let mut host = HostStandaloneSession::new(declared.clone(), host_ad.clone()).unwrap();
    let verdict = host.coarse_decision(true, true).verdict(2, Some(2));
    assert_eq!(
        controller.on_verdict(&verdict, 5_000),
        airhand_link::standalone::ControllerVerdictOutcome::SendConfirm
    );
    assert_eq!(
        controller.phase(),
        ControllerStandalonePhase::AwaitingHostAdvertisement
    );
    assert_eq!(
        controller.open_declared_module(FILES_MANAGER_EXTENSION, 5_001),
        Err(ControllerOpenError::BeforeHostAdvertisement)
    );

    // Host: Confirm -> generation-0 advertisement -> only then Pending.
    let initial_update = host.confirm(5_002).unwrap();
    assert_eq!(initial_update.capability_generation, 0);
    assert_eq!(host.phase(), HostStandalonePhase::AwaitingAdvertisement);
    assert_eq!(
        host.open_declared_module(FILES_MANAGER_EXTENSION, DetailedJudgment::default(), 5_002),
        HostOpenOutcome::Discarded(HostDiscardCause::BeforeAdvertisement)
    );
    assert_eq!(host.pending_created_at_ms(), None);
    let encoded_update = framing::to_vec(&HostMsg::CapabilityUpdate(initial_update.clone()));
    let decoded_msg: HostMsg = framing::decode_known(&encoded_update).unwrap();
    assert_eq!(decoded_msg.lane(), airhand_proto::SessionLane::Control);
    assert!(matches!(
        decoded_msg,
        HostMsg::CapabilityUpdate(ref update) if *update == initial_update
    ));

    host.mark_initial_advertisement_sent(5_003).unwrap();
    assert_eq!(host.phase(), HostStandalonePhase::Intermediate);
    let outcome = controller.on_host_capability_update(&initial_update, 5_004);
    assert!(matches!(
        outcome,
        ControllerAdvertisementOutcome::InitialApplied { generation: 0, .. }
    ));
    assert_eq!(
        controller.phase(),
        ControllerStandalonePhase::AdvertisementReceived
    );

    let open = controller
        .open_declared_module(FILES_MANAGER_EXTENSION, 5_005)
        .unwrap();
    assert_eq!(open.extension_id, FILES_MANAGER_EXTENSION);
    assert_eq!(controller.phase(), ControllerStandalonePhase::Opening);
    assert!(!controller.may_send_module_traffic());
    assert_eq!(
        controller.open_declared_module(FILES_MANAGER_EXTENSION, 5_005),
        Err(ControllerOpenError::AlreadyOpenRequested)
    );

    let outcome = host.open_declared_module(
        FILES_MANAGER_EXTENSION,
        DetailedJudgment {
            approval: ApprovalDecision::Required,
            ..Default::default()
        },
        5_006,
    );
    assert_eq!(
        outcome,
        HostOpenOutcome::Pending {
            extension_id: FILES_MANAGER_EXTENSION
        }
    );
    assert_eq!(host.phase(), HostStandalonePhase::Pending);
    assert_eq!(host.advertisement_sent_at_ms(), Some(5_003));
    assert_eq!(host.pending_created_at_ms(), Some(5_006));
    assert!(host.advertisement_sent_at_ms() <= host.pending_created_at_ms());
    assert_eq!(
        host.pending_origin_ms(),
        Some(5_002),
        "standalone timeout origin is intermediate entry, not Pending creation"
    );
    assert_eq!(
        host.on_module_request(FILES_MANAGER_EXTENSION),
        HostRequestDisposition::Discarded(HostDiscardCause::BeforeAllow)
    );
    assert_eq!(
        host.open_declared_module(FILES_MANAGER_EXTENSION, DetailedJudgment::default(), 5_006),
        HostOpenOutcome::Discarded(HostDiscardCause::BeforeAllow)
    );

    assert_eq!(
        host.approve_pending(5_007).unwrap(),
        HostOpenOutcome::Allowed {
            extension_id: FILES_MANAGER_EXTENSION
        }
    );
    controller.on_open_outcome(ControllerOpenOutcome::Accepted);
    assert_eq!(controller.phase(), ControllerStandalonePhase::ModuleAllowed);
    assert!(controller.may_send_module_traffic());
    assert_eq!(
        host.on_module_request(FILES_MANAGER_EXTENSION),
        HostRequestDisposition::Allowed
    );
    assert_eq!(
        host.on_module_request(PORT_FORWARD_EXTENSION),
        HostRequestDisposition::Discarded(HostDiscardCause::SessionModeForbidden)
    );
    assert_eq!(host.fallback_mode(), None);
    assert_eq!(controller.fallback_mode(), None);

    // First runtime capability update is generation 1; same/older is stale.
    let update1 = host
        .next_capability_update(host_ad.encode().unwrap())
        .unwrap();
    assert_eq!(update1.capability_generation, 1);
    assert_eq!(
        controller.on_host_capability_update(&update1, 5_008),
        ControllerAdvertisementOutcome::UpdateApplied(UpdateOutcome::Applied {
            previous_generation: 0,
            new_generation: 1,
        })
    );
    assert_eq!(
        controller.on_host_capability_update(&update1, 5_009),
        ControllerAdvertisementOutcome::UpdateApplied(UpdateOutcome::StaleGeneration {
            current_generation: 1,
            received_generation: 1,
        })
    );
}

#[test]
fn controller_waits_ten_seconds_for_host_advertisement_then_peer_unsupported() {
    let mut controller = ControllerStandaloneSession::synthetic(both_available()).unwrap();
    let verdict = HostVerdict {
        version: 2,
        refused: None,
        selected_session_version: Some(2),
        capabilities: None,
    };
    assert_eq!(
        controller.on_verdict(&verdict, 100),
        airhand_link::standalone::ControllerVerdictOutcome::SendConfirm
    );
    assert_eq!(
        controller.advertisement_deadline_ms(),
        Some(100 + HOST_ADVERTISEMENT_TIMEOUT_MS)
    );
    assert_eq!(controller.tick(10_099), ControllerTick::Waiting);
    assert_eq!(
        controller.phase(),
        ControllerStandalonePhase::AwaitingHostAdvertisement
    );
    assert_eq!(controller.tick(10_100), ControllerTick::TimedOut);
    assert_eq!(
        controller.phase(),
        ControllerStandalonePhase::Terminated(DetailedRefusal::PeerUnsupported)
    );
    assert_eq!(
        controller.terminal_reason(),
        Some(DetailedRefusal::PeerUnsupported)
    );
    assert_eq!(controller.fallback_mode(), None);
    assert_eq!(
        controller.open_declared_module(FILES_MANAGER_EXTENSION, 10_100),
        Err(ControllerOpenError::Terminated)
    );

    // A late advertisement at the deadline also terminates.
    let mut late = ControllerStandaloneSession::synthetic(both_available()).unwrap();
    assert_eq!(
        late.on_verdict(&verdict, 100),
        airhand_link::standalone::ControllerVerdictOutcome::SendConfirm
    );
    let host_ad = advertised_standalone_modules(
        airhand_proto::advertisement::AdvertiseRole::Host,
        &both_available(),
    );
    let update = airhand_proto::advertisement::CapabilityUpdate {
        capability_generation: 0,
        capabilities: host_ad.encode().unwrap(),
    };
    assert_eq!(
        late.on_host_capability_update(&update, 10_100),
        ControllerAdvertisementOutcome::TimedOut
    );
    assert_eq!(
        late.terminal_reason(),
        Some(DetailedRefusal::PeerUnsupported)
    );
}

#[test]
fn controller_rejects_invalid_advertisements_and_coarse_verdict_shapes() {
    let host_ad = advertised_standalone_modules(
        airhand_proto::advertisement::AdvertiseRole::Host,
        &both_available(),
    );
    let mut controller = ControllerStandaloneSession::synthetic(both_available()).unwrap();
    let verdict = HostVerdict {
        version: 2,
        refused: None,
        selected_session_version: Some(2),
        capabilities: None,
    };
    assert_eq!(
        controller.on_verdict(&verdict, 100),
        airhand_link::standalone::ControllerVerdictOutcome::SendConfirm
    );
    let wrong_generation = airhand_proto::advertisement::CapabilityUpdate {
        capability_generation: 1,
        capabilities: host_ad.encode().unwrap(),
    };
    assert_eq!(
        controller.on_host_capability_update(&wrong_generation, 101),
        ControllerAdvertisementOutcome::InvalidInitialGeneration { received: 1 }
    );
    assert_eq!(
        controller.terminal_reason(),
        Some(DetailedRefusal::PeerUnsupported)
    );

    let mut invalid = ControllerStandaloneSession::synthetic(both_available()).unwrap();
    assert_eq!(
        invalid.on_verdict(&verdict, 100),
        airhand_link::standalone::ControllerVerdictOutcome::SendConfirm
    );
    assert!(matches!(
        invalid.on_host_capability_update(
            &airhand_proto::advertisement::CapabilityUpdate {
                capability_generation: 0,
                capabilities: vec![0x9f, 0xff],
            },
            101,
        ),
        ControllerAdvertisementOutcome::InvalidAdvertisement(_)
    ));
    assert_eq!(
        invalid.terminal_reason(),
        Some(DetailedRefusal::PeerUnsupported)
    );

    let mut verdict_with_ad = ControllerStandaloneSession::synthetic(both_available()).unwrap();
    assert_eq!(
        verdict_with_ad.on_verdict(
            &HostVerdict {
                version: 2,
                refused: None,
                selected_session_version: Some(2),
                capabilities: Some(host_ad.encode().unwrap()),
            },
            100,
        ),
        airhand_link::standalone::ControllerVerdictOutcome::InvalidVerdict
    );
    for (refusal, expected) in [
        (Refusal::Incompatible, CoarseRefusal::Incompatible),
        (Refusal::PairingRequired, CoarseRefusal::PairingRequired),
        (
            Refusal::ModuleStandaloneUnavailable,
            CoarseRefusal::ModuleStandaloneUnavailable,
        ),
    ] {
        let mut controller = ControllerStandaloneSession::synthetic(both_available()).unwrap();
        assert_eq!(
            controller.on_verdict(
                &HostVerdict {
                    version: 2,
                    refused: Some(refusal),
                    selected_session_version: None,
                    capabilities: None,
                },
                100,
            ),
            airhand_link::standalone::ControllerVerdictOutcome::Refused(expected)
        );
        assert_eq!(
            controller.phase(),
            ControllerStandalonePhase::Refused(expected)
        );
        assert_eq!(controller.fallback_mode(), None);
    }
}

#[test]
fn intermediate_state_limits_are_four_host_wide_and_two_per_peer() {
    let peer_a = [1u8; 32];
    let peer_b = [2u8; 32];
    let peer_c = [3u8; 32];
    let mut limits = IntermediateStateLimits::new();
    limits.try_enter(peer_a, 1).unwrap();
    limits.try_enter(peer_a, 2).unwrap();
    assert_eq!(limits.peer_count(peer_a), 2);
    assert_eq!(
        limits.try_enter(peer_a, 3),
        Err(IntermediateLimitError::PeerLimitReached)
    );
    // Re-admitting the same session is idempotent.
    limits.try_enter(peer_a, 1).unwrap();
    assert_eq!(limits.total(), 2);
    limits.try_enter(peer_b, 3).unwrap();
    limits.try_enter(peer_b, 4).unwrap();
    assert_eq!(limits.total(), HOST_INTERMEDIATE_LIMIT);
    assert_eq!(
        limits.try_enter(peer_c, 5),
        Err(IntermediateLimitError::HostLimitReached)
    );
    limits.leave(peer_a, 1);
    assert_eq!(limits.total(), 3);
    assert_eq!(limits.peer_count(peer_a), 1);
    limits.try_enter(peer_c, 5).unwrap();
    assert_eq!(limits.total(), 4);
    assert_eq!(limits.peer_count(peer_c), 1);
    assert_eq!(PEER_INTERMEDIATE_LIMIT, 2);
    limits.leave(peer_b, 3);
    limits.leave(peer_b, 4);
    assert_eq!(limits.peer_count(peer_b), 0);
    assert_eq!(limits.total(), 2);
}

#[test]
fn intermediate_state_allows_only_one_declared_open_and_discards_early_requests() {
    let mut host = HostStandaloneSession::synthetic(both_available()).unwrap();
    assert_eq!(host.phase(), HostStandalonePhase::BeforeConfirm);
    assert_eq!(
        host.open_declared_module(FILES_MANAGER_EXTENSION, DetailedJudgment::default(), 10),
        HostOpenOutcome::Discarded(HostDiscardCause::BeforeConfirm)
    );
    assert_eq!(
        host.on_module_request(FILES_MANAGER_EXTENSION),
        HostRequestDisposition::Discarded(HostDiscardCause::BeforeConfirm)
    );

    let update = host.confirm(100).unwrap();
    assert_eq!(update.capability_generation, 0);
    assert!(host.is_intermediate());
    assert_eq!(
        host.open_declared_module(FILES_MANAGER_EXTENSION, DetailedJudgment::default(), 101),
        HostOpenOutcome::Discarded(HostDiscardCause::BeforeAdvertisement)
    );
    assert_eq!(
        host.on_module_request(FILES_MANAGER_EXTENSION),
        HostRequestDisposition::Discarded(HostDiscardCause::BeforeAdvertisement)
    );

    host.mark_initial_advertisement_sent(102).unwrap();
    assert_eq!(
        host.open_declared_module(
            FILES_MANAGER_EXTENSION,
            DetailedJudgment {
                approval: ApprovalDecision::Required,
                ..Default::default()
            },
            103,
        ),
        HostOpenOutcome::Pending {
            extension_id: FILES_MANAGER_EXTENSION
        }
    );
    assert_eq!(
        host.open_declared_module(PORT_FORWARD_EXTENSION, DetailedJudgment::default(), 104),
        HostOpenOutcome::Discarded(HostDiscardCause::BeforeAllow)
    );
    assert_eq!(
        host.on_module_request(PORT_FORWARD_EXTENSION),
        HostRequestDisposition::Discarded(HostDiscardCause::BeforeAllow)
    );
    assert_eq!(
        host.deny_pending(105).unwrap(),
        HostOpenOutcome::Refused {
            extension_id: Some(FILES_MANAGER_EXTENSION),
            reason: DetailedRefusal::ApprovalDenied,
        }
    );
    assert_eq!(host.phase(), HostStandalonePhase::Refused);
    assert!(!host.is_intermediate());
    assert_eq!(
        host.open_declared_module(PORT_FORWARD_EXTENSION, DetailedJudgment::default(), 106),
        HostOpenOutcome::Discarded(HostDiscardCause::SessionEnded)
    );
    assert_eq!(
        host.on_module_request(FILES_MANAGER_EXTENSION),
        HostRequestDisposition::Discarded(HostDiscardCause::SessionEnded)
    );
}

#[test]
fn intermediate_timeout_counts_from_confirm_not_pending_creation() {
    let mut host = house_requiring_approval();
    assert_eq!(host.intermediate_entered_at_ms(), Some(1_000));
    assert_eq!(host.intermediate_deadline_ms(), Some(61_000));
    assert_eq!(
        host.open_declared_module(FILES_MANAGER_EXTENSION, approval_required(), 40_000),
        HostOpenOutcome::Pending {
            extension_id: FILES_MANAGER_EXTENSION
        }
    );
    assert_eq!(host.pending_created_at_ms(), Some(40_000));
    assert_eq!(host.pending_origin_ms(), Some(1_000));
    assert_eq!(host.advance(60_999), None);
    assert_eq!(
        host.advance(61_000),
        Some(HostOpenOutcome::Refused {
            extension_id: Some(FILES_MANAGER_EXTENSION),
            reason: DetailedRefusal::ApprovalDenied,
        })
    );
    assert_eq!(host.phase(), HostStandalonePhase::Refused);
    assert_eq!(host.refusal(), Some(DetailedRefusal::ApprovalDenied));
    assert!(!host.is_intermediate());
}

fn approval_required() -> DetailedJudgment {
    DetailedJudgment {
        approval: ApprovalDecision::Required,
        ..Default::default()
    }
}

fn house_requiring_approval() -> HostStandaloneSession {
    host_ready(both_available(), 1_000, 1_100)
}

#[test]
fn approval_deny_and_timeout_use_approval_denied_reason() {
    let mut host = host_ready(both_available(), 1_000, 1_001);
    assert_eq!(
        host.open_declared_module(FILES_MANAGER_EXTENSION, approval_required(), 1_002),
        HostOpenOutcome::Pending {
            extension_id: FILES_MANAGER_EXTENSION
        }
    );
    assert_eq!(
        host.approve_pending(1_003).unwrap(),
        HostOpenOutcome::Allowed {
            extension_id: FILES_MANAGER_EXTENSION
        }
    );
    assert_eq!(host.allowed_extension(), Some(FILES_MANAGER_EXTENSION));

    let mut denied = host_ready(both_available(), 1_000, 1_001);
    denied.open_declared_module(FILES_MANAGER_EXTENSION, approval_required(), 1_002);
    assert_eq!(
        denied.deny_pending(1_003).unwrap(),
        HostOpenOutcome::Refused {
            extension_id: Some(FILES_MANAGER_EXTENSION),
            reason: DetailedRefusal::ApprovalDenied,
        }
    );

    let mut late = host_ready(both_available(), 1_000, 1_001);
    late.open_declared_module(FILES_MANAGER_EXTENSION, approval_required(), 1_002);
    assert_eq!(
        late.approve_pending(61_000).unwrap(),
        HostOpenOutcome::Refused {
            extension_id: Some(FILES_MANAGER_EXTENSION),
            reason: DetailedRefusal::ApprovalDenied,
        }
    );
}

#[test]
fn one_side_compiled_out_accepts_coarse_then_open_is_refused_peer_unsupported() {
    // Host compiled out files.manager but kept net.port-forward; controller
    // kept files.manager but compiled out net.port-forward.
    let declared = declared((false, true, true, true), (true, true, false, true));
    assert_eq!(
        host_standalone_coarse(true, true, &declared),
        HostCoarseDecision::Accept
    );
    let host_ad =
        advertised_standalone_modules(airhand_proto::advertisement::AdvertiseRole::Host, &declared);
    assert_eq!(host_ad.items.len(), 1);
    assert_eq!(host_ad.items[0].extension_id, PORT_FORWARD_EXTENSION);

    let mut host = HostStandaloneSession::new(declared.clone(), host_ad).unwrap();
    let mut controller = ControllerStandaloneSession::synthetic(declared.clone()).unwrap();
    let verdict = host.coarse_decision(true, true).verdict(2, Some(2));
    assert_eq!(
        controller.on_verdict(&verdict, 1_000),
        airhand_link::standalone::ControllerVerdictOutcome::SendConfirm
    );
    let update = host.confirm(1_001).unwrap();
    host.mark_initial_advertisement_sent(1_002).unwrap();
    assert!(matches!(
        controller.on_host_capability_update(&update, 1_003),
        ControllerAdvertisementOutcome::InitialApplied { .. }
    ));
    let open = controller
        .open_declared_module(FILES_MANAGER_EXTENSION, 1_004)
        .unwrap();
    assert_eq!(open.extension_id, FILES_MANAGER_EXTENSION);

    // Host state machine refuses the compiled-out module with peer_unsupported.
    let host_outcome =
        host.open_declared_module(FILES_MANAGER_EXTENSION, DetailedJudgment::default(), 1_005);
    assert_eq!(
        host_outcome,
        HostOpenOutcome::Refused {
            extension_id: Some(FILES_MANAGER_EXTENSION),
            reason: DetailedRefusal::PeerUnsupported,
        }
    );
    assert_eq!(DetailedRefusal::PeerUnsupported.reason_code(), 8);
    assert_eq!(
        StandaloneBoundary::PeerUnsupported.stage(),
        VerdictStage::Detailed
    );
    controller.on_open_outcome(ControllerOpenOutcome::Refused(
        DetailedRefusal::PeerUnsupported,
    ));
    assert_eq!(
        controller.phase(),
        ControllerStandalonePhase::Terminated(DetailedRefusal::PeerUnsupported)
    );
    assert_eq!(controller.fallback_mode(), None);

    // Real envelope wire: unknown module Open gets Refuse(peer_unsupported=8).
    let host_protocol: ModuleProtocol = from_spec(protocol_spec("net.port-forward").unwrap(), None);
    let controller_protocol: ModuleProtocol =
        from_spec(protocol_spec("files.manager").unwrap(), None);
    let mut host_ep = EnvelopeEndpoint::new(EnvelopeSide::Host, vec![host_protocol.clone()]);
    let mut ctrl_ep = EnvelopeEndpoint::new(EnvelopeSide::Controller, vec![controller_protocol]);
    let sent = ctrl_ep
        .send_open(FILES_MANAGER_EXTENSION, &empty_params())
        .unwrap();
    let open_frame = ctrl_ep.pop_outbound().unwrap();
    assert_eq!(open_frame.header.as_ref().unwrap().kind, EnvelopeKind::Open);
    let received = host_ep.receive_cbor(&open_frame.payload);
    assert_eq!(
        received.outcome,
        FrameOutcome::OpenRejected {
            subsession_id: sent.subsession_id,
            reason: 8,
            cause: OpenRejectCause::PeerUnsupported,
        }
    );
    let refuse_frame = host_ep.pop_outbound().expect("host queued Refuse");
    let header = refuse_frame.header.as_ref().unwrap();
    assert_eq!(header.kind, EnvelopeKind::Refuse);
    assert_eq!(header.refuse_reason, Some(8));
    let refused = ctrl_ep.receive_cbor(&refuse_frame.payload);
    assert_eq!(
        refused.outcome,
        FrameOutcome::Refused {
            subsession_id: sent.subsession_id,
            reason: 8,
        }
    );
}

#[test]
fn agent_profile_m1_coarse_rejects_module_standalone() {
    let manifests = seed_manifests();
    let platforms = [
        ModulePlatform::Windows,
        ModulePlatform::Macos,
        ModulePlatform::Linux,
    ];
    let seed = compute_seed(
        &manifests,
        Profile::Agent,
        &platforms,
        Profile::Agent.current_stage(),
        None,
    )
    .unwrap();
    let mut declared = Vec::new();
    for manifest in &manifests {
        if !manifest
            .session_modes
            .contains(&ModuleSessionMode::ModuleStandalone)
        {
            continue;
        }
        let extension_id = manifest
            .protocol
            .as_ref()
            .expect("declared standalone module has protocol")
            .extension_id;
        let included = seed.iter().any(|unit| {
            unit.module.as_str() == manifest.id.as_str() && unit.role == ModuleRole::Agent
        });
        let platform_supported = manifest
            .platforms
            .for_role(ModuleRole::Agent)
            .iter()
            .any(|platform| platforms.contains(platform));
        declared.push(airhand_link::standalone::DeclaredStandaloneModule {
            module: DECLARED_STANDALONE_MODULES
                .iter()
                .copied()
                .find(|name| *name == manifest.id.as_str())
                .expect("declared module name is frozen"),
            extension_id,
            host_included: included,
            host_platform_supported: platform_supported,
            controller_included: included,
            controller_platform_supported: platform_supported,
        });
    }
    declared.sort_by_key(|module| module.extension_id);
    assert_eq!(
        declared.iter().map(|m| m.module).collect::<Vec<_>>(),
        vec!["files.manager", "net.port-forward"]
    );
    assert_eq!(declared[0].extension_id, FILES_MANAGER_EXTENSION);
    assert_eq!(declared[1].extension_id, PORT_FORWARD_EXTENSION);
    assert!(
        declared.iter().all(|module| module.host_platform_supported),
        "agent platforms include the declared modules' supported platforms"
    );
    assert!(
        declared.iter().all(|module| !module.host_included),
        "M1 agent seed has no M5 declared modules"
    );
    assert_eq!(
        host_standalone_coarse(true, true, &declared),
        HostCoarseDecision::Refuse(CoarseRefusal::ModuleStandaloneUnavailable)
    );
    assert_eq!(
        HostCoarseDecision::Refuse(CoarseRefusal::ModuleStandaloneUnavailable)
            .verdict(2, None)
            .refused,
        Some(Refusal::ModuleStandaloneUnavailable)
    );
}

// ── real handshake integration (secure.rs) ──

struct Store;
impl PairingStore for Store {
    fn changed(&self, _: &PairingState) {}
}

struct TestGate {
    me: Identity,
    pairing: Pairing,
    known_all: bool,
    policy: SessionPolicy,
    standalone: Vec<airhand_link::standalone::DeclaredStandaloneModule>,
}

impl TestGate {
    fn new(policy: SessionPolicy) -> Self {
        let saved = PairingState {
            code: CODE.into(),
            ..Default::default()
        };
        Self {
            me: Identity::generate(),
            pairing: Pairing::new(Some(saved), Store),
            known_all: true,
            policy,
            standalone: Vec::new(),
        }
    }

    fn params(&self) -> ResponderParams<'_> {
        ResponderParams {
            code: PAIR_CODE,
            gate: self,
        }
    }
}

impl Gate for TestGate {
    fn identity(&self) -> Identity {
        self.me.clone()
    }
    fn begin_pairing(&self) -> Option<Box<dyn airhand_link::secure::PairingAttempt + '_>> {
        self.pairing.begin()
    }
    fn is_known(&self, key: &airhand_proto::handshake::PublicKey) -> bool {
        self.known_all || self.pairing.is_known(key)
    }
    fn session_policy(&self) -> SessionPolicy {
        self.policy
    }
    fn standalone_modules(&self) -> Vec<airhand_link::standalone::DeclaredStandaloneModule> {
        self.standalone.clone()
    }
}

type Pipe = (
    tokio::io::ReadHalf<tokio::io::DuplexStream>,
    tokio::io::WriteHalf<tokio::io::DuplexStream>,
);

fn pipes() -> (Pipe, Pipe) {
    let (a, b) = tokio::io::duplex(1 << 20);
    (tokio::io::split(a), tokio::io::split(b))
}

fn release_intro(mode: SessionMode, policy: SessionPolicy) -> ControllerIntro {
    let mut intro = controller_intro(
        "ctl",
        "test",
        QualitySettings::default(),
        false,
        vec![],
        false,
    );
    intro.version = policy.scalar();
    intro.session_range = policy.range_wire();
    intro.mode = mode;
    intro
}

fn problem(result: Result<airhand_link::secure::Initiated, anyhow::Error>) -> Problem {
    match result {
        Err(error) => Problem::from_error(error, Problem::failed),
        Ok(_) => panic!("expected a controller handshake failure"),
    }
}

fn host_error(
    result: Result<(airhand_link::secure::Responded, Option<()>), anyhow::Error>,
) -> String {
    match result {
        Err(error) => error.to_string(),
        Ok(_) => panic!("expected a host handshake failure"),
    }
}

async fn run_known(
    gate: &TestGate,
    me: &Identity,
    controller_policy: SessionPolicy,
    intro: ControllerIntro,
) -> (
    Result<airhand_link::secure::Initiated, anyhow::Error>,
    Result<(airhand_link::secure::Responded, Option<()>), anyhow::Error>,
) {
    let ((mut cr, mut cw), (mut hr, mut hw)) = pipes();
    let (initiator, init) = initiate_with_policy(
        InitiatorParams {
            code: PAIR_CODE,
            me,
            host_key: Some(*gate.me.public()),
            pairing: None,
            intro: &intro,
        },
        controller_policy,
        None,
    )
    .unwrap();
    let c = async move { initiator.finish(&mut cr, &mut cw).await };
    let h = async move {
        let (r, _) = respond(&init, &mut hw, async { Ok(&mut hr) }, gate.params()).await?;
        Ok((r, None))
    };
    tokio::join!(c, h)
}

async fn run_pairing(
    gate: &TestGate,
    me: &Identity,
    controller_policy: SessionPolicy,
    intro: ControllerIntro,
) -> (
    Result<airhand_link::secure::Initiated, anyhow::Error>,
    Result<(airhand_link::secure::Responded, Option<()>), anyhow::Error>,
) {
    let ((mut cr, mut cw), (mut hr, mut hw)) = pipes();
    let (initiator, init) = initiate_with_policy(
        InitiatorParams {
            code: PAIR_CODE,
            me,
            host_key: None,
            pairing: Some(CODE),
            intro: &intro,
        },
        controller_policy,
        None,
    )
    .unwrap();
    let c = async move { initiator.finish(&mut cr, &mut cw).await };
    let h = async move {
        let (r, _) = respond(&init, &mut hw, async { Ok(&mut hr) }, gate.params()).await?;
        Ok((r, None))
    };
    tokio::join!(c, h)
}

#[tokio::test]
async fn handshake_coarse_rejections_and_pairing_storage_rules() {
    // Version mismatch: Incompatible, pairing not stored, pairing budget not charged.
    let mut gate = TestGate::new(SessionPolicy::new(2, 2, 2, true));
    gate.known_all = false;
    let me = Identity::generate();
    let (c, h) = run_pairing(
        &gate,
        &me,
        SessionPolicy::legacy(),
        release_intro(SessionMode::ModuleStandalone, SessionPolicy::legacy()),
    )
    .await;
    assert_eq!(problem(c), Problem::PeerIncompatible { peer: 2, ours: 1 });
    assert_eq!(host_error(h), "refused the controller: Incompatible");
    assert!(!gate.pairing.is_known(me.public()));
    assert!(!gate.pairing.state().locked);

    // Pairing required: PairingRequired, nothing stored.
    let mut gate = TestGate::new(SessionPolicy::release());
    gate.known_all = false;
    let me = Identity::generate();
    let (c, h) = run_known(
        &gate,
        &me,
        SessionPolicy::release(),
        release_intro(SessionMode::ModuleStandalone, SessionPolicy::release()),
    )
    .await;
    assert_eq!(problem(c), Problem::PairingRequired);
    assert_eq!(host_error(h), "refused the controller: PairingRequired");
    assert!(!gate.pairing.is_known(me.public()));

    // Standalone unsupported: ModuleStandaloneUnavailable and pairing IS stored.
    let mut gate = TestGate::new(SessionPolicy::release());
    gate.known_all = false;
    let me = Identity::generate();
    let (c, h) = run_pairing(
        &gate,
        &me,
        SessionPolicy::release(),
        release_intro(SessionMode::ModuleStandalone, SessionPolicy::release()),
    )
    .await;
    assert_eq!(
        problem(c),
        Problem::failed("the host refused the connection (ModuleStandaloneUnavailable)")
    );
    assert_eq!(
        host_error(h),
        "refused the controller: ModuleStandaloneUnavailable"
    );
    assert!(gate.pairing.is_known(me.public()));
    assert!(!gate.pairing.state().locked);
}

#[tokio::test]
async fn handshake_accepts_standalone_and_host_sends_generation_zero_after_confirm() {
    use airhand_link::standalone::ControllerVerdictOutcome;
    use tokio::io::AsyncWriteExt;

    let declared = both_available();
    let mut gate = TestGate::new(SessionPolicy::release());
    gate.standalone = declared.clone();
    let me = Identity::generate();
    let mut controller_state = ControllerStandaloneSession::synthetic(declared.clone()).unwrap();
    let mut intro = release_intro(SessionMode::ModuleStandalone, SessionPolicy::release());
    controller_state.apply_intro(&mut intro).unwrap();

    let ((mut cr, mut cw), (mut hr, mut hw)) = pipes();
    let (initiator, init) = initiate_with_policy(
        InitiatorParams {
            code: PAIR_CODE,
            me: &me,
            host_key: Some(*gate.me.public()),
            pairing: None,
            intro: &intro,
        },
        SessionPolicy::release(),
        None,
    )
    .unwrap();
    let host_future = async move {
        let (mut responded, _) = respond(&init, &mut hw, async { Ok(&mut hr) }, gate.params())
            .await
            .unwrap();
        assert_eq!(responded.intro.mode, SessionMode::ModuleStandalone);
        assert_eq!(
            responded.intro.capability_advertisement().unwrap(),
            Some(controller_state_own_ad(&declared))
        );
        // Host waits for Confirm before any post-Confirm advertisement.
        let mut buf = Vec::new();
        assert!(read_frame(&mut hr, MAX_MSG, &mut buf).await.unwrap());
        responded.opener.open(&mut buf).unwrap();
        let _: Confirm = framing::decode_known(&buf).unwrap();

        let mut host_state = HostStandaloneSession::synthetic(declared.clone()).unwrap();
        let update = host_state.confirm(1_000).unwrap();
        assert_eq!(update.capability_generation, 0);
        assert_eq!(
            host_state.phase(),
            HostStandalonePhase::AwaitingAdvertisement
        );
        let mut frame = framing::encode_with_spare(
            &HostMsg::CapabilityUpdate(update.clone()),
            airhand_proto::handshake::SEAL_OVERHEAD,
        );
        responded.sealer.seal_frame(&mut frame).unwrap();
        hw.write_all(&frame).await.unwrap();
        (responded, update, host_state)
    };
    let controller_future = initiator.finish(&mut cr, &mut cw);
    let (controller_result, host_result) = tokio::join!(controller_future, host_future);
    let mut initiated = controller_result.unwrap();
    let (_responded, update, host_state) = host_result;
    assert_eq!(
        host_state.phase(),
        HostStandalonePhase::AwaitingAdvertisement
    );

    // Controller reads the sealed HostMsg::CapabilityUpdate generation 0.
    let mut buf = Vec::new();
    assert!(read_frame(&mut cr, MAX_MSG, &mut buf).await.unwrap());
    initiated.opener.open(&mut buf).unwrap();
    let msg: HostMsg = framing::decode_known(&buf).unwrap();
    let HostMsg::CapabilityUpdate(received) = msg else {
        panic!("expected HostMsg::CapabilityUpdate, got {msg:?}");
    };
    assert_eq!(received, update);
    assert_eq!(received.capability_generation, 0);

    assert_eq!(
        controller_state.on_verdict(
            &HostVerdict {
                version: initiated.session_version,
                refused: None,
                selected_session_version: Some(initiated.session_version),
                capabilities: None,
            },
            1_000,
        ),
        ControllerVerdictOutcome::SendConfirm
    );
    assert!(matches!(
        controller_state.on_host_capability_update(&received, 1_001),
        ControllerAdvertisementOutcome::InitialApplied { generation: 0, .. }
    ));
    assert_eq!(
        controller_state.phase(),
        ControllerStandalonePhase::AdvertisementReceived
    );
    // Still no Open before the advertisement was applied above.
    // (Tested in the pure state-machine tests as well.)
    assert_eq!(controller_state.opened_extension(), None);
}

fn controller_state_own_ad(
    declared: &[airhand_link::standalone::DeclaredStandaloneModule],
) -> Advertisement {
    advertised_standalone_modules(
        airhand_proto::advertisement::AdvertiseRole::Controller,
        declared,
    )
}
