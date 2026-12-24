//! M0-15: synthetic envelope flows, queue isolation, drop policies, state
//! machine and wire negotiation.

mod common;

use airhand_link::envelope::{
    AcceptConstraints, DiscardReason, DropPolicy, EnqueueOutcome, EnqueueReject, EnvelopeEndpoint,
    EnvelopeError, EnvelopeLane, EnvelopeSide, FrameOutcome, ModuleProtocol, NegotiationError,
    PeerQueues, SafetyKind, SendOutcome, SubsessionState, TickEvent, negotiate_wire,
};
use airhand_proto::envelope::EnvelopeKind;

use common::*;

#[test]
fn synthetic_three_modules_match_appendix_g_protocol_table() {
    let protocols = synthetic_protocols();
    assert_eq!(protocols.len(), 3);
    for protocol in &protocols {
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
        assert!(protocol.validate_envelope_numbers().is_ok());
    }
    assert_eq!(synthetic_protocol(EXT_NEVER).drop_policy, DropPolicy::Never);
    assert_eq!(synthetic_protocol(EXT_NEVER).coalesce_key, None);
    assert_eq!(
        synthetic_protocol(EXT_DROP).drop_policy,
        DropPolicy::DropOldest
    );
    assert_eq!(synthetic_protocol(EXT_DROP).coalesce_key, None);
    assert_eq!(
        synthetic_protocol(EXT_COALESCE).drop_policy,
        DropPolicy::CoalesceLatest
    );
    assert_eq!(
        synthetic_protocol(EXT_COALESCE).coalesce_key.as_deref(),
        Some(SYNTHETIC_COALESCE_KEY)
    );

    let control = control_only_protocols();
    assert_eq!(control[0].extension_id, EXT_OPS_WALL);
    assert_eq!(control[0].lanes, vec![EnvelopeLane::Control]);
    assert_eq!(control[0].max_frame_bytes, 65_536);
    assert_eq!(control[0].queue_bytes, 262_144);
    assert_eq!(control[0].drop_policy, DropPolicy::Never);
    assert_eq!(control[0].max_subsessions, 1);
    assert_eq!(control[1].extension_id, EXT_OPS_POWER);
    assert_eq!(control[1].queue_bytes, 65_536);
    for protocol in &control {
        assert!(protocol.validate_envelope_numbers().is_ok());
    }
}

#[test]
fn open_accept_data_close_roundtrip_all_three_synthetic_modules() {
    for ext in [EXT_NEVER, EXT_DROP, EXT_COALESCE] {
        let mut host = endpoint(EnvelopeSide::Host);
        let mut ctrl = endpoint(EnvelopeSide::Controller);
        let protocols = all_protocols();
        let module = protocols
            .iter()
            .find(|protocol| protocol.extension_id == ext)
            .unwrap();

        let sent = ctrl.send_open(ext, &empty_params()).unwrap();
        assert_eq!(sent.subsession_id, 1, "controller-opened ids are odd");
        let open_frame = ctrl.pop_outbound().expect("open queued");
        assert_eq!(open_frame.header.as_ref().unwrap().kind, EnvelopeKind::Open);
        let opened = host.receive_cbor(&open_frame.payload);
        assert_eq!(opened.outcome, FrameOutcome::Opened { subsession_id: 1 });
        assert_eq!(host.subsession_state(1), Some(SubsessionState::Opening));

        let accept = host
            .send_accept(1, AcceptConstraints::for_module(module))
            .unwrap();
        assert_eq!(accept.wire_version, 1);
        let accept_frame = host.pop_outbound().expect("accept queued");
        let accepted = ctrl.receive_cbor(&accept_frame.payload);
        assert_eq!(
            accepted.outcome,
            FrameOutcome::Accepted {
                subsession_id: 1,
                selected_wire: 1,
                delivered_held: 0,
                discarded_held: 0,
            }
        );
        assert_eq!(ctrl.subsession_state(1), Some(SubsessionState::Active));
        assert_eq!(host.subsession_state(1), Some(SubsessionState::Active));

        let queued = ctrl
            .send_data(1, Some(vec![1, 2, 3]), None)
            .expect("controller data queued");
        assert!(matches!(queued, SendOutcome::Queued { .. }));
        let data_frame = ctrl.pop_outbound().expect("data queued");
        assert_eq!(data_frame.lane, EnvelopeLane::Bulk);
        let delivered = host.receive_cbor(&data_frame.payload);
        assert_eq!(
            delivered.outcome,
            FrameOutcome::DataDelivered { subsession_id: 1 }
        );

        let queued = host
            .send_data(1, Some(vec![4, 5]), None)
            .expect("host data queued");
        assert!(matches!(queued, SendOutcome::Queued { .. }));
        let data_frame = host.pop_outbound().expect("host data queued");
        let delivered = ctrl.receive_cbor(&data_frame.payload);
        assert_eq!(
            delivered.outcome,
            FrameOutcome::DataDelivered { subsession_id: 1 }
        );

        let close = host.send_close(1, Some("temporarily_unavailable")).unwrap();
        assert_eq!(close.kind, EnvelopeKind::Close);
        let close_frame = host.pop_outbound().expect("close queued");
        assert_eq!(
            ctrl.receive_cbor(&close_frame.payload).outcome,
            FrameOutcome::Closed {
                subsession_id: 1,
                reason: Some(14),
            }
        );
        assert_eq!(ctrl.subsession_state(1), Some(SubsessionState::Closed));
        assert_eq!(host.subsession_state(1), Some(SubsessionState::Closed));
    }
}

