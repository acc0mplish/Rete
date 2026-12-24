//! M0-08 Pending approval lifecycle state machine tests.
//!
//! The transition denominator is 47 cells:
//! * 23 lifecycle transitions (pending, approve, deny, timeout, cancel,
//!   re-request, races, confirmation window, target and origin validation);
//! * 4 request identifier issuance cells;
//! * 7 generation and notice-tracking cells;
//! * 5 per-peer limit and cooldown cells;
//! * 3 no-approver environment cells;
//! * 1 Confirm-after-creation (P7) cell;
//! * 4 refusal channel cells.
//! `pending_denominator_47_cells_all_pass` runs every cell and fails if any
//! cell is missing or fails.

use std::collections::VecDeque;
use std::panic::{AssertUnwindSafe, catch_unwind};

use airhand_module::constraints::Timestamp;
use airhand_module::decision::{ApprovalRequest, Approver, ParamsHash, PeerKeyHash, PolicyAction};
use airhand_module::identity::OrgId;
use airhand_module::manifest::ModuleId;
use airhand_module::pending::{
    APPROVAL_REQUEST_WINDOW_SECS, APPROVAL_TIMEOUT_SECS, ApprovalNotice, ApproverEnvironment,
    DENY_COOLDOWN_SECS, GenerationStep, GrantOutcome, HandshakePhase, INITIAL_APPROVAL_GENERATION,
    IgnoreReason, MAX_APPROVAL_REQUESTS_PER_HOUR, MAX_PENDING_PER_PEER, NoticeDiscard,
    NoticeEffect, NoticeError, NoticeState, NoticeTracker, PendingError, PendingEvent,
    PendingMachine, PendingOutcome, PendingRequestSpec, PendingTransition, PolicyDeploymentError,
    REQUEST_ID_DRAW_ATTEMPTS, ReRequestOutcome, RefusalModuleKind, RefusalRoute, RequestId,
    RequestIdSource, TimeoutOrigin, is_valid_approval_generation, next_approval_generation,
    refusal_route, validate_policy_action_for_environment, validate_policy_for_environment,
};
use airhand_module::reason::ReasonCode;

const T0: Timestamp = 1_000;
const FAR: Timestamp = T0 + 10_000;