#[test]
fn open_refuse_all_three_synthetic_modules() {
    for ext in [EXT_NEVER, EXT_DROP, EXT_COALESCE] {
        let mut host = endpoint(EnvelopeSide::Host);
        let mut ctrl = endpoint(EnvelopeSide::Controller);
        let sent = ctrl.send_open(ext, &empty_params()).unwrap();
        let open_frame = ctrl.pop_outbound().unwrap();
        assert!(matches!(
            host.receive_cbor(&open_frame.payload).outcome,
            FrameOutcome::Opened { .. }
        ));
        let refusal = host.send_refuse(sent.subsession_id, 4).unwrap();
        assert_eq!(refusal.kind, EnvelopeKind::Refuse);
        assert_eq!(refusal.refuse_reason, Some(4));
        let refuse_frame = host.pop_outbound().unwrap();
        assert_eq!(
            ctrl.receive_cbor(&refuse_frame.payload).outcome,
            FrameOutcome::Refused {
                subsession_id: sent.subsession_id,
                reason: 4,
            }
        );
        assert_eq!(
            ctrl.subsession_state(sent.subsession_id),
            Some(SubsessionState::Closed)
        );
    }
}

#[test]
fn close_before_accept_and_active_refuse_paths() {
    // Close received before Accept terminates the responder side.
    let mut host = endpoint(EnvelopeSide::Host);
    let mut ctrl = endpoint(EnvelopeSide::Controller);
    let sent = ctrl.send_open(EXT_NEVER, &empty_params()).unwrap();
    let open_frame = ctrl.pop_outbound().unwrap();
    assert!(matches!(
        host.receive_cbor(&open_frame.payload).outcome,
        FrameOutcome::Opened { .. }
    ));
    let close = host
        .send_close(sent.subsession_id, Some("temporarily_unavailable"))
        .unwrap();
    assert_eq!(close.kind, EnvelopeKind::Close);
    let close_frame = host.pop_outbound().unwrap();
    assert_eq!(
        ctrl.receive_cbor(&close_frame.payload).outcome,
        FrameOutcome::Closed {
            subsession_id: sent.subsession_id,
            reason: Some(14),
        }
    );

    // Active Refuse sends Close and closes the subsession.
    let mut host = endpoint(EnvelopeSide::Host);
    let mut ctrl = endpoint(EnvelopeSide::Controller);
    let sent = ctrl.send_open(EXT_NEVER, &empty_params()).unwrap();
    let open_frame = ctrl.pop_outbound().unwrap();
    host.receive_cbor(&open_frame.payload);
    let module = host.module(EXT_NEVER).unwrap().clone();
    host.send_accept(sent.subsession_id, AcceptConstraints::for_module(&module))
        .unwrap();
    let accept_frame = host.pop_outbound().unwrap();
    assert!(matches!(
        ctrl.receive_cbor(&accept_frame.payload).outcome,
        FrameOutcome::Accepted { .. }
    ));
    let active_refuse = refuse_header(EXT_NEVER, sent.subsession_id, 1, 1, 4);
    assert_eq!(
        host.receive_cbor(&incoming(EnvelopeSide::Host, &active_refuse))
            .outcome,
        FrameOutcome::ActiveRefuseClosed {
            subsession_id: sent.subsession_id,
            reason: 4,
        }
    );
    let close_frame = host.pop_outbound().expect("active refuse queues Close");
    assert_eq!(
        close_frame.header.as_ref().unwrap().kind,
        EnvelopeKind::Close
    );
    assert!(close_frame.is_priority());
    assert_eq!(
        ctrl.receive_cbor(&close_frame.payload).outcome,
        FrameOutcome::Closed {
            subsession_id: sent.subsession_id,
            reason: Some(4),
        }
    );
}

#[test]
fn pre_accept_data_is_held_and_flushed_on_accept() {
    let mut host = endpoint(EnvelopeSide::Host);
    let mut ctrl = endpoint(EnvelopeSide::Controller);
    let sent = ctrl.send_open(EXT_NEVER, &empty_params()).unwrap();
    let open_frame = ctrl.pop_outbound().unwrap();
    assert!(matches!(
        host.receive_cbor(&open_frame.payload).outcome,
        FrameOutcome::Opened { .. }
    ));

    // Responder may send Data before Accept; the opener holds it.
    host.send_data(sent.subsession_id, Some(vec![7, 8, 9]), None)
        .unwrap();
    let data_frame = host.pop_outbound().unwrap();
    let held = ctrl.receive_cbor(&data_frame.payload);
    assert_eq!(
        held.outcome,
        FrameOutcome::DataHeld {
            subsession_id: sent.subsession_id,
            held_frames: 1,
        }
    );
    assert_eq!(ctrl.held_frames(sent.subsession_id), 1);

    let module = host.module(EXT_NEVER).unwrap().clone();
    host.send_accept(sent.subsession_id, AcceptConstraints::for_module(&module))
        .unwrap();
    let accept_frame = host.pop_outbound().unwrap();
    let accepted = ctrl.receive_cbor(&accept_frame.payload);
    assert_eq!(
        accepted.outcome,
        FrameOutcome::Accepted {
            subsession_id: sent.subsession_id,
            selected_wire: 1,
            delivered_held: 1,
            discarded_held: 0,
        }
    );
    assert_eq!(ctrl.held_frames(sent.subsession_id), 0);

    // Opener-sent Data before Accept is a violation and is discarded, not held.
    let mut host = endpoint(EnvelopeSide::Host);
    let mut ctrl = endpoint(EnvelopeSide::Controller);
    let sent = ctrl.send_open(EXT_NEVER, &empty_params()).unwrap();
    let open_frame = ctrl.pop_outbound().unwrap();
    host.receive_cbor(&open_frame.payload);
    let bad = data_header(EXT_NEVER, sent.subsession_id, 1, 1, Some(vec![1]));
    let outcome = host.receive_cbor(&incoming(EnvelopeSide::Host, &bad));
    assert_eq!(
        outcome.outcome,
        FrameOutcome::Discarded(DiscardReason::OpenerPreAcceptDataViolation)
    );

    // Unknown subsession Data is discarded.
    let unknown = data_header(EXT_NEVER, 99, 1, 1, Some(vec![1]));
    assert_eq!(
        host.receive_cbor(&incoming(EnvelopeSide::Host, &unknown))
            .outcome,
        FrameOutcome::Discarded(DiscardReason::UnknownSubsession)
    );
}