type Check = Box<dyn Fn()>;
type Cell = (&'static str, Check);

fn peer(byte: u8) -> PeerKeyHash {
    PeerKeyHash::from_bytes([byte; 32])
}

fn rid(byte: u8) -> RequestId {
    RequestId::from_bytes([byte; 16])
}

fn org(byte: u8) -> OrgId {
    OrgId::from_bytes([byte; 16])
}

fn approval_for(
    module: &str,
    peer: PeerKeyHash,
    expires_at: Timestamp,
    approver: Approver,
) -> ApprovalRequest {
    ApprovalRequest {
        approver,
        module: ModuleId::from(module),
        peer,
        params_hash: ParamsHash::from_bytes([0x55; 32]),
        expires_at,
    }
}

fn spec(
    module: &str,
    extension_id: u16,
    subsession_id: u32,
    terminal_id: u32,
    module_kind: RefusalModuleKind,
    origin: TimeoutOrigin,
    peer: PeerKeyHash,
    expires_at: Timestamp,
) -> PendingRequestSpec {
    PendingRequestSpec::new(
        approval_for(module, peer, expires_at, Approver::HostUser),
        extension_id,
        subsession_id,
        terminal_id,
        module_kind,
        origin,
    )
}

fn with_approver(mut request: PendingRequestSpec, approver: Approver) -> PendingRequestSpec {
    request.approval.approver = approver;
    request
}

fn envelope_spec(peer: PeerKeyHash, expires_at: Timestamp) -> PendingRequestSpec {
    spec(
        "files.manager",
        1003,
        1,
        0,
        RefusalModuleKind::Envelope,
        TimeoutOrigin::PendingCreated,
        peer,
        expires_at,
    )
}

fn legacy_spec(peer: PeerKeyHash, expires_at: Timestamp) -> PendingRequestSpec {
    spec(
        "media.mic",
        2,
        0,
        0,
        RefusalModuleKind::LegacyVariant,
        TimeoutOrigin::PendingCreated,
        peer,
        expires_at,
    )
}

fn standalone_spec(
    entered_at: Timestamp,
    peer: PeerKeyHash,
    expires_at: Timestamp,
    terminal_id: u32,
) -> PendingRequestSpec {
    spec(
        "terminal",
        12,
        0,
        terminal_id,
        RefusalModuleKind::Standalone,
        TimeoutOrigin::IntermediateStateEntered { at: entered_at },
        peer,
        expires_at,
    )
}

fn confirmed_machine() -> PendingMachine {
    let mut machine = PendingMachine::new(ApproverEnvironment::interactive_desktop());
    machine.confirm();
    machine
}

fn notice(request_id: RequestId, generation: u16, state: NoticeState) -> ApprovalNotice {
    ApprovalNotice {
        request_id,
        extension_id: 1003,
        subsession_id: 1,
        approval_generation: generation,
        terminal_id: 0,
        state,
    }
}

fn expect_notice(
    transition: &PendingTransition,
    request_id: RequestId,
    extension_id: u16,
    subsession_id: u32,
    terminal_id: u32,
    generation: u16,
    state: NoticeState,
) {
    assert_eq!(
        transition.notice,
        ApprovalNotice {
            request_id,
            extension_id,
            subsession_id,
            approval_generation: generation,
            terminal_id,
            state,
        }
    );
}

fn applied(outcome: PendingOutcome) -> PendingTransition {
    match outcome {
        PendingOutcome::Applied(transition) => transition,
        other => panic!("expected Applied, got {other:?}"),
    }
}

fn timed_out(outcome: PendingOutcome) -> PendingTransition {
    match outcome {
        PendingOutcome::TimedOut(transition) => transition,
        other => panic!("expected TimedOut, got {other:?}"),
    }
}

fn as_timed_out_events(events: Vec<PendingEvent>) -> Vec<PendingTransition> {
    events
        .into_iter()
        .map(|event| match event {
            PendingEvent::TimedOut(transition) => transition,
            other => panic!("expected TimedOut event, got {other:?}"),
        })
        .collect()
}

struct SequenceSource {
    values: VecDeque<RequestId>,
    draws: usize,
}

impl SequenceSource {
    fn new(values: impl IntoIterator<Item = RequestId>) -> Self {
        Self {
            values: values.into_iter().collect(),
            draws: 0,
        }
    }
}

impl RequestIdSource for SequenceSource {
    fn next_request_id(&mut self) -> RequestId {
        self.draws += 1;
        self.values
            .pop_front()
            .unwrap_or_else(RequestId::cancel_all)
    }
}

fn lifecycle_cells() -> Vec<Cell> {
    vec![
        (
            "transition_create_waiting",
            Box::new(|| {
                let mut machine = confirmed_machine();
                let request = envelope_spec(peer(1), FAR);
                let expected_approval = request.approval.clone();
                let transition = machine.request(rid(1), request, T0).unwrap();
                expect_notice(
                    &transition,
                    rid(1),
                    1003,
                    1,
                    0,
                    INITIAL_APPROVAL_GENERATION,
                    NoticeState::Waiting,
                );
                assert_eq!(transition.refusal, None);
                assert_eq!(transition.reason, None);
                assert_eq!(transition.approval, expected_approval);
                assert!(transition.notice.has_valid_generation());
                assert_eq!(machine.pending_count(), 1);
                assert_eq!(
                    machine.pending_deadline(rid(1)),
                    Some(T0 + APPROVAL_TIMEOUT_SECS)
                );
                assert_eq!(
                    machine.pending_generation(rid(1)),
                    Some(INITIAL_APPROVAL_GENERATION)
                );
                assert!(!machine.is_finalized(rid(1)));
            }),
        ),
        (
            "transition_approve",
            Box::new(|| {
                let mut machine = confirmed_machine();
                machine
                    .request(rid(1), envelope_spec(peer(1), FAR), T0)
                    .unwrap();
                let transition = applied(machine.approve(rid(1), T0 + 5));
                expect_notice(&transition, rid(1), 1003, 1, 0, 2, NoticeState::Approved);
                assert_eq!(transition.refusal, None);
                assert_eq!(transition.reason, None);
                assert_eq!(machine.pending_count(), 0);
                assert!(machine.is_finalized(rid(1)));
                assert_eq!(machine.grant_confirm_deadline(rid(1)), Some(T0 + 6));
                match machine.consume_grant(rid(1), T0 + 5) {
                    GrantOutcome::Consumed {
                        request_id,
                        approval,
                    } => {
                        assert_eq!(request_id, rid(1));
                        assert_eq!(approval.module.as_str(), "files.manager");
                    }
                    other => panic!("expected Consumed, got {other:?}"),
                }
                assert!(matches!(
                    machine.consume_grant(rid(1), T0 + 6),
                    GrantOutcome::AlreadyConsumed { request_id } if request_id == rid(1)
                ));
            }),
        ),
        (
            "transition_approve_at_deadline_times_out",
            Box::new(|| {
                let mut machine = confirmed_machine();
                machine
                    .request(rid(1), envelope_spec(peer(1), FAR), T0)
                    .unwrap();
                let transition = timed_out(machine.approve(rid(1), T0 + APPROVAL_TIMEOUT_SECS));
                expect_notice(&transition, rid(1), 1003, 1, 0, 2, NoticeState::Expired);
                assert_eq!(
                    transition.refusal,
                    Some(RefusalRoute::EnvelopeRefuse {
                        reason: ReasonCode::ApprovalDenied
                    })
                );
                assert_eq!(transition.reason, Some(ReasonCode::ApprovalDenied));
                assert_eq!(machine.pending_count(), 0);
                assert_eq!(
                    machine.cooldown_until(peer(1)),
                    Some(T0 + APPROVAL_TIMEOUT_SECS + DENY_COOLDOWN_SECS)
                );
            }),
        ),
        (
            "transition_deny",
            Box::new(|| {
                let mut machine = confirmed_machine();
                machine
                    .request(rid(1), legacy_spec(peer(1), FAR), T0)
                    .unwrap();
                let transition = applied(machine.deny(rid(1), T0 + 2));
                expect_notice(&transition, rid(1), 2, 0, 0, 2, NoticeState::Denied);
                assert_eq!(
                    transition.refusal,
                    Some(RefusalRoute::ModuleRefusal {
                        reason: ReasonCode::ApprovalDenied
                    })
                );
                assert_eq!(transition.reason, Some(ReasonCode::ApprovalDenied));
                assert_eq!(machine.pending_count(), 0);
                assert!(machine.is_finalized(rid(1)));
                assert_eq!(
                    machine.cooldown_until(peer(1)),
                    Some(T0 + 2 + DENY_COOLDOWN_SECS)
                );
            }),
        ),
        (
            "transition_deny_after_finalized_ignored",
            Box::new(|| {
                let mut machine = confirmed_machine();
                machine
                    .request(rid(1), envelope_spec(peer(1), FAR), T0)
                    .unwrap();
                applied(machine.deny(rid(1), T0 + 1));
                assert_eq!(
                    machine.approve(rid(1), T0 + 2),
                    PendingOutcome::Ignored(IgnoreReason::AlreadyFinalized)
                );
                assert_eq!(
                    machine.deny(rid(1), T0 + 2),
                    PendingOutcome::Ignored(IgnoreReason::AlreadyFinalized)
                );
                assert_eq!(
                    machine.cancel(rid(1), T0 + 2),
                    PendingOutcome::Ignored(IgnoreReason::AlreadyFinalized)
                );
                assert_eq!(
                    machine.approve(rid(9), T0 + 2),
                    PendingOutcome::Ignored(IgnoreReason::UnknownRequest)
                );
            }),
        ),
        (
            "transition_timeout_desktop_origin",
            Box::new(|| {
                let mut machine = confirmed_machine();
                machine
                    .request(rid(1), envelope_spec(peer(1), FAR), T0)
                    .unwrap();
                assert_eq!(
                    machine.pending_deadline(rid(1)),
                    Some(T0 + APPROVAL_TIMEOUT_SECS)
                );
                assert!(machine.advance(T0 + APPROVAL_TIMEOUT_SECS - 1).is_empty());
                let transitions = as_timed_out_events(machine.advance(T0 + APPROVAL_TIMEOUT_SECS));
                assert_eq!(transitions.len(), 1);
                let transition = &transitions[0];
                expect_notice(transition, rid(1), 1003, 1, 0, 2, NoticeState::Expired);
                assert_eq!(
                    transition.refusal,
                    Some(RefusalRoute::EnvelopeRefuse {
                        reason: ReasonCode::ApprovalDenied
                    })
                );
                assert_eq!(transition.reason, Some(ReasonCode::ApprovalDenied));
                assert_eq!(machine.pending_count(), 0);
                assert!(machine.is_finalized(rid(1)));
                assert_eq!(
                    machine.cooldown_until(peer(1)),
                    Some(T0 + APPROVAL_TIMEOUT_SECS + DENY_COOLDOWN_SECS)
                );

                let mut late_machine = confirmed_machine();
                late_machine
                    .request(rid(2), envelope_spec(peer(2), FAR), T0)
                    .unwrap();
                let late = as_timed_out_events(late_machine.advance(T0 + 100));
                assert_eq!(late.len(), 1);
                assert_eq!(
                    late_machine.cooldown_until(peer(2)),
                    Some(T0 + APPROVAL_TIMEOUT_SECS + DENY_COOLDOWN_SECS)
                );
            }),
        ),
        (
            "transition_timeout_standalone_origin",
            Box::new(|| {
                let mut machine = confirmed_machine();
                machine
                    .request(rid(1), standalone_spec(T0, peer(1), FAR, 1), T0 + 50)
                    .unwrap();
                assert_eq!(
                    machine.pending_deadline(rid(1)),
                    Some(T0 + APPROVAL_TIMEOUT_SECS)
                );
                assert!(machine.advance(T0 + APPROVAL_TIMEOUT_SECS - 1).is_empty());
                let transitions = as_timed_out_events(machine.advance(T0 + APPROVAL_TIMEOUT_SECS));
                assert_eq!(transitions.len(), 1);
                expect_notice(&transitions[0], rid(1), 12, 0, 1, 2, NoticeState::Expired);
                assert_eq!(
                    transitions[0].refusal,
                    Some(RefusalRoute::ModuleRefusal {
                        reason: ReasonCode::ApprovalDenied
                    })
                );
                let late = standalone_spec(T0, peer(2), FAR, 2);
                assert_eq!(
                    machine.request(rid(2), late, T0 + APPROVAL_TIMEOUT_SECS + 1),
                    Err(PendingError::TimeoutAlreadyElapsed {
                        deadline: T0 + APPROVAL_TIMEOUT_SECS,
                        now: T0 + APPROVAL_TIMEOUT_SECS + 1,
                    })
                );
            }),
        ),
        (
            "transition_timeout_grant_expiry_wins",
            Box::new(|| {
                let mut machine = confirmed_machine();
                let expires_at = T0 + 30;
                machine
                    .request(rid(1), envelope_spec(peer(1), expires_at), T0)
                    .unwrap();
                assert_eq!(machine.pending_deadline(rid(1)), Some(expires_at));
                assert!(machine.advance(expires_at - 1).is_empty());
                let transitions = as_timed_out_events(machine.advance(expires_at));
                assert_eq!(transitions.len(), 1);
                assert_eq!(transitions[0].notice.state, NoticeState::Expired);
                assert_eq!(transitions[0].reason, Some(ReasonCode::ApprovalDenied));

                let mut approved_machine = confirmed_machine();
                approved_machine
                    .request(rid(2), envelope_spec(peer(2), expires_at), T0)
                    .unwrap();
                let transition = applied(approved_machine.approve(rid(2), expires_at - 1));
                assert_eq!(transition.notice.state, NoticeState::Approved);
                assert_eq!(
                    approved_machine.grant_confirm_deadline(rid(2)),
                    Some(expires_at)
                );
                assert!(matches!(
                    approved_machine.consume_grant(rid(2), expires_at),
                    GrantOutcome::Lapsed { request_id } if request_id == rid(2)
                ));
            }),
        ),
        (
            "transition_cancel",
            Box::new(|| {
                let mut machine = confirmed_machine();
                machine
                    .request(rid(1), envelope_spec(peer(1), FAR), T0)
                    .unwrap();
                let transition = applied(machine.cancel(rid(1), T0 + 1));
                expect_notice(&transition, rid(1), 1003, 1, 0, 2, NoticeState::Denied);
                assert_eq!(transition.refusal, None);
                assert_eq!(transition.reason, Some(ReasonCode::ApprovalDenied));
                assert_eq!(machine.pending_count(), 0);
                assert!(machine.is_finalized(rid(1)));
                assert_eq!(machine.cooldown_until(peer(1)), None);
                assert_eq!(
                    machine.approve(rid(1), T0 + 2),
                    PendingOutcome::Ignored(IgnoreReason::AlreadyFinalized)
                );
            }),
        ),
        (
            "transition_cancel_all",
            Box::new(|| {
                let mut machine = confirmed_machine();
                machine
                    .request(rid(1), envelope_spec(peer(1), FAR), T0)
                    .unwrap();
                machine
                    .request(rid(2), envelope_spec(peer(1), FAR), T0)
                    .unwrap();
                machine
                    .request(rid(3), legacy_spec(peer(2), FAR), T0)
                    .unwrap();
                let transitions = machine.cancel_all(1003, T0 + 3);
                assert_eq!(transitions.len(), 2);
                for transition in &transitions {
                    assert_eq!(transition.notice.state, NoticeState::Denied);
                    assert_eq!(transition.notice.approval_generation, 2);
                    assert_eq!(transition.refusal, None);
                    assert_eq!(transition.reason, Some(ReasonCode::ApprovalDenied));
                }
                assert_eq!(transitions[0].notice.request_id, rid(1));
                assert_eq!(transitions[1].notice.request_id, rid(2));
                assert_eq!(machine.pending_count(), 1);
                assert_eq!(machine.cooldown_until(peer(1)), None);
                assert_eq!(machine.pending_generation(rid(3)), Some(1));
            }),
        ),
        (
            "transition_cancel_all_at_deadline",
            Box::new(|| {
                let mut machine = confirmed_machine();
                machine
                    .request(rid(1), envelope_spec(peer(1), FAR), T0)
                    .unwrap();
                let transitions = machine.cancel_all(1003, T0 + APPROVAL_TIMEOUT_SECS);
                assert_eq!(transitions.len(), 1);
                assert_eq!(transitions[0].notice.state, NoticeState::Expired);
                assert_eq!(
                    transitions[0].refusal,
                    Some(RefusalRoute::EnvelopeRefuse {
                        reason: ReasonCode::ApprovalDenied
                    })
                );
                assert_eq!(machine.pending_count(), 0);
                assert_eq!(
                    machine.cooldown_until(peer(1)),
                    Some(T0 + APPROVAL_TIMEOUT_SECS + DENY_COOLDOWN_SECS)
                );
            }),
        ),
        (
            "transition_rerequest",
            Box::new(|| {
                let mut machine = confirmed_machine();
                machine
                    .request(rid(1), standalone_spec(T0, peer(1), FAR, 1), T0)
                    .unwrap();
                machine
                    .request(rid(2), standalone_spec(T0, peer(1), FAR, 2), T0)
                    .unwrap();
                match machine
                    .rerequest(rid(1), rid(3), standalone_spec(T0, peer(1), FAR, 3), T0 + 5)
                    .unwrap()
                {
                    ReRequestOutcome::Replaced {
                        superseded,
                        created,
                    } => {
                        expect_notice(&superseded, rid(1), 12, 0, 1, 2, NoticeState::Denied);
                        assert_eq!(superseded.refusal, None);
                        assert_eq!(superseded.reason, Some(ReasonCode::ApprovalDenied));
                        expect_notice(&created, rid(3), 12, 0, 3, 1, NoticeState::Waiting);
                        assert_eq!(created.refusal, None);
                        assert_eq!(created.reason, None);
                    }
                    other => panic!("expected Replaced, got {other:?}"),
                }
                assert_eq!(machine.pending_count(), 2);
                assert_eq!(
                    machine.pending_deadline(rid(3)),
                    Some(T0 + APPROVAL_TIMEOUT_SECS)
                );
                assert_eq!(machine.cooldown_until(peer(1)), None);
                assert_eq!(
                    machine.approve(rid(1), T0 + 6),
                    PendingOutcome::Ignored(IgnoreReason::AlreadyFinalized)
                );
                assert_eq!(
                    applied(machine.approve(rid(3), T0 + 6)).notice.state,
                    NoticeState::Approved
                );
            }),
        ),
        (
            "transition_rerequest_expired_old_times_out",
            Box::new(|| {
                let mut machine = confirmed_machine();
                machine
                    .request(rid(1), envelope_spec(peer(1), FAR), T0)
                    .unwrap();
                match machine
                    .rerequest(
                        rid(1),
                        rid(2),
                        envelope_spec(peer(1), FAR),
                        T0 + APPROVAL_TIMEOUT_SECS,
                    )
                    .unwrap()
                {
                    ReRequestOutcome::TimedOut(transition) => {
                        expect_notice(&transition, rid(1), 1003, 1, 0, 2, NoticeState::Expired);
                    }
                    other => panic!("expected TimedOut, got {other:?}"),
                }
                assert_eq!(machine.pending_count(), 0);
                assert_eq!(machine.pending_deadline(rid(2)), None);
                assert_eq!(
                    machine.cooldown_until(peer(1)),
                    Some(T0 + APPROVAL_TIMEOUT_SECS + DENY_COOLDOWN_SECS)
                );
            }),
        ),
        (
            "transition_rerequest_missing_old_ignored",
            Box::new(|| {
                let mut machine = confirmed_machine();
                assert_eq!(
                    machine
                        .rerequest(rid(9), rid(10), envelope_spec(peer(1), FAR), T0,)
                        .unwrap(),
                    ReRequestOutcome::Ignored(IgnoreReason::UnknownRequest)
                );
                machine
                    .request(rid(1), envelope_spec(peer(1), FAR), T0)
                    .unwrap();
                applied(machine.approve(rid(1), T0 + 1));
                assert_eq!(
                    machine
                        .rerequest(rid(1), rid(2), envelope_spec(peer(1), FAR), T0 + 2,)
                        .unwrap(),
                    ReRequestOutcome::Ignored(IgnoreReason::AlreadyFinalized)
                );
                machine
                    .request(rid(2), envelope_spec(peer(2), FAR), T0 + 2)
                    .unwrap();
                assert_eq!(machine.pending_generation(rid(2)), Some(1));
            }),
        ),
        (
            "transition_race_cancel_then_approve",
            Box::new(|| {
                let mut machine = confirmed_machine();
                machine
                    .request(rid(1), envelope_spec(peer(1), FAR), T0)
                    .unwrap();
                assert_eq!(
                    applied(machine.cancel(rid(1), T0 + 1)).notice.state,
                    NoticeState::Denied
                );
                assert_eq!(
                    machine.approve(rid(1), T0 + 2),
                    PendingOutcome::Ignored(IgnoreReason::AlreadyFinalized)
                );
                assert_eq!(machine.pending_count(), 0);
            }),
        ),
        (
            "transition_race_approve_then_cancel",
            Box::new(|| {
                let mut machine = confirmed_machine();
                machine
                    .request(rid(1), envelope_spec(peer(1), FAR), T0)
                    .unwrap();
                assert_eq!(
                    applied(machine.approve(rid(1), T0 + 1)).notice.state,
                    NoticeState::Approved
                );
                assert_eq!(
                    machine.cancel(rid(1), T0 + 1),
                    PendingOutcome::Ignored(IgnoreReason::AlreadyFinalized)
                );
                assert!(matches!(
                    machine.consume_grant(rid(1), T0 + 1),
                    GrantOutcome::Consumed { .. }
                ));
            }),
        ),
        (
            "transition_race_deny_then_approve",
            Box::new(|| {
                let mut machine = confirmed_machine();
                machine
                    .request(rid(1), envelope_spec(peer(1), FAR), T0)
                    .unwrap();
                assert_eq!(
                    applied(machine.deny(rid(1), T0 + 1)).notice.state,
                    NoticeState::Denied
                );
                assert_eq!(
                    machine.approve(rid(1), T0 + 2),
                    PendingOutcome::Ignored(IgnoreReason::AlreadyFinalized)
                );
            }),
        ),
        (
            "transition_race_approve_then_deny",
            Box::new(|| {
                let mut machine = confirmed_machine();
                machine
                    .request(rid(1), envelope_spec(peer(1), FAR), T0)
                    .unwrap();
                assert_eq!(
                    applied(machine.approve(rid(1), T0 + 1)).notice.state,
                    NoticeState::Approved
                );
                assert_eq!(
                    machine.deny(rid(1), T0 + 1),
                    PendingOutcome::Ignored(IgnoreReason::AlreadyFinalized)
                );
                assert!(matches!(
                    machine.consume_grant(rid(1), T0 + 1),
                    GrantOutcome::Consumed { .. }
                ));
            }),
        ),
        (
            "transition_race_timeout_then_cancel",
            Box::new(|| {
                let mut machine = confirmed_machine();
                machine
                    .request(rid(1), envelope_spec(peer(1), FAR), T0)
                    .unwrap();
                let transitions = as_timed_out_events(machine.advance(T0 + APPROVAL_TIMEOUT_SECS));
                assert_eq!(transitions.len(), 1);
                assert_eq!(
                    machine.cancel(rid(1), T0 + APPROVAL_TIMEOUT_SECS + 1),
                    PendingOutcome::Ignored(IgnoreReason::AlreadyFinalized)
                );
                assert_eq!(
                    machine.approve(rid(1), T0 + APPROVAL_TIMEOUT_SECS + 1),
                    PendingOutcome::Ignored(IgnoreReason::AlreadyFinalized)
                );
            }),
        ),
        (
            "transition_race_rerequest_then_old_approve",
            Box::new(|| {
                let mut machine = confirmed_machine();
                machine
                    .request(rid(1), envelope_spec(peer(1), FAR), T0)
                    .unwrap();
                assert!(matches!(
                    machine
                        .rerequest(rid(1), rid(2), envelope_spec(peer(1), FAR), T0 + 1,)
                        .unwrap(),
                    ReRequestOutcome::Replaced { .. }
                ));
                assert_eq!(
                    machine.approve(rid(1), T0 + 2),
                    PendingOutcome::Ignored(IgnoreReason::AlreadyFinalized)
                );
                assert_eq!(
                    applied(machine.approve(rid(2), T0 + 2)).notice.state,
                    NoticeState::Approved
                );
            }),
        ),
        (
            "transition_approve_confirm_window",
            Box::new(|| {
                let mut machine = confirmed_machine();
                machine
                    .request(rid(1), envelope_spec(peer(1), FAR), T0)
                    .unwrap();
                applied(machine.approve(rid(1), T0 + 5));
                assert_eq!(machine.grant_confirm_deadline(rid(1)), Some(T0 + 6));
                assert!(machine.advance(T0 + 5).is_empty());
                let events = machine.advance(T0 + 6);
                assert_eq!(events.len(), 1);
                match &events[0] {
                    PendingEvent::ApprovalLapsed(lapse) => {
                        assert_eq!(lapse.request_id, rid(1));
                        assert_eq!(lapse.extension_id, 1003);
                        assert_eq!(lapse.subsession_id, 1);
                        assert_eq!(lapse.terminal_id, 0);
                        assert_eq!(lapse.module_kind, RefusalModuleKind::Envelope);
                    }
                    other => panic!("expected ApprovalLapsed, got {other:?}"),
                }
                assert!(matches!(
                    machine.consume_grant(rid(1), T0 + 7),
                    GrantOutcome::Lapsed { request_id } if request_id == rid(1)
                ));

                let mut direct = confirmed_machine();
                direct
                    .request(rid(2), envelope_spec(peer(2), FAR), T0)
                    .unwrap();
                applied(direct.approve(rid(2), T0 + 5));
                assert!(matches!(
                    direct.consume_grant(rid(2), T0 + 6),
                    GrantOutcome::Lapsed { request_id } if request_id == rid(2)
                ));
                assert!(matches!(
                    direct.consume_grant(rid(2), T0 + 7),
                    GrantOutcome::Lapsed { request_id } if request_id == rid(2)
                ));
            }),
        ),
        (
            "transition_consume_requires_approved",
            Box::new(|| {
                let mut machine = confirmed_machine();
                machine
                    .request(rid(1), envelope_spec(peer(1), FAR), T0)
                    .unwrap();
                assert!(matches!(
                    machine.consume_grant(rid(1), T0),
                    GrantOutcome::NotAvailable { request_id } if request_id == rid(1)
                ));
                applied(machine.deny(rid(1), T0 + 1));
                assert!(matches!(
                    machine.consume_grant(rid(1), T0 + 2),
                    GrantOutcome::NotAvailable { request_id } if request_id == rid(1)
                ));
                assert!(matches!(
                    machine.consume_grant(rid(9), T0 + 2),
                    GrantOutcome::NotAvailable { request_id } if request_id == rid(9)
                ));
            }),
        ),
        (
            "transition_target_and_origin_validation",
            Box::new(|| {
                let mut machine = confirmed_machine();
                let invalid_terminal = standalone_spec(T0, peer(1), FAR, 0);
                assert_eq!(
                    machine.request(rid(1), invalid_terminal, T0),
                    Err(PendingError::InvalidTerminalTarget)
                );
                let mut terminal_with_subsession = standalone_spec(T0, peer(1), FAR, 1);
                terminal_with_subsession.subsession_id = 1;
                assert_eq!(
                    machine.request(rid(1), terminal_with_subsession, T0),
                    Err(PendingError::InvalidTerminalTarget)
                );
                let mut non_terminal_with_terminal = envelope_spec(peer(1), FAR);
                non_terminal_with_terminal.terminal_id = 1;
                assert_eq!(
                    machine.request(rid(1), non_terminal_with_terminal, T0),
                    Err(PendingError::InvalidNonTerminalTarget)
                );
                let expired = envelope_spec(peer(1), T0);
                assert_eq!(
                    machine.request(rid(1), expired, T0),
                    Err(PendingError::GrantExpired { expires_at: T0 })
                );
                let future_origin = standalone_spec(T0 + 1, peer(1), FAR, 1);
                assert_eq!(
                    machine.request(rid(1), future_origin, T0),
                    Err(PendingError::OriginInFuture {
                        entered_at: T0 + 1,
                        now: T0,
                    })
                );
                let late_standalone = standalone_spec(T0, peer(1), FAR, 1);
                assert_eq!(
                    machine.request(rid(1), late_standalone, T0 + APPROVAL_TIMEOUT_SECS + 1),
                    Err(PendingError::TimeoutAlreadyElapsed {
                        deadline: T0 + APPROVAL_TIMEOUT_SECS,
                        now: T0 + APPROVAL_TIMEOUT_SECS + 1,
                    })
                );
            }),
        ),
    ]
}

fn request_id_cells() -> Vec<Cell> {
    vec![
        (
            "request_id_zero_and_sentinel",
            Box::new(|| {
                let zero = RequestId::from_bytes([0; 16]);
                assert_eq!(zero, RequestId::cancel_all());
                assert!(zero.is_zero());
                assert_eq!(zero.as_bytes(), &[0; 16]);
                assert_eq!(zero.into_bytes(), [0; 16]);
                let id = rid(1);
                assert!(!id.is_zero());
                assert_eq!(id.as_bytes(), &[1; 16]);
                assert_eq!(id.into_bytes(), [1; 16]);
                assert!(format!("{id:?}").starts_with("RequestId(0x"));
                let mut machine = confirmed_machine();
                assert_eq!(
                    machine.request(zero, envelope_spec(peer(1), FAR), T0),
                    Err(PendingError::ZeroRequestId)
                );
                assert_eq!(machine.pending_count(), 0);
            }),
        ),
        (
            "request_id_reused_after_finalization",
            Box::new(|| {
                let mut machine = confirmed_machine();
                machine
                    .request(rid(1), envelope_spec(peer(1), FAR), T0)
                    .unwrap();
                assert_eq!(
                    machine.request(rid(1), envelope_spec(peer(1), FAR), T0 + 1),
                    Err(PendingError::RequestIdReused { request_id: rid(1) })
                );
                applied(machine.cancel(rid(1), T0 + 2));
                assert_eq!(
                    machine.request(rid(1), envelope_spec(peer(1), FAR), T0 + 3),
                    Err(PendingError::RequestIdReused { request_id: rid(1) })
                );
                let mut rerequest_machine = confirmed_machine();
                rerequest_machine
                    .request(rid(2), envelope_spec(peer(2), FAR), T0)
                    .unwrap();
                assert_eq!(
                    rerequest_machine
                        .rerequest(rid(2), rid(2), envelope_spec(peer(2), FAR), T0 + 1,)
                        .unwrap_err(),
                    PendingError::RequestIdReused { request_id: rid(2) }
                );
            }),
        ),
        (
            "request_id_source_issues_fresh",
            Box::new(|| {
                let mut machine = confirmed_machine();
                machine
                    .request(rid(1), envelope_spec(peer(1), FAR), T0)
                    .unwrap();
                applied(machine.cancel(rid(1), T0 + 1));
                let mut source = SequenceSource::new([RequestId::cancel_all(), rid(1), rid(3)]);
                let transition = machine
                    .request_from_source(&mut source, envelope_spec(peer(1), FAR), T0 + 2)
                    .unwrap();
                assert_eq!(source.draws, 3);
                expect_notice(&transition, rid(3), 1003, 1, 0, 1, NoticeState::Waiting);
                assert_eq!(machine.pending_count(), 1);
            }),
        ),
        (
            "request_id_source_exhaustion",
            Box::new(|| {
                let mut machine = confirmed_machine();
                let mut zero_source = SequenceSource::new([]);
                assert_eq!(
                    machine.request_from_source(&mut zero_source, envelope_spec(peer(1), FAR), T0),
                    Err(PendingError::RequestIdUnavailable)
                );
                assert_eq!(zero_source.draws, REQUEST_ID_DRAW_ATTEMPTS);
                machine
                    .request(rid(1), envelope_spec(peer(1), FAR), T0)
                    .unwrap();
                applied(machine.cancel(rid(1), T0 + 1));
                let mut duplicate_source = SequenceSource::new([rid(1), rid(1), rid(1), rid(1)]);
                assert_eq!(
                    machine.request_from_source(
                        &mut duplicate_source,
                        envelope_spec(peer(1), FAR),
                        T0 + 2
                    ),
                    Err(PendingError::RequestIdUnavailable)
                );
                assert_eq!(duplicate_source.draws, REQUEST_ID_DRAW_ATTEMPTS);
                assert_eq!(machine.pending_count(), 0);
            }),
        ),
    ]
}

fn generation_notice_cells() -> Vec<Cell> {
    vec![
        (
            "generation_rules_and_initial_increment",
            Box::new(|| {
                assert_eq!(next_approval_generation(0), GenerationStep::InvalidZero);
                assert!(!is_valid_approval_generation(0));
                assert!(is_valid_approval_generation(1));
                assert_eq!(INITIAL_APPROVAL_GENERATION, 1);
                assert_eq!(next_approval_generation(1), GenerationStep::Next(2));
                assert_eq!(next_approval_generation(65534), GenerationStep::Next(65535));
                assert_eq!(
                    next_approval_generation(65535),
                    GenerationStep::ReissueRequestId
                );
                assert_eq!(NoticeState::from_u8(0), Some(NoticeState::Waiting));
                assert_eq!(NoticeState::from_u8(1), Some(NoticeState::Approved));
                assert_eq!(NoticeState::from_u8(2), Some(NoticeState::Denied));
                assert_eq!(NoticeState::from_u8(3), Some(NoticeState::Expired));
                assert_eq!(NoticeState::from_u8(4), None);
                assert_eq!(NoticeState::Waiting.as_u8(), 0);
                assert_eq!(NoticeState::Approved.as_u8(), 1);
                assert_eq!(NoticeState::Denied.as_u8(), 2);
                assert_eq!(NoticeState::Expired.as_u8(), 3);
                assert!(!NoticeState::Waiting.is_terminal());
                assert!(NoticeState::Approved.is_terminal());
                assert!(NoticeState::Denied.is_terminal());
                assert!(NoticeState::Expired.is_terminal());
                let mut machine = confirmed_machine();
                let waiting = machine
                    .request(rid(1), envelope_spec(peer(1), FAR), T0)
                    .unwrap();
                assert_eq!(
                    waiting.notice.approval_generation,
                    INITIAL_APPROVAL_GENERATION
                );
                let denied = applied(machine.deny(rid(1), T0 + 1));
                assert_eq!(denied.notice.approval_generation, 2);
            }),
        ),
        (
            "notice_generation_zero_rejected",
            Box::new(|| {
                let mut tracker = NoticeTracker::new();
                let zero_waiting = notice(rid(1), 0, NoticeState::Waiting);
                assert!(!zero_waiting.has_valid_generation());
                assert_eq!(
                    tracker.observe(&zero_waiting),
                    Err(NoticeError::InvalidGenerationZero)
                );
                assert_eq!(tracker.last_generation(rid(1)), None);
                let zero_denied = notice(rid(1), 0, NoticeState::Denied);
                assert_eq!(
                    tracker.observe(&zero_denied),
                    Err(NoticeError::InvalidGenerationZero)
                );
                assert_eq!(tracker.finalized_state(rid(1)), None);
                let valid = notice(rid(1), 1, NoticeState::Waiting);
                assert!(valid.has_valid_generation());
                assert_eq!(
                    tracker.observe(&valid),
                    Ok(NoticeEffect::Waiting {
                        request_id: rid(1),
                        approval_generation: 1,
                    })
                );
            }),
        ),
        (
            "notice_stale_generation_ignored",
            Box::new(|| {
                let mut tracker = NoticeTracker::new();
                assert_eq!(
                    tracker.observe(&notice(rid(1), 1, NoticeState::Waiting)),
                    Ok(NoticeEffect::Waiting {
                        request_id: rid(1),
                        approval_generation: 1,
                    })
                );
                assert_eq!(
                    tracker.observe(&notice(rid(1), 1, NoticeState::Waiting)),
                    Ok(NoticeEffect::Discarded(NoticeDiscard::StaleGeneration))
                );
                assert_eq!(
                    tracker.observe(&notice(rid(1), 3, NoticeState::Waiting)),
                    Ok(NoticeEffect::Waiting {
                        request_id: rid(1),
                        approval_generation: 3,
                    })
                );
                assert_eq!(
                    tracker.observe(&notice(rid(1), 2, NoticeState::Waiting)),
                    Ok(NoticeEffect::Discarded(NoticeDiscard::StaleGeneration))
                );
                assert_eq!(
                    tracker.observe(&notice(rid(1), 4, NoticeState::Approved)),
                    Ok(NoticeEffect::Finalized {
                        request_id: rid(1),
                        state: NoticeState::Approved,
                        approval_generation: 4,
                    })
                );
                assert_eq!(tracker.last_generation(rid(1)), Some(4));
                assert_eq!(tracker.finalized_state(rid(1)), Some(NoticeState::Approved));
            }),
        ),
        (
            "notice_finalized_discards_later",
            Box::new(|| {
                let mut tracker = NoticeTracker::new();
                assert_eq!(
                    tracker.observe(&notice(rid(1), 1, NoticeState::Waiting)),
                    Ok(NoticeEffect::Waiting {
                        request_id: rid(1),
                        approval_generation: 1,
                    })
                );
                assert_eq!(
                    tracker.observe(&notice(rid(1), 2, NoticeState::Denied)),
                    Ok(NoticeEffect::Finalized {
                        request_id: rid(1),
                        state: NoticeState::Denied,
                        approval_generation: 2,
                    })
                );
                assert_eq!(
                    tracker.observe(&notice(rid(1), 3, NoticeState::Waiting)),
                    Ok(NoticeEffect::Discarded(NoticeDiscard::AlreadyFinalized))
                );
                assert_eq!(
                    tracker.observe(&notice(rid(1), 99, NoticeState::Approved)),
                    Ok(NoticeEffect::Discarded(NoticeDiscard::AlreadyFinalized))
                );
                assert_eq!(
                    tracker.observe(&notice(rid(1), 2, NoticeState::Expired)),
                    Ok(NoticeEffect::Discarded(NoticeDiscard::AlreadyFinalized))
                );
                assert_eq!(tracker.last_generation(rid(1)), Some(2));
                assert_eq!(tracker.finalized_state(rid(1)), Some(NoticeState::Denied));
            }),
        ),
        (
            "notice_terminal_states_finalize",
            Box::new(|| {
                let states = [
                    (1_u8, NoticeState::Approved),
                    (2_u8, NoticeState::Denied),
                    (3_u8, NoticeState::Expired),
                ];
                for (index, state) in states {
                    let mut tracker = NoticeTracker::new();
                    let request_id = rid(index);
                    assert_eq!(
                        tracker.observe(&notice(request_id, 1, NoticeState::Waiting)),
                        Ok(NoticeEffect::Waiting {
                            request_id,
                            approval_generation: 1,
                        })
                    );
                    assert_eq!(
                        tracker.observe(&notice(request_id, 2, state)),
                        Ok(NoticeEffect::Finalized {
                            request_id,
                            state,
                            approval_generation: 2,
                        })
                    );
                    assert_eq!(
                        tracker.observe(&notice(request_id, 3, NoticeState::Approved)),
                        Ok(NoticeEffect::Discarded(NoticeDiscard::AlreadyFinalized))
                    );
                    assert_eq!(tracker.finalized_state(request_id), Some(state));
                }
            }),
        ),
        (
            "notice_per_request_scope",
            Box::new(|| {
                let mut tracker = NoticeTracker::new();
                assert!(matches!(
                    tracker.observe(&notice(rid(1), 1, NoticeState::Waiting)),
                    Ok(NoticeEffect::Waiting { .. })
                ));
                assert!(matches!(
                    tracker.observe(&notice(rid(1), 5, NoticeState::Approved)),
                    Ok(NoticeEffect::Finalized { .. })
                ));
                assert_eq!(
                    tracker.observe(&notice(rid(2), 1, NoticeState::Waiting)),
                    Ok(NoticeEffect::Waiting {
                        request_id: rid(2),
                        approval_generation: 1,
                    })
                );
                assert_eq!(
                    tracker.observe(&notice(rid(2), 0, NoticeState::Waiting)),
                    Err(NoticeError::InvalidGenerationZero)
                );
                assert_eq!(
                    tracker.observe(&notice(rid(2), 2, NoticeState::Denied)),
                    Ok(NoticeEffect::Finalized {
                        request_id: rid(2),
                        state: NoticeState::Denied,
                        approval_generation: 2,
                    })
                );
                assert_eq!(tracker.last_generation(rid(1)), Some(5));
                assert_eq!(tracker.last_generation(rid(2)), Some(2));
            }),
        ),
        (
            "notice_retired_discarded",
            Box::new(|| {
                let mut tracker = NoticeTracker::new();
                tracker.retire(rid(1));
                assert!(tracker.is_retired(rid(1)));
                assert_eq!(
                    tracker.observe(&notice(rid(1), 1, NoticeState::Waiting)),
                    Ok(NoticeEffect::Discarded(NoticeDiscard::Retired))
                );
                assert_eq!(tracker.last_generation(rid(1)), None);
                assert_eq!(
                    tracker.observe(&notice(rid(2), 1, NoticeState::Waiting)),
                    Ok(NoticeEffect::Waiting {
                        request_id: rid(2),
                        approval_generation: 1,
                    })
                );
            }),
        ),
    ]
}

fn limit_cells() -> Vec<Cell> {
    vec![
        (
            "limit_max_pending_per_peer",
            Box::new(|| {
                let mut machine = confirmed_machine();
                machine
                    .request(rid(1), envelope_spec(peer(1), FAR), T0)
                    .unwrap();
                machine
                    .request(rid(2), legacy_spec(peer(1), FAR), T0)
                    .unwrap();
                assert_eq!(machine.pending_count_for_peer(peer(1)), 2);
                assert_eq!(
                    machine.request(rid(3), envelope_spec(peer(1), FAR), T0),
                    Err(PendingError::TooManyPending {
                        peer: peer(1),
                        limit: MAX_PENDING_PER_PEER,
                    })
                );
                machine
                    .request(rid(4), envelope_spec(peer(2), FAR), T0)
                    .unwrap();
                applied(machine.cancel(rid(1), T0 + 1));
                machine
                    .request(rid(5), envelope_spec(peer(1), FAR), T0 + 2)
                    .unwrap();
                assert_eq!(machine.pending_count_for_peer(peer(1)), 2);
            }),
        ),
        (
            "limit_rate_hourly_ten",
            Box::new(|| {
                let mut machine = confirmed_machine();
                for index in 0..MAX_APPROVAL_REQUESTS_PER_HOUR {
                    let request_id = rid((index + 1) as u8);
                    let at = T0 + index as Timestamp;
                    machine
                        .request(request_id, envelope_spec(peer(1), FAR), at)
                        .unwrap();
                    applied(machine.cancel(request_id, at));
                }
                assert_eq!(
                    machine.request(rid(11), envelope_spec(peer(1), FAR), T0 + 10),
                    Err(PendingError::RateLimited {
                        peer: peer(1),
                        retry_at: T0 + APPROVAL_REQUEST_WINDOW_SECS,
                    })
                );
                machine
                    .request(rid(20), envelope_spec(peer(2), FAR), T0 + 10)
                    .unwrap();
                machine
                    .request(
                        rid(11),
                        envelope_spec(peer(1), FAR),
                        T0 + APPROVAL_REQUEST_WINDOW_SECS,
                    )
                    .unwrap();
                assert_eq!(machine.pending_count_for_peer(peer(1)), 1);
            }),
        ),
        (
            "limit_cooldown_after_deny",
            Box::new(|| {
                let mut machine = confirmed_machine();
                machine
                    .request(rid(1), envelope_spec(peer(1), FAR), T0)
                    .unwrap();
                applied(machine.deny(rid(1), T0 + 1));
                let until = T0 + 1 + DENY_COOLDOWN_SECS;
                assert_eq!(machine.cooldown_until(peer(1)), Some(until));
                assert_eq!(
                    machine.request(rid(2), envelope_spec(peer(1), FAR), until - 1),
                    Err(PendingError::CooldownActive {
                        peer: peer(1),
                        until,
                    })
                );
                machine
                    .request(rid(3), envelope_spec(peer(1), FAR), until)
                    .unwrap();
                assert_eq!(machine.pending_count_for_peer(peer(1)), 1);
            }),
        ),
        (
            "limit_cooldown_after_timeout",
            Box::new(|| {
                let mut machine = confirmed_machine();
                machine
                    .request(rid(1), envelope_spec(peer(1), FAR), T0)
                    .unwrap();
                let transitions = as_timed_out_events(machine.advance(T0 + APPROVAL_TIMEOUT_SECS));
                assert_eq!(transitions.len(), 1);
                let until = T0 + APPROVAL_TIMEOUT_SECS + DENY_COOLDOWN_SECS;
                assert_eq!(machine.cooldown_until(peer(1)), Some(until));
                assert_eq!(
                    machine.request(rid(2), envelope_spec(peer(1), FAR), until - 1),
                    Err(PendingError::CooldownActive {
                        peer: peer(1),
                        until,
                    })
                );
                machine
                    .request(rid(3), envelope_spec(peer(1), FAR), until)
                    .unwrap();
                assert_eq!(machine.pending_count_for_peer(peer(1)), 1);
            }),
        ),
        (
            "limit_cancel_no_cooldown",
            Box::new(|| {
                let mut machine = confirmed_machine();
                machine
                    .request(rid(1), envelope_spec(peer(1), FAR), T0)
                    .unwrap();
                applied(machine.cancel(rid(1), T0 + 1));
                assert_eq!(machine.cooldown_until(peer(1)), None);
                machine
                    .request(rid(2), envelope_spec(peer(1), FAR), T0 + 2)
                    .unwrap();
                assert_eq!(machine.pending_count_for_peer(peer(1)), 1);
            }),
        ),
    ]
}

fn environment_cells() -> Vec<Cell> {
    vec![
        (
            "environment_policy_missing_approver",
            Box::new(|| {
                let unattended = ApproverEnvironment::unattended();
                let host_user = Approver::HostUser;
                let owner = Approver::DeviceOwner;
                let admin_a = Approver::OrgAdmin { org_id: org(1) };
                let admin_b = Approver::OrgAdmin { org_id: org(2) };
                let action = |approver: Approver| PolicyAction::ApprovalRequired {
                    approver,
                    expires_at: T0 + 100,
                };
                assert_eq!(
                    validate_policy_action_for_environment(&unattended, action(host_user)),
                    Err(PolicyDeploymentError::ApprovalRequiresRegisteredApprover {
                        approver: host_user,
                    })
                );
                assert_eq!(
                    validate_policy_action_for_environment(&unattended, action(owner)),
                    Err(PolicyDeploymentError::ApprovalRequiresRegisteredApprover {
                        approver: owner,
                    })
                );
                assert_eq!(
                    validate_policy_action_for_environment(&unattended, action(admin_a)),
                    Err(PolicyDeploymentError::ApprovalRequiresRegisteredApprover {
                        approver: admin_a,
                    })
                );
                let remote = unattended.with_registered_org_admin(org(1));
                assert_eq!(
                    validate_policy_action_for_environment(&remote, action(admin_a)),
                    Ok(())
                );
                assert_eq!(
                    validate_policy_action_for_environment(&remote, action(admin_b)),
                    Err(PolicyDeploymentError::ApprovalRequiresRegisteredApprover {
                        approver: admin_b,
                    })
                );
                for policy_action in [
                    PolicyAction::Allow,
                    PolicyAction::Deny,
                    PolicyAction::ReadOnly,
                    PolicyAction::TimeLimited {
                        expires_at: T0 + 100,
                    },
                ] {
                    assert_eq!(
                        validate_policy_action_for_environment(&unattended, policy_action),
                        Ok(())
                    );
                }
                let desktop = ApproverEnvironment::interactive_desktop();
                assert_eq!(
                    validate_policy_for_environment(
                        &desktop,
                        &[PolicyAction::Allow, action(host_user), action(owner)],
                    ),
                    Ok(())
                );
                assert_eq!(
                    validate_policy_for_environment(
                        &unattended,
                        &[PolicyAction::Allow, action(host_user)],
                    ),
                    Err(PolicyDeploymentError::ApprovalRequiresRegisteredApprover {
                        approver: host_user,
                    })
                );
            }),
        ),
        (
            "environment_machine_rejects_unavailable_approver",
            Box::new(|| {
                let mut machine = PendingMachine::new(ApproverEnvironment::unattended());
                machine.confirm();
                let host_user =
                    with_approver(standalone_spec(T0, peer(1), FAR, 1), Approver::HostUser);
                assert_eq!(
                    machine.request(rid(1), host_user, T0),
                    Err(PendingError::ApproverUnavailable {
                        approver: Approver::HostUser,
                    })
                );
                let admin_a = Approver::OrgAdmin { org_id: org(1) };
                let admin_spec = with_approver(standalone_spec(T0, peer(1), FAR, 1), admin_a);
                assert_eq!(
                    machine.request(rid(1), admin_spec.clone(), T0),
                    Err(PendingError::ApproverUnavailable { approver: admin_a })
                );
                let mut remote = PendingMachine::new(
                    ApproverEnvironment::unattended().with_registered_org_admin(org(1)),
                );
                remote.confirm();
                remote.request(rid(1), admin_spec, T0).unwrap();
                let admin_b = Approver::OrgAdmin { org_id: org(2) };
                let wrong = with_approver(standalone_spec(T0, peer(2), FAR, 2), admin_b);
                assert_eq!(
                    remote.request(rid(2), wrong, T0),
                    Err(PendingError::ApproverUnavailable { approver: admin_b })
                );
            }),
        ),
        (
            "environment_approver_matching",
            Box::new(|| {
                let desktop = ApproverEnvironment::interactive_desktop();
                assert!(desktop.allows_approver(Approver::HostUser));
                assert!(desktop.allows_approver(Approver::DeviceOwner));
                assert!(!desktop.allows_approver(Approver::OrgAdmin { org_id: org(1) }));
                let remote = desktop.with_registered_org_admin(org(1));
                assert!(remote.allows_approver(Approver::OrgAdmin { org_id: org(1) }));
                assert!(!remote.allows_approver(Approver::OrgAdmin { org_id: org(2) }));
                let unattended = ApproverEnvironment::unattended();
                assert!(!unattended.allows_approver(Approver::HostUser));
                assert!(!unattended.allows_approver(Approver::DeviceOwner));
                assert!(!unattended.allows_approver(Approver::OrgAdmin { org_id: org(1) }));
            }),
        ),
    ]
}

fn p7_cells() -> Vec<Cell> {
    vec![(
        "p7_confirm_required_before_creation",
        Box::new(|| {
            let mut machine = PendingMachine::new(ApproverEnvironment::interactive_desktop());
            assert_eq!(machine.phase(), HandshakePhase::BeforeConfirm);
            assert_eq!(
                machine.request(rid(1), envelope_spec(peer(1), FAR), T0),
                Err(PendingError::NotConfirmed)
            );
            let mut source = SequenceSource::new([rid(2)]);
            assert_eq!(
                machine.request_from_source(&mut source, envelope_spec(peer(1), FAR), T0),
                Err(PendingError::NotConfirmed)
            );
            assert_eq!(source.draws, 0);
            assert_eq!(machine.pending_count(), 0);
            machine.confirm();
            assert_eq!(machine.phase(), HandshakePhase::Confirmed);
            machine
                .request(rid(1), envelope_spec(peer(1), FAR), T0)
                .unwrap();
            assert_eq!(machine.pending_generation(rid(1)), Some(1));
        }),
    )]
}

fn refusal_cells() -> Vec<Cell> {
    vec![
        (
            "refusal_envelope_route",
            Box::new(|| {
                assert_eq!(
                    refusal_route(
                        RefusalModuleKind::Envelope,
                        ReasonCode::ApprovalDenied,
                        true,
                    ),
                    RefusalRoute::EnvelopeRefuse {
                        reason: ReasonCode::ApprovalDenied,
                    }
                );
                let mut machine = confirmed_machine();
                machine
                    .request(rid(1), envelope_spec(peer(1), FAR), T0)
                    .unwrap();
                let transition = applied(machine.deny(rid(1), T0 + 1));
                assert_eq!(
                    transition.refusal,
                    Some(RefusalRoute::EnvelopeRefuse {
                        reason: ReasonCode::ApprovalDenied,
                    })
                );
                let mut timeout_machine = confirmed_machine();
                timeout_machine
                    .request(rid(2), envelope_spec(peer(2), FAR), T0)
                    .unwrap();
                let transitions =
                    as_timed_out_events(timeout_machine.advance(T0 + APPROVAL_TIMEOUT_SECS));
                assert_eq!(
                    transitions[0].refusal,
                    Some(RefusalRoute::EnvelopeRefuse {
                        reason: ReasonCode::ApprovalDenied,
                    })
                );
            }),
        ),
        (
            "refusal_legacy_standalone_route",
            Box::new(|| {
                assert_eq!(
                    refusal_route(
                        RefusalModuleKind::LegacyVariant,
                        ReasonCode::ApprovalDenied,
                        true,
                    ),
                    RefusalRoute::ModuleRefusal {
                        reason: ReasonCode::ApprovalDenied,
                    }
                );
                assert_eq!(
                    refusal_route(
                        RefusalModuleKind::Standalone,
                        ReasonCode::ApprovalDenied,
                        true,
                    ),
                    RefusalRoute::ModuleRefusal {
                        reason: ReasonCode::ApprovalDenied,
                    }
                );
                let mut legacy_machine = confirmed_machine();
                legacy_machine
                    .request(rid(1), legacy_spec(peer(1), FAR), T0)
                    .unwrap();
                assert_eq!(
                    applied(legacy_machine.deny(rid(1), T0 + 1)).refusal,
                    Some(RefusalRoute::ModuleRefusal {
                        reason: ReasonCode::ApprovalDenied,
                    })
                );
                let mut standalone_machine = confirmed_machine();
                standalone_machine
                    .request(rid(2), standalone_spec(T0, peer(2), FAR, 1), T0)
                    .unwrap();
                assert_eq!(
                    applied(standalone_machine.deny(rid(2), T0 + 1)).refusal,
                    Some(RefusalRoute::ModuleRefusal {
                        reason: ReasonCode::ApprovalDenied,
                    })
                );
                let mut timeout_machine = confirmed_machine();
                timeout_machine
                    .request(rid(3), standalone_spec(T0, peer(3), FAR, 2), T0)
                    .unwrap();
                let transitions =
                    as_timed_out_events(timeout_machine.advance(T0 + APPROVAL_TIMEOUT_SECS));
                assert_eq!(
                    transitions[0].refusal,
                    Some(RefusalRoute::ModuleRefusal {
                        reason: ReasonCode::ApprovalDenied,
                    })
                );
            }),
        ),
        (
            "refusal_information_limited",
            Box::new(|| {
                assert_eq!(
                    refusal_route(RefusalModuleKind::Envelope, ReasonCode::PolicyDenied, false,),
                    RefusalRoute::EnvelopeRefuse {
                        reason: ReasonCode::TemporarilyUnavailable,
                    }
                );
                assert_eq!(
                    refusal_route(
                        RefusalModuleKind::LegacyVariant,
                        ReasonCode::PolicyDenied,
                        false,
                    ),
                    RefusalRoute::CoarseOnly
                );
                assert_eq!(
                    refusal_route(
                        RefusalModuleKind::Standalone,
                        ReasonCode::PolicyDenied,
                        false,
                    ),
                    RefusalRoute::CoarseOnly
                );
                assert_eq!(
                    refusal_route(RefusalModuleKind::Envelope, ReasonCode::PolicyDenied, true,),
                    RefusalRoute::EnvelopeRefuse {
                        reason: ReasonCode::PolicyDenied,
                    }
                );
                assert_eq!(
                    refusal_route(
                        RefusalModuleKind::LegacyVariant,
                        ReasonCode::PolicyDenied,
                        true,
                    ),
                    RefusalRoute::ModuleRefusal {
                        reason: ReasonCode::PolicyDenied,
                    }
                );
                assert_eq!(RefusalRoute::CoarseOnly.reason(), None);
                assert_eq!(
                    RefusalRoute::EnvelopeRefuse {
                        reason: ReasonCode::PolicyDenied,
                    }
                    .reason(),
                    Some(ReasonCode::PolicyDenied)
                );
                assert_eq!(
                    RefusalRoute::ModuleRefusal {
                        reason: ReasonCode::PolicyDenied,
                    }
                    .reason(),
                    Some(ReasonCode::PolicyDenied)
                );
            }),
        ),
        (
            "refusal_cancel_superseded_no_parallel",
            Box::new(|| {
                let mut machine = confirmed_machine();
                let waiting = machine
                    .request(rid(1), envelope_spec(peer(1), FAR), T0)
                    .unwrap();
                assert_eq!(waiting.refusal, None);
                let canceled = applied(machine.cancel(rid(1), T0 + 1));
                assert_eq!(canceled.refusal, None);
                assert_eq!(canceled.reason, Some(ReasonCode::ApprovalDenied));

                let mut rerequest_machine = confirmed_machine();
                rerequest_machine
                    .request(rid(2), envelope_spec(peer(2), FAR), T0)
                    .unwrap();
                match rerequest_machine
                    .rerequest(rid(2), rid(3), envelope_spec(peer(2), FAR), T0 + 1)
                    .unwrap()
                {
                    ReRequestOutcome::Replaced {
                        superseded,
                        created,
                    } => {
                        assert_eq!(superseded.refusal, None);
                        assert_eq!(superseded.reason, Some(ReasonCode::ApprovalDenied));
                        assert_eq!(superseded.notice.state, NoticeState::Denied);
                        assert_eq!(created.refusal, None);
                        assert_eq!(created.reason, None);
                        assert_eq!(created.notice.state, NoticeState::Waiting);
                    }
                    other => panic!("expected Replaced, got {other:?}"),
                }

                let mut approve_machine = confirmed_machine();
                approve_machine
                    .request(rid(4), envelope_spec(peer(3), FAR), T0)
                    .unwrap();
                let approved = applied(approve_machine.approve(rid(4), T0 + 1));
                assert_eq!(approved.refusal, None);
                assert_eq!(approved.reason, None);
            }),
        ),
    ]
}

fn pending_table() -> Vec<Cell> {
    let mut cells = Vec::new();
    cells.extend(lifecycle_cells());
    cells.extend(request_id_cells());
    cells.extend(generation_notice_cells());
    cells.extend(limit_cells());
    cells.extend(environment_cells());
    cells.extend(p7_cells());
    cells.extend(refusal_cells());
    cells
}

#[test]
fn pending_denominator_47_cells_all_pass() {
    let cells = pending_table();
    assert_eq!(cells.len(), 47);
    assert_eq!(
        cells
            .iter()
            .filter(|(name, _)| name.starts_with("transition_"))
            .count(),
        23
    );
    assert_eq!(
        cells
            .iter()
            .filter(|(name, _)| name.starts_with("request_id_"))
            .count(),
        4
    );
    assert_eq!(
        cells
            .iter()
            .filter(|(name, _)| name.starts_with("notice_"))
            .count(),
        6
    );
    assert_eq!(
        cells
            .iter()
            .filter(|(name, _)| name.starts_with("generation_"))
            .count(),
        1
    );
    assert_eq!(
        cells
            .iter()
            .filter(|(name, _)| name.starts_with("limit_"))
            .count(),
        5
    );
    assert_eq!(
        cells
            .iter()
            .filter(|(name, _)| name.starts_with("environment_"))
            .count(),
        3
    );
    assert_eq!(
        cells
            .iter()
            .filter(|(name, _)| name.starts_with("p7_"))
            .count(),
        1
    );
    assert_eq!(
        cells
            .iter()
            .filter(|(name, _)| name.starts_with("refusal_"))
            .count(),
        4
    );

    let mut failed = Vec::new();
    for (name, check) in cells {
        let outcome = catch_unwind(AssertUnwindSafe(check));
        if outcome.is_err() {
            failed.push(name);
        }
    }
    assert!(failed.is_empty(), "failed cells: {failed:?}");
}