#[test]
fn pre_accept_hold_limits_and_expiry() {
    // Never module: 17th held frame triggers Close promotion.
    let mut ctrl = controller_endpoint(all_protocols());
    ctrl.send_open(EXT_NEVER, &empty_params()).unwrap();
    ctrl.drain_outbound();
    for i in 0..16 {
        let data = data_header(EXT_NEVER, 1, 1, 1, Some(vec![i as u8]));
        assert!(matches!(
            ctrl.receive_cbor(&incoming(EnvelopeSide::Controller, &data)).outcome,
            FrameOutcome::DataHeld { held_frames, .. } if held_frames == i + 1
        ));
    }
    let overflow = data_header(EXT_NEVER, 1, 1, 1, Some(vec![17]));
    assert_eq!(
        ctrl.receive_cbor(&incoming(EnvelopeSide::Controller, &overflow))
            .outcome,
        FrameOutcome::HoldOverflowClosed {
            subsession_id: 1,
            reason: 14,
        }
    );
    let close = ctrl.pop_outbound().expect("hold overflow queues Close");
    assert_eq!(close.header.as_ref().unwrap().kind, EnvelopeKind::Close);

    // DropOldest module: overflow evicts oldest held data and expiry drops held data only.
    let mut ctrl = controller_endpoint(all_protocols());
    ctrl.send_open(EXT_DROP, &empty_params()).unwrap();
    ctrl.drain_outbound();
    for i in 0..17 {
        let data = data_header(EXT_DROP, 1, 1, 1, Some(vec![i as u8]));
        let outcome = ctrl
            .receive_cbor(&incoming(EnvelopeSide::Controller, &data))
            .outcome;
        match i {
            0..=15 => assert!(matches!(outcome, FrameOutcome::DataHeld { .. })),
            16 => assert_eq!(
                outcome,
                FrameOutcome::DataHeld {
                    subsession_id: 1,
                    held_frames: 16,
                }
            ),
            _ => unreachable!(),
        }
    }
    assert_eq!(ctrl.held_frames(1), 16);
    ctrl.set_time_ms(5_000);
    let events = ctrl.tick();
    assert!(events.contains(&TickEvent::HoldExpired {
        subsession_id: 1,
        dropped: 16,
    }));
    assert_eq!(ctrl.held_frames(1), 0);
    assert_eq!(ctrl.subsession_state(1), Some(SubsessionState::Opening));

    // Never module hold expiry promotes Close and terminates.
    let mut ctrl = controller_endpoint(all_protocols());
    ctrl.send_open(EXT_NEVER, &empty_params()).unwrap();
    ctrl.drain_outbound();
    let data = data_header(EXT_NEVER, 1, 1, 1, Some(vec![1]));
    ctrl.receive_cbor(&incoming(EnvelopeSide::Controller, &data));
    ctrl.set_time_ms(5_000);
    let events = ctrl.tick();
    assert!(events.contains(&TickEvent::HoldExpiredClosed {
        subsession_id: 1,
        reason: 14,
    }));
    assert_eq!(ctrl.subsession_state(1), Some(SubsessionState::Closed));
    assert_eq!(
        ctrl.pop_outbound().unwrap().header.unwrap().kind,
        EnvelopeKind::Close
    );
}

#[test]
fn open_timeout_and_pending_pause() {
    let mut host = host_endpoint(all_protocols());
    let open = open_header(EXT_NEVER, 1, 1, 1);
    assert!(matches!(
        host.receive_cbor(&incoming(EnvelopeSide::Host, &open))
            .outcome,
        FrameOutcome::Opened { .. }
    ));
    host.set_time_ms(10_000);
    let events = host.tick();
    assert!(events.contains(&TickEvent::OpenTimeout {
        subsession_id: 1,
        reason: 8,
    }));
    assert_eq!(host.subsession_state(1), Some(SubsessionState::Closed));
    assert!(host.drain_outbound().is_empty());

    let mut host = host_endpoint(all_protocols());
    let open = open_header(EXT_NEVER, 1, 1, 1);
    host.receive_cbor(&incoming(EnvelopeSide::Host, &open));
    host.enter_pending(1).unwrap();
    host.set_time_ms(15_000);
    assert!(host.tick().is_empty(), "Pending pauses the open timeout");
    assert_eq!(host.subsession_state(1), Some(SubsessionState::Pending));
    let module = host.module(EXT_NEVER).unwrap().clone();
    let accept = host
        .approve_pending(1, AcceptConstraints::for_module(&module))
        .unwrap();
    assert_eq!(accept.kind, EnvelopeKind::Accept);
    assert_eq!(host.subsession_state(1), Some(SubsessionState::Active));

    let mut host = host_endpoint(all_protocols());
    let open = open_header(EXT_NEVER, 1, 1, 1);
    host.receive_cbor(&incoming(EnvelopeSide::Host, &open));
    host.enter_pending(1).unwrap();
    let refusal = host.deny_pending(1, 5).unwrap();
    assert_eq!(refusal.refuse_reason, Some(5));
    assert_eq!(host.subsession_state(1), Some(SubsessionState::Closed));
}

#[test]
fn drop_policy_three_synthetic_modules() {
    // Never: full queue refuses new open and closes Active Data overflow.
    let mut queues = PeerQueues::new(synthetic_protocols());
    let cap = synthetic_protocol(EXT_NEVER).queue_bytes as usize;
    let filler = sized_frame(
        EnvelopeSide::Controller,
        data_header(EXT_NEVER, 1, 1, 1, None),
        cap,
    );
    assert_eq!(queues.enqueue_module(filler), EnqueueOutcome::Enqueued);
    let open = frame(EnvelopeSide::Controller, open_header(EXT_NEVER, 1, 3, 1));
    assert_eq!(
        queues.enqueue_module(open),
        EnqueueOutcome::RefuseRequired { reason: 14 }
    );
    let data = frame(
        EnvelopeSide::Controller,
        data_header(EXT_NEVER, 1, 1, 1, Some(vec![1])),
    );
    assert_eq!(
        queues.enqueue_module(data),
        EnqueueOutcome::CloseRequired { reason: 14 }
    );

    // CoalesceLatest: no target drops new; matching key replaces queued frame.
    let mut queues = PeerQueues::new(synthetic_protocols());
    let cap = synthetic_protocol(EXT_COALESCE).queue_bytes as usize;
    let filler = sized_frame(
        EnvelopeSide::Controller,
        data_header(EXT_COALESCE, 1, 1, 1, None),
        cap,
    );
    assert_eq!(queues.enqueue_module(filler), EnqueueOutcome::Enqueued);
    let mut data = sized_frame(
        EnvelopeSide::Controller,
        data_header(EXT_COALESCE, 3, 1, 1, Some(vec![1])),
        100,
    );
    data.coalesce_key = Some(SYNTHETIC_COALESCE_KEY.to_owned());
    assert_eq!(
        queues.enqueue_module(data),
        EnqueueOutcome::DroppedNew(EnqueueReject::CoalesceNoTarget)
    );

    let mut queues = PeerQueues::new(synthetic_protocols());
    let mut old = sized_frame(
        EnvelopeSide::Controller,
        data_header(EXT_COALESCE, 3, 1, 1, Some(vec![1])),
        600_000,
    );
    old.coalesce_key = Some(SYNTHETIC_COALESCE_KEY.to_owned());
    assert_eq!(queues.enqueue_module(old), EnqueueOutcome::Enqueued);
    let control = sized_frame(
        EnvelopeSide::Controller,
        data_header(EXT_COALESCE, 5, 1, 1, Some(vec![0x66])),
        cap - 600_000,
    );
    assert_eq!(queues.enqueue_module(control), EnqueueOutcome::Enqueued);
    let mut latest = sized_frame(
        EnvelopeSide::Controller,
        data_header(EXT_COALESCE, 3, 1, 1, Some(vec![9])),
        100_000,
    );
    latest.coalesce_key = Some(SYNTHETIC_COALESCE_KEY.to_owned());
    assert_eq!(
        queues.enqueue_module(latest),
        EnqueueOutcome::Coalesced { dropped_oldest: 0 }
    );
    assert_eq!(queues.queued_bulk_frames(EXT_COALESCE), 2);
    assert_eq!(queues.module_bytes(EXT_COALESCE), cap - 500_000);
    let mut payloads = Vec::new();
    while let Some(frame) = queues.next() {
        if let Some(header) = frame.header {
            if header.kind == EnvelopeKind::Data {
                payloads.push(header.payload);
            }
        }
    }
    assert_eq!(payloads[0], Some(vec![9]));

    // DropOldest: evicts the oldest bulk Data frame and keeps control frames.
    let mut queues = PeerQueues::new(synthetic_protocols());
    let cap = synthetic_protocol(EXT_DROP).queue_bytes as usize;
    let mut remaining = 400_000usize;
    let mut control_id = 1u32;
    while remaining > 0 {
        let chunk = remaining.min(65_536);
        let control = sized_frame(
            EnvelopeSide::Controller,
            open_header(EXT_DROP, 1, control_id, 1),
            chunk,
        );
        assert_eq!(queues.enqueue_module(control), EnqueueOutcome::Enqueued);
        remaining -= chunk;
        control_id += 2;
    }
    let old1 = sized_frame(
        EnvelopeSide::Controller,
        data_header(EXT_DROP, 3, 1, 1, Some(vec![1])),
        400_000,
    );
    let old2 = sized_frame(
        EnvelopeSide::Controller,
        data_header(EXT_DROP, 5, 1, 1, Some(vec![2])),
        cap - 800_000,
    );
    assert_eq!(queues.enqueue_module(old1), EnqueueOutcome::Enqueued);
    assert_eq!(queues.enqueue_module(old2), EnqueueOutcome::Enqueued);
    let newest = sized_frame(
        EnvelopeSide::Controller,
        data_header(EXT_DROP, 7, 1, 1, Some(vec![3])),
        100_000,
    );
    assert_eq!(
        queues.enqueue_module(newest),
        EnqueueOutcome::DroppedOldest { count: 1 }
    );
    assert_eq!(queues.queued_control_frames(EXT_DROP), 7);
    let mut subsessions = Vec::new();
    while let Some(frame) = queues.next() {
        if let Some(header) = frame.header {
            if header.kind == EnvelopeKind::Data {
                subsessions.push(header.subsession_id);
            }
        }
    }
    assert_eq!(subsessions, vec![5, 7]);
}

#[test]
fn queue_isolation_priority_fairness_and_starvation() {
    // Single module with both lanes: bulk leaves within the fifth module frame.
    let mut queues = PeerQueues::new(synthetic_protocols());
    for id in 0..6u32 {
        let h = frame(
            EnvelopeSide::Controller,
            open_header(EXT_NEVER, 1, 1 + id * 2, 1),
        );
        queues.enqueue_module(h);
    }
    for id in 0..2u32 {
        let h = frame(
            EnvelopeSide::Controller,
            data_header(EXT_NEVER, 3 + id * 2, 1, 1, Some(vec![id as u8])),
        );
        queues.enqueue_module(h);
    }
    let mut lanes = Vec::new();
    for _ in 0..5 {
        lanes.push(queues.next().unwrap().lane);
    }
    assert_eq!(
        lanes,
        vec![
            EnvelopeLane::Control,
            EnvelopeLane::Control,
            EnvelopeLane::Control,
            EnvelopeLane::Control,
            EnvelopeLane::Bulk,
        ]
    );

    // Two modules with control queued alternate round-robin.
    let mut queues = PeerQueues::new(synthetic_protocols());
    for id in 0..4u32 {
        let a = frame(
            EnvelopeSide::Controller,
            open_header(EXT_NEVER, 1, 1 + id * 2, 1),
        );
        let b = frame(
            EnvelopeSide::Controller,
            open_header(EXT_DROP, 1, 1 + id * 2, 1),
        );
        queues.enqueue_module(a);
        queues.enqueue_module(b);
    }
    let mut order = Vec::new();
    for _ in 0..8 {
        order.push(queues.next().unwrap().extension_id.unwrap());
    }
    for pair in order.windows(2) {
        assert_ne!(pair[0], pair[1], "round-robin must alternate: {order:?}");
    }
    assert_eq!(order[0], EXT_NEVER);
    assert_eq!(order[1], EXT_DROP);

    // Four safety frames may pass, then a module frame is guaranteed as the fifth.
    let mut queues = PeerQueues::new(synthetic_protocols());
    for id in 0..4u32 {
        let h = frame(
            EnvelopeSide::Controller,
            open_header(EXT_NEVER, 1, 1 + id * 2, 1),
        );
        queues.enqueue_module(h);
    }
    for i in 0..6u8 {
        queues.enqueue_safety(EnvelopeLane::Control, SafetyKind::Bye, vec![i]);
    }
    let first_five: Vec<_> = (0..5).map(|_| queues.next().unwrap()).collect();
    for (i, frame) in first_five.iter().take(4).enumerate() {
        assert_eq!(frame.safety, Some(SafetyKind::Bye));
        assert_eq!(frame.payload, vec![i as u8], "safety FIFO order");
    }
    assert!(
        first_five[4].safety.is_none(),
        "fifth frame is a module frame"
    );
    let sixth = queues.next().unwrap();
    assert_eq!(sixth.safety, Some(SafetyKind::Bye));
    assert_eq!(sixth.payload, vec![4]);

    // Safety preempts queued module frames; an already-returned in-flight frame is untouched.
    let control_only = control_only_protocols();
    let mut queues = PeerQueues::new(control_only.clone());
    let wall = &control_only[0];
    let cap = wall.queue_bytes as usize;
    let max = wall.max_frame_bytes as usize;
    for id in 0..4u32 {
        let h = sized_frame(
            EnvelopeSide::Host,
            open_header(EXT_OPS_WALL, 1, 1 + id * 2, 1),
            max,
        );
        assert_eq!(queues.enqueue_module(h), EnqueueOutcome::Enqueued);
    }
    assert_eq!(queues.module_bytes(EXT_OPS_WALL), cap);
    let inflight = queues.next().unwrap();
    assert_eq!(inflight.header.as_ref().unwrap().subsession_id, 1);
    queues.enqueue_safety(EnvelopeLane::Control, SafetyKind::EmergencyStop, vec![0xee]);
    let next = queues.next().unwrap();
    assert_eq!(
        next.safety,
        Some(SafetyKind::EmergencyStop),
        "safety preempts queued module frames after the in-flight frame"
    );
    let remaining: Vec<_> = (0..3).map(|_| queues.next().unwrap()).collect();
    assert!(
        remaining
            .iter()
            .all(|frame| frame.header.as_ref().unwrap().subsession_id != 1)
    );

    // Close uses the priority slot and bypasses a full queue.
    queues.enqueue_close(
        EnvelopeSide::Host,
        close_header(EXT_OPS_WALL, 3, 1, 1, None),
    );
    let close = queues.next().unwrap();
    assert_eq!(close.header.as_ref().unwrap().kind, EnvelopeKind::Close);
    assert!(close.is_priority());

    // One peer's full queue does not block another peer.
    let mut peer_a = PeerQueues::new(control_only.clone());
    let mut peer_b = PeerQueues::new(control_only);
    for id in 0..4u32 {
        let a_frame = sized_frame(
            EnvelopeSide::Host,
            open_header(EXT_OPS_WALL, 1, 1 + id * 2, 1),
            65_536,
        );
        assert_eq!(peer_a.enqueue_module(a_frame), EnqueueOutcome::Enqueued);
    }
    let b_frame = frame(EnvelopeSide::Host, open_header(EXT_OPS_WALL, 1, 1, 1));
    assert_eq!(peer_b.enqueue_module(b_frame), EnqueueOutcome::Enqueued);
    assert!(peer_b.next().is_some());
}

#[test]
fn control_only_module_queue_full_and_data_discard() {
    // Control-only modules reject Data at the kind/module lane check.
    let mut host = host_endpoint(all_protocols());
    let open = open_header(EXT_OPS_WALL, 1, 1, 1);
    assert!(matches!(
        host.receive_cbor(&incoming(EnvelopeSide::Host, &open))
            .outcome,
        FrameOutcome::Opened { .. }
    ));
    let module = host.module(EXT_OPS_WALL).unwrap().clone();
    host.send_accept(1, AcceptConstraints::for_module(&module))
        .unwrap();
    host.drain_outbound();
    let data = data_header(EXT_OPS_WALL, 1, 1, 1, Some(vec![1]));
    assert_eq!(
        host.receive_cbor(&incoming(EnvelopeSide::Host, &data))
            .outcome,
        FrameOutcome::Discarded(DiscardReason::DataOnControlOnlyModule)
    );

    // Full control-only queue refuses a new Open with temporarily_unavailable.
    let mut host = host_endpoint(all_protocols());
    let cap = host.module(EXT_OPS_WALL).unwrap().queue_bytes as usize;
    let max = host.module(EXT_OPS_WALL).unwrap().max_frame_bytes as usize;
    for id in 0..4u32 {
        let frame = sized_frame(
            EnvelopeSide::Host,
            open_header(EXT_OPS_WALL, 1, 1 + id * 2, 1),
            max,
        );
        assert_eq!(
            host.queues_mut().enqueue_module(frame),
            EnqueueOutcome::Enqueued
        );
    }
    assert_eq!(host.queues().module_bytes(EXT_OPS_WALL), cap);
    let open = open_header(EXT_OPS_WALL, 1, 1, 1);
    let rejected = host.receive_cbor(&incoming(EnvelopeSide::Host, &open));
    assert!(matches!(
        rejected.outcome,
        FrameOutcome::OpenRejected { reason: 14, .. }
    ));
    assert_eq!(host.live_subsessions(EXT_OPS_WALL), 0);
    let refusal = host.drain_outbound();
    assert!(refusal.iter().any(|frame| {
        frame.header.as_ref().is_some_and(|header| {
            header.kind == EnvelopeKind::Refuse && header.refuse_reason == Some(14)
        })
    }));

    // Close bypasses the full queue on the priority slot.
    let mut host = host_endpoint(all_protocols());
    let open = open_header(EXT_OPS_WALL, 1, 1, 1);
    host.receive_cbor(&incoming(EnvelopeSide::Host, &open));
    let module = host.module(EXT_OPS_WALL).unwrap().clone();
    host.send_accept(1, AcceptConstraints::for_module(&module))
        .unwrap();
    host.drain_outbound();
    for id in 0..4u32 {
        let frame = sized_frame(
            EnvelopeSide::Host,
            open_header(EXT_OPS_WALL, 1, 3 + id * 2, 1),
            max,
        );
        assert_eq!(
            host.queues_mut().enqueue_module(frame),
            EnqueueOutcome::Enqueued
        );
    }
    host.send_close(1, None).unwrap();
    let first = host.pop_outbound().unwrap();
    assert_eq!(first.header.as_ref().unwrap().kind, EnvelopeKind::Close);
    assert!(first.is_priority());
}

#[test]
fn wire_security_floor_negotiation_and_advertised_min() {
    let base = synthetic_protocol(EXT_NEVER);
    let extended = base.clone().with_wire(1, 3, 2);
    assert_eq!(extended.advertised_wire_min(), 2);
    assert_eq!(negotiate_wire(&extended, Some(range(1, 3))), Ok(3));
    assert_eq!(negotiate_wire(&extended, Some(range(2, 2))), Ok(2));
    assert_eq!(negotiate_wire(&extended, Some(range(3, 4))), Ok(3));
    assert_eq!(
        negotiate_wire(&extended, Some(range(1, 1))),
        Err(NegotiationError::FloorUnsupported)
    );
    let invalid_floor = base.clone().with_wire(1, 2, 3);
    assert_eq!(
        negotiate_wire(&invalid_floor, Some(range(1, 2))),
        Err(NegotiationError::FloorUnsupported)
    );
    assert_eq!(
        negotiate_wire(&base, Some(range(3, 4))),
        Err(NegotiationError::NoIntersection)
    );
    assert_eq!(
        negotiate_wire(&base, Some(range(0, 1))),
        Err(NegotiationError::InvalidAdvertisement)
    );
    assert_eq!(
        negotiate_wire(&base, Some(range(2, 1))),
        Err(NegotiationError::InvalidAdvertisement)
    );
    assert_eq!(
        negotiate_wire(&base, None),
        Err(NegotiationError::UnknownModule)
    );

    // Responder refuses with peer_unsupported (8) when the local floor cannot be met.
    let host_protocol = base.clone().with_wire(1, 2, 2);
    let mut host = EnvelopeEndpoint::new(EnvelopeSide::Host, vec![host_protocol.clone()]);
    let mut ctrl = endpoint(EnvelopeSide::Controller);
    host.set_peer_advertised(EXT_NEVER, range(1, 1));
    ctrl.set_peer_advertised(EXT_NEVER, range(1, 2));
    let sent = ctrl.send_open(EXT_NEVER, &empty_params()).unwrap();
    let open = ctrl.pop_outbound().unwrap();
    assert!(matches!(
        host.receive_cbor(&open.payload).outcome,
        FrameOutcome::Opened { .. }
    ));
    assert_eq!(
        host.send_accept(
            sent.subsession_id,
            AcceptConstraints::for_module(&host_protocol)
        ),
        Err(EnvelopeError::Negotiation(
            NegotiationError::FloorUnsupported
        ))
    );
    let refusal = host.drain_outbound();
    assert!(refusal.iter().any(|frame| {
        frame.header.as_ref().is_some_and(|header| {
            header.kind == EnvelopeKind::Refuse && header.refuse_reason == Some(8)
        })
    }));
    assert_eq!(
        host.subsession_state(sent.subsession_id),
        Some(SubsessionState::Closed)
    );

    // Successful negotiation selects the highest intersection version.
    let ctrl_protocol = base.clone().with_wire(2, 3, 2);
    let host_protocol = base.with_wire(2, 2, 2);
    let mut ctrl = EnvelopeEndpoint::new(EnvelopeSide::Controller, vec![ctrl_protocol]);
    let mut host = EnvelopeEndpoint::new(EnvelopeSide::Host, vec![host_protocol.clone()]);
    host.set_peer_advertised(EXT_NEVER, range(2, 3));
    ctrl.set_peer_advertised(EXT_NEVER, range(2, 2));
    let sent = ctrl.send_open(EXT_NEVER, &empty_params()).unwrap();
    assert_eq!(sent.header.wire_version, 3);
    let open = ctrl.pop_outbound().unwrap();
    assert!(matches!(
        host.receive_cbor(&open.payload).outcome,
        FrameOutcome::Opened { .. }
    ));
    let accept = host
        .send_accept(
            sent.subsession_id,
            AcceptConstraints::for_module(&host_protocol),
        )
        .unwrap();
    assert_eq!(accept.negotiated.unwrap().selected_wire, 2);
    assert_eq!(accept.wire_version, 2);
    let accept_frame = host.pop_outbound().unwrap();
    assert_eq!(
        ctrl.receive_cbor(&accept_frame.payload).outcome,
        FrameOutcome::Accepted {
            subsession_id: sent.subsession_id,
            selected_wire: 2,
            delivered_held: 0,
            discarded_held: 0,
        }
    );
}

#[test]
fn frame_limits_and_zero_sentinel_exclusion() {
    let never = synthetic_protocol(EXT_NEVER);
    assert_eq!(never.frame_limit(EnvelopeLane::Control), Some(65_536));
    assert_eq!(never.frame_limit(EnvelopeLane::Bulk), Some(2_097_152));
    assert!(never.frame_fits(EnvelopeLane::Control, 65_536));
    assert!(!never.frame_fits(EnvelopeLane::Control, 65_537));
    assert!(never.frame_fits(EnvelopeLane::Bulk, 2_097_152));
    assert!(!never.frame_fits(EnvelopeLane::Bulk, 2_097_153));

    let lower_manifest = synthetic_protocol(EXT_DROP);
    let mut lower = lower_manifest;
    lower.max_frame_bytes = 65_536;
    assert_eq!(lower.frame_limit(EnvelopeLane::Bulk), Some(65_536));
    let mut queues = PeerQueues::new(vec![lower]);
    let oversize = sized_frame(
        EnvelopeSide::Controller,
        data_header(EXT_DROP, 1, 1, 1, Some(vec![1])),
        65_537,
    );
    assert_eq!(
        queues.enqueue_module(oversize),
        EnqueueOutcome::DroppedNew(EnqueueReject::FrameOversize)
    );

    // Legacy zero sentinel is not subject to envelope limits or queue rules.
    let legacy_spec = airhand_module::manifest::catalog::protocol_spec("media.audio").unwrap();
    let legacy = from_spec(legacy_spec, None);
    assert!(legacy.is_zero_sentinel());
    assert!(!legacy.is_envelope());
    assert_eq!(legacy.frame_limit(EnvelopeLane::Control), None);
    assert!(legacy.frame_fits(EnvelopeLane::Bulk, usize::MAX));
    assert!(legacy.validate_envelope_numbers().is_ok());
    let mut queues = PeerQueues::new(vec![legacy]);
    let legacy_frame = sized_frame(
        EnvelopeSide::Controller,
        header(1, EnvelopeKind::Open, 1, 1, 1),
        10_000_000,
    );
    assert_eq!(
        queues.enqueue_module(legacy_frame),
        EnqueueOutcome::DroppedNew(EnqueueReject::NotSubjectToEnvelopeRules)
    );
    assert!(!queues.is_full(1));

    let zero_numbers = ModuleProtocol::new(
        60_003,
        &[EnvelopeLane::Control, EnvelopeLane::Bulk],
        0,
        100,
        DropPolicy::Never,
        1,
    );
    assert!(zero_numbers.validate_envelope_numbers().is_err());
    let control_only_drop = ModuleProtocol::new(
        60_004,
        &[EnvelopeLane::Control],
        65_536,
        65_536,
        DropPolicy::DropOldest,
        1,
    );
    assert_eq!(
        control_only_drop.validate_envelope_numbers(),
        Err(airhand_link::envelope::ProtocolError::ControlOnlyPolicyNotNever)
    );
}

#[test]
fn frame_oversize_incoming_is_discarded() {
    let mut host = host_endpoint(all_protocols());
    let mut open = open_header(EXT_NEVER, 1, 1, 1);
    open.payload = Some(vec![0x61; 70_000]);
    let wire = incoming(EnvelopeSide::Host, &open);
    assert_eq!(
        host.receive_cbor(&wire).outcome,
        FrameOutcome::Discarded(DiscardReason::FrameOversize)
    );
    assert_eq!(host.live_subsessions(EXT_NEVER), 0);
}

#[test]
fn host_opener_uses_even_ids_and_controller_accepts() {
    let mut host = host_endpoint(all_protocols());
    let mut ctrl = controller_endpoint(all_protocols());
    let sent = host.send_open(EXT_NEVER, &empty_params()).unwrap();
    assert_eq!(
        sent.subsession_id, 2,
        "host-opened ids are even and nonzero"
    );
    let open = host.pop_outbound().unwrap();
    assert!(matches!(
        ctrl.receive_cbor(&open.payload).outcome,
        FrameOutcome::Opened { subsession_id } if subsession_id == 2
    ));
    let protocol = ctrl.module(EXT_NEVER).unwrap().clone();
    ctrl.send_accept(2, AcceptConstraints::for_module(&protocol))
        .unwrap();
    let accept = ctrl.pop_outbound().unwrap();
    assert_eq!(
        host.receive_cbor(&accept.payload).outcome,
        FrameOutcome::Accepted {
            subsession_id: 2,
            selected_wire: 1,
            delivered_held: 0,
            discarded_held: 0,
        }
    );
    host.send_data(2, Some(vec![9]), None).unwrap();
    let data = host.pop_outbound().unwrap();
    assert_eq!(
        ctrl.receive_cbor(&data.payload).outcome,
        FrameOutcome::DataDelivered { subsession_id: 2 }
    );
    ctrl.send_close(2, None).unwrap();
    let close = ctrl.pop_outbound().unwrap();
    assert_eq!(
        host.receive_cbor(&close.payload).outcome,
        FrameOutcome::Closed {
            subsession_id: 2,
            reason: None,
        }
    );
}

#[test]
fn header_extension_id_mismatch_discard() {
    let (mut ctrl, id) = {
        let mut ctrl = controller_endpoint(all_protocols());
        let sent = ctrl.send_open(EXT_NEVER, &empty_params()).unwrap();
        ctrl.drain_outbound();
        let accept = accept_header(EXT_NEVER, sent.subsession_id, 1, 1, false, None, 4);
        assert!(matches!(
            ctrl.receive_cbor(&incoming(EnvelopeSide::Controller, &accept))
                .outcome,
            FrameOutcome::Accepted { .. }
        ));
        (ctrl, sent.subsession_id)
    };
    let data = data_header(EXT_DROP, id, 1, 1, Some(vec![1]));
    assert_eq!(
        ctrl.receive_cbor(&incoming(EnvelopeSide::Controller, &data))
            .outcome,
        FrameOutcome::Discarded(DiscardReason::UnknownModule)
    );
    assert_eq!(ctrl.subsession_state(id), Some(SubsessionState::Active));
}

#[test]
fn mixed_lane_round_robin_prevents_bulk_only_starvation() {
    for (control_ext, bulk_ext) in [(EXT_NEVER, EXT_DROP), (EXT_DROP, EXT_NEVER)] {
        let mut queues = PeerQueues::new(synthetic_protocols());
        for id in 0..12u32 {
            let control = frame(
                EnvelopeSide::Controller,
                open_header(control_ext, 1, 1 + id * 2, 1),
            );
            assert_eq!(queues.enqueue_module(control), EnqueueOutcome::Enqueued);
        }
        for id in 0..6u32 {
            let bulk = frame(
                EnvelopeSide::Controller,
                data_header(bulk_ext, 3 + id * 2, 1, 1, Some(vec![id as u8])),
            );
            assert_eq!(queues.enqueue_module(bulk), EnqueueOutcome::Enqueued);
        }
        let first_two: Vec<_> = (0..2).map(|_| queues.next().unwrap()).collect();
        assert!(
            first_two
                .iter()
                .any(|queued| queued.extension_id == Some(bulk_ext)
                    && queued.lane == EnvelopeLane::Bulk),
            "bulk-only module must progress among multiple waiting modules: {first_two:?}"
        );
        let mut order = first_two
            .iter()
            .map(|queued| queued.extension_id.unwrap())
            .collect::<Vec<_>>();
        for _ in 2..12 {
            order.push(queues.next().unwrap().extension_id.unwrap());
        }
        for pair in order.windows(2) {
            assert_ne!(
                pair[0], pair[1],
                "mixed-lane round-robin must alternate modules: {order:?}"
            );
        }
        assert!(order.contains(&bulk_ext));
    }
}

#[test]
fn send_close_normalizes_reason_to_valid_reason_name() {
    let (mut ctrl, id) = {
        let mut ctrl = controller_endpoint(all_protocols());
        let sent = ctrl.send_open(EXT_NEVER, &empty_params()).unwrap();
        ctrl.drain_outbound();
        let accept = accept_header(EXT_NEVER, sent.subsession_id, 1, 1, false, None, 4);
        assert!(matches!(
            ctrl.receive_cbor(&incoming(EnvelopeSide::Controller, &accept))
                .outcome,
            FrameOutcome::Accepted { .. }
        ));
        (ctrl, sent.subsession_id)
    };
    let close = ctrl.send_close(id, Some("not-a-real-reason")).unwrap();
    assert_eq!(
        close.payload.as_deref(),
        Some(b"temporarily_unavailable".as_slice())
    );
    let queued = ctrl.pop_outbound().unwrap();
    assert_eq!(
        queued
            .header
            .as_ref()
            .and_then(|header| header.payload.as_deref()),
        Some(b"temporarily_unavailable".as_slice())
    );

    let (mut ctrl, id) = {
        let mut ctrl = controller_endpoint(all_protocols());
        let sent = ctrl.send_open(EXT_NEVER, &empty_params()).unwrap();
        ctrl.drain_outbound();
        let accept = accept_header(EXT_NEVER, sent.subsession_id, 1, 1, false, None, 4);
        ctrl.receive_cbor(&incoming(EnvelopeSide::Controller, &accept));
        (ctrl, sent.subsession_id)
    };
    let close = ctrl.send_close(id, Some("policy_denied")).unwrap();
    assert_eq!(close.payload.as_deref(), Some(b"policy_denied".as_slice()));

    let (mut ctrl, id) = {
        let mut ctrl = controller_endpoint(all_protocols());
        let sent = ctrl.send_open(EXT_NEVER, &empty_params()).unwrap();
        ctrl.drain_outbound();
        let accept = accept_header(EXT_NEVER, sent.subsession_id, 1, 1, false, None, 4);
        ctrl.receive_cbor(&incoming(EnvelopeSide::Controller, &accept));
        (ctrl, sent.subsession_id)
    };
    let close = ctrl.send_close(id, Some("quota_exceeded")).unwrap();
    assert_eq!(
        close.payload.as_deref(),
        Some(b"temporarily_unavailable".as_slice())
    );

    let (mut ctrl, id) = {
        let mut ctrl = controller_endpoint(all_protocols());
        let sent = ctrl.send_open(EXT_NEVER, &empty_params()).unwrap();
        ctrl.drain_outbound();
        let accept = accept_header(EXT_NEVER, sent.subsession_id, 1, 1, false, None, 4);
        ctrl.receive_cbor(&incoming(EnvelopeSide::Controller, &accept));
        (ctrl, sent.subsession_id)
    };
    let close = ctrl.send_close(id, None).unwrap();
    assert_eq!(close.payload, None);
}
