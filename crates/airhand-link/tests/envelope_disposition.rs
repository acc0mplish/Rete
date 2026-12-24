//! M0-15: E-04 malformed envelope disposition table, one test per row
//! (M-01..M-38 in PRD-2 section 8).

mod common;

use airhand_link::envelope::{
    AcceptConstraints, DiscardReason, EnqueueOutcome, EnqueueReject, EnvelopeAuditKind,
    EnvelopeEndpoint, EnvelopeSide, FrameOutcome, ModuleProtocol, OpenRejectCause, PeerQueues,
    SendOutcome, SubsessionState,
};
use airhand_proto::envelope::{EnvelopeKind, Negotiated};
use airhand_proto::framing;
use airhand_proto::minicbor::Encoder;
use airhand_proto::session::ControllerMsg;
use common::*;

fn host_with_open(ext: u16, id: u32) -> EnvelopeEndpoint {
    let mut host = host_endpoint(all_protocols());
    let open = open_header(ext, 1, id, 1);
    let result = host.receive_cbor(&incoming(EnvelopeSide::Host, &open));
    assert!(
        matches!(result.outcome, FrameOutcome::Opened { subsession_id } if subsession_id == id),
        "{:?}",
        result.outcome
    );
    host
}

fn host_active(ext: u16, id: u32) -> EnvelopeEndpoint {
    let mut host = host_with_open(ext, id);
    let module = host.module(ext).unwrap().clone();
    host.send_accept(id, AcceptConstraints::for_module(&module))
        .unwrap();
    host.drain_outbound();
    assert_eq!(host.subsession_state(id), Some(SubsessionState::Active));
    host
}

fn controller_with(protocol: ModuleProtocol) -> EnvelopeEndpoint {
    let mut protocols = all_protocols();
    protocols.retain(|existing| existing.extension_id != protocol.extension_id);
    protocols.push(protocol);
    controller_endpoint(protocols)
}

fn controller_opening(ext: u16) -> (EnvelopeEndpoint, u32) {
    controller_opening_with(ext, synthetic_protocol(ext))
}

fn controller_opening_with(ext: u16, protocol: ModuleProtocol) -> (EnvelopeEndpoint, u32) {
    let mut ctrl = controller_with(protocol);
    let sent = ctrl.send_open(ext, &empty_params()).unwrap();
    ctrl.drain_outbound();
    (ctrl, sent.subsession_id)
}

fn controller_active(ext: u16) -> (EnvelopeEndpoint, u32) {
    let (mut ctrl, id) = controller_opening(ext);
    let accept = accept_header(ext, id, 1, 1, false, None, 4);
    let result = ctrl.receive_cbor(&incoming(EnvelopeSide::Controller, &accept));
    assert!(
        matches!(result.outcome, FrameOutcome::Accepted { .. }),
        "{:?}",
        result.outcome
    );
    (ctrl, id)
}

fn expect_refuse(ep: &mut EnvelopeEndpoint, reason: u8) {
    let outbound = ep.drain_outbound();
    assert!(
        outbound.iter().any(|frame| {
            frame
                .header
                .as_ref()
                .is_some_and(|h| h.kind == EnvelopeKind::Refuse && h.refuse_reason == Some(reason))
        }),
        "missing Refuse({reason}) in {outbound:?}"
    );
}

fn expect_close(ep: &mut EnvelopeEndpoint, reason_name: &[u8]) {
    let outbound = ep.drain_outbound();
    assert!(
        outbound.iter().any(|frame| {
            frame.is_priority()
                && frame.header.as_ref().is_some_and(|h| {
                    h.kind == EnvelopeKind::Close && h.payload.as_deref() == Some(reason_name)
                })
        }),
        "missing Close({:?}) in {outbound:?}",
        String::from_utf8_lossy(reason_name)
    );
}

fn raw_message(variant: u16, header: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    Encoder::new(&mut out)
        .array(2)
        .unwrap()
        .u16(variant)
        .unwrap()
        .array(1)
        .unwrap();
    out.extend_from_slice(header);
    out
}

fn raw_header_with_kind(kind: u8) -> Vec<u8> {
    let mut out = Vec::new();
    Encoder::new(&mut out)
        .array(8)
        .unwrap()
        .u16(EXT_NEVER)
        .unwrap()
        .u8(kind)
        .unwrap()
        .u16(1)
        .unwrap()
        .u32(1)
        .unwrap()
        .u16(1)
        .unwrap()
        .null()
        .unwrap()
        .null()
        .unwrap()
        .null()
        .unwrap();
    out
}

fn expect_discard(result: airhand_link::envelope::ReceiveResult, reason: DiscardReason) {
    assert_eq!(result.outcome, FrameOutcome::Discarded(reason));
    assert!(result.audits.is_empty());
}

#[test]
fn malformed_header_decode_discard() {
    let mut host = host_endpoint(all_protocols());
    let wire = raw_message(25, &[0x88, 0x05]);
    let result = host.receive_cbor(&wire);
    expect_discard(result, DiscardReason::MalformedHeader);
    assert!(host.drain_outbound().is_empty());
}

#[test]
fn unknown_kind_discard() {
    let mut host = host_endpoint(all_protocols());
    let wire = raw_message(25, &raw_header_with_kind(5));
    let result = host.receive_cbor(&wire);
    expect_discard(result, DiscardReason::UnknownKind);
    assert!(host.drain_outbound().is_empty());
}

#[test]
fn short_header_discard() {
    let mut host = host_endpoint(all_protocols());
    let mut header = Vec::new();
    Encoder::new(&mut header)
        .array(4)
        .unwrap()
        .u16(EXT_NEVER)
        .unwrap()
        .u8(0)
        .unwrap()
        .u16(1)
        .unwrap()
        .u32(1)
        .unwrap();
    let wire = raw_message(25, &header);
    let result = host.receive_cbor(&wire);
    expect_discard(result, DiscardReason::ShortHeader);
    assert!(host.drain_outbound().is_empty());
}

#[test]
fn generation_zero_discard() {
    let mut host = host_endpoint(all_protocols());
    let open = open_header(EXT_NEVER, 1, 1, 0);
    let result = host.receive_cbor(&incoming(EnvelopeSide::Host, &open));
    expect_discard(result, DiscardReason::GenerationZero);
    assert!(host.drain_outbound().is_empty());
    assert_eq!(host.live_subsessions(EXT_NEVER), 0);
}

#[test]
fn open_generation_invalid_refuse() {
    let mut host = host_endpoint(all_protocols());
    let open = open_header(EXT_NEVER, 1, 1, 2);
    let result = host.receive_cbor(&incoming(EnvelopeSide::Host, &open));
    assert!(matches!(
        result.outcome,
        FrameOutcome::OpenRejected {
            reason: 14,
            cause: OpenRejectCause::Generation,
            ..
        }
    ));
    assert!(result.audits.is_empty());
    expect_refuse(&mut host, 14);
    assert_eq!(host.live_subsessions(EXT_NEVER), 0);
}

#[test]
fn open_subsession_id_invalid_refuse() {
    // Controller opener must use odd nonzero ids.
    for id in [0u32, 2, 4] {
        let mut host = host_endpoint(all_protocols());
        let open = open_header(EXT_NEVER, 1, id, 1);
        let result = host.receive_cbor(&incoming(EnvelopeSide::Host, &open));
        assert!(matches!(
            result.outcome,
            FrameOutcome::OpenRejected {
                reason: 14,
                cause: OpenRejectCause::SubsessionId,
                ..
            }
        ));
        expect_refuse(&mut host, 14);
        assert_eq!(host.live_subsessions(EXT_NEVER), 0);
    }
    // Host opener must use even nonzero ids.
    for id in [0u32, 1, 3] {
        let mut ctrl = controller_endpoint(all_protocols());
        let open = open_header(EXT_NEVER, 1, id, 1);
        let result = ctrl.receive_cbor(&incoming(EnvelopeSide::Controller, &open));
        assert!(matches!(
            result.outcome,
            FrameOutcome::OpenRejected {
                reason: 14,
                cause: OpenRejectCause::SubsessionId,
                ..
            }
        ));
        expect_refuse(&mut ctrl, 14);
        assert_eq!(ctrl.live_subsessions(EXT_NEVER), 0);
    }
}

#[test]
fn open_wire_version_invalid_refuse() {
    let mut host = host_endpoint(all_protocols());
    let open = open_header(EXT_NEVER, 2, 1, 1);
    let result = host.receive_cbor(&incoming(EnvelopeSide::Host, &open));
    assert!(matches!(
        result.outcome,
        FrameOutcome::OpenRejected {
            reason: 14,
            cause: OpenRejectCause::WireVersion,
            ..
        }
    ));
    expect_refuse(&mut host, 14);
    assert_eq!(host.live_subsessions(EXT_NEVER), 0);
}

#[test]
fn open_forbidden_field_refuse() {
    for add_negotiated in [true, false] {
        let mut host = host_endpoint(all_protocols());
        let mut open = open_header(EXT_NEVER, 1, 1, 1);
        if add_negotiated {
            open.negotiated = Some(Negotiated {
                selected_wire: 1,
                read_only: false,
                expires_in_secs: None,
                subsession_limit: 4,
            });
        } else {
            open.refuse_reason = Some(4);
        }
        let result = host.receive_cbor(&incoming(EnvelopeSide::Host, &open));
        assert!(matches!(
            result.outcome,
            FrameOutcome::OpenRejected {
                reason: 14,
                cause: OpenRejectCause::ForbiddenField,
                ..
            }
        ));
        assert_eq!(
            result.audits,
            vec![airhand_link::envelope::EnvelopeAudit {
                extension_id: Some(EXT_NEVER),
                subsession_id: Some(1),
                kind: EnvelopeAuditKind::OpenForbiddenField,
            }]
        );
        expect_refuse(&mut host, 14);
        assert_eq!(host.live_subsessions(EXT_NEVER), 0);
    }
}

#[test]
fn open_payload_invalid_refuse() {
    let invalid_payloads: [Option<Vec<u8>>; 4] = [
        None,
        Some(Vec::new()),
        Some(vec![0x80]),
        Some(vec![0xa1, 0x01, 0x02]),
    ];
    for payload in invalid_payloads {
        let mut host = host_endpoint(all_protocols());
        let mut open = open_header(EXT_NEVER, 1, 1, 1);
        open.payload = payload;
        let result = host.receive_cbor(&incoming(EnvelopeSide::Host, &open));
        assert!(matches!(
            result.outcome,
            FrameOutcome::OpenRejected {
                reason: 14,
                cause: OpenRejectCause::PayloadShape,
                ..
            }
        ));
        assert_eq!(
            result.audits,
            vec![airhand_link::envelope::EnvelopeAudit {
                extension_id: Some(EXT_NEVER),
                subsession_id: Some(1),
                kind: EnvelopeAuditKind::OpenPayloadInvalid,
            }]
        );
        expect_refuse(&mut host, 14);
        assert_eq!(host.live_subsessions(EXT_NEVER), 0);
    }
}

#[test]
fn open_payload_module_decode_refuse() {
    let mut host = host_endpoint(all_protocols());
    host.set_decoder(Box::new(RejectOpen));
    let open = open_header(EXT_NEVER, 1, 1, 1);
    let result = host.receive_cbor(&incoming(EnvelopeSide::Host, &open));
    assert!(matches!(
        result.outcome,
        FrameOutcome::OpenRejected {
            reason: 14,
            cause: OpenRejectCause::ModuleDecode,
            ..
        }
    ));
    assert_eq!(
        result.audits,
        vec![airhand_link::envelope::EnvelopeAudit {
            extension_id: Some(EXT_NEVER),
            subsession_id: Some(1),
            kind: EnvelopeAuditKind::OpenModuleDecode,
        }]
    );
    expect_refuse(&mut host, 14);
    assert_eq!(host.live_subsessions(EXT_NEVER), 0);
}

#[test]
fn unknown_subsession_discard() {
    let mut host = host_endpoint(all_protocols());
    let data = data_header(EXT_NEVER, 99, 1, 1, Some(vec![1]));
    let result = host.receive_cbor(&incoming(EnvelopeSide::Host, &data));
    expect_discard(result, DiscardReason::UnknownSubsession);
    assert!(host.drain_outbound().is_empty());
}

#[test]
fn data_on_control_lane_discard() {
    let mut host = host_active(EXT_NEVER, 1);
    let data = data_header(EXT_NEVER, 1, 1, 1, Some(vec![1]));
    let wire = framing::to_vec(&ControllerMsg::ModuleControl(data));
    let result = host.receive_cbor(&wire);
    expect_discard(result, DiscardReason::DataOnControlLane);
    assert_eq!(host.subsession_state(1), Some(SubsessionState::Active));
}

#[test]
fn control_kind_on_bulk_lane_discard() {
    let mut host = host_endpoint(all_protocols());
    let headers = [
        open_header(EXT_NEVER, 1, 1, 1),
        accept_header(EXT_NEVER, 1, 1, 1, false, None, 4),
        refuse_header(EXT_NEVER, 1, 1, 1, 4),
        close_header(EXT_NEVER, 1, 1, 1, None),
    ];
    for header in headers {
        let wire = framing::to_vec(&ControllerMsg::ModuleBulk(header));
        let result = host.receive_cbor(&wire);
        expect_discard(result, DiscardReason::ControlKindOnBulkLane);
    }
    assert_eq!(host.live_subsessions(EXT_NEVER), 0);
}

#[test]
fn data_on_control_only_module_discard() {
    let mut host = host_active(EXT_OPS_WALL, 1);
    let data = data_header(EXT_OPS_WALL, 1, 1, 1, Some(vec![1]));
    let result = host.receive_cbor(&incoming(EnvelopeSide::Host, &data));
    expect_discard(result, DiscardReason::DataOnControlOnlyModule);
    assert_eq!(host.subsession_state(1), Some(SubsessionState::Active));
}

#[test]
fn accept_kind_field_invalid_close() {
    let mut cases = Vec::new();
    // negotiated null
    cases.push(header(EXT_NEVER, EnvelopeKind::Accept, 1, 1, 1));
    // payload non-null
    let mut with_payload = accept_header(EXT_NEVER, 1, 1, 1, false, None, 4);
    with_payload.payload = Some(vec![1]);
    cases.push(with_payload);
    // refuse_reason non-null
    let mut with_reason = accept_header(EXT_NEVER, 1, 1, 1, false, None, 4);
    with_reason.refuse_reason = Some(4);
    cases.push(with_reason);
    for accept in cases {
        let (mut ctrl, id) = controller_opening(EXT_NEVER);
        let mut accept = accept;
        accept.subsession_id = id;
        let result = ctrl.receive_cbor(&incoming(EnvelopeSide::Controller, &accept));
        assert!(matches!(
            result.outcome,
            FrameOutcome::InvalidAcceptClosed {
                subsession_id,
                reason: 14
            } if subsession_id == id
        ));
        expect_close(&mut ctrl, b"temporarily_unavailable");
        assert_eq!(ctrl.subsession_state(id), Some(SubsessionState::Closed));
    }
}

#[test]
fn accept_wire_echo_mismatch_close() {
    let (mut ctrl, id) = controller_opening(EXT_NEVER);
    let mut accept = accept_header(EXT_NEVER, id, 1, 1, false, None, 4);
    accept.wire_version = 2;
    let result = ctrl.receive_cbor(&incoming(EnvelopeSide::Controller, &accept));
    assert!(matches!(
        result.outcome,
        FrameOutcome::InvalidAcceptClosed {
            subsession_id,
            reason: 14
        } if subsession_id == id
    ));
    expect_close(&mut ctrl, b"temporarily_unavailable");
    assert_eq!(ctrl.subsession_state(id), Some(SubsessionState::Closed));
}

#[test]
fn accept_selected_out_of_range_close() {
    // Selected below opener security floor.
    let floor_protocol = synthetic_protocol(EXT_NEVER).with_wire(1, 2, 2);
    let (mut ctrl, id) = controller_opening_with(EXT_NEVER, floor_protocol);
    let accept = accept_header(EXT_NEVER, id, 1, 1, false, None, 4);
    let result = ctrl.receive_cbor(&incoming(EnvelopeSide::Controller, &accept));
    assert!(matches!(
        result.outcome,
        FrameOutcome::InvalidAcceptClosed { reason: 14, .. }
    ));
    expect_close(&mut ctrl, b"temporarily_unavailable");

    // Selected above opener advertised maximum.
    let (mut ctrl, id) = controller_opening(EXT_NEVER);
    let accept = accept_header(EXT_NEVER, id, 1, 3, false, None, 4);
    let result = ctrl.receive_cbor(&incoming(EnvelopeSide::Controller, &accept));
    assert!(matches!(
        result.outcome,
        FrameOutcome::InvalidAcceptClosed { reason: 14, .. }
    ));
    expect_close(&mut ctrl, b"temporarily_unavailable");
}

#[test]
fn accept_zero_limit_close() {
    for (expires, limit) in [(Some(0u32), 4u8), (None, 0u8)] {
        let (mut ctrl, id) = controller_opening(EXT_NEVER);
        let accept = accept_header(EXT_NEVER, id, 1, 1, false, expires, limit);
        let result = ctrl.receive_cbor(&incoming(EnvelopeSide::Controller, &accept));
        assert!(matches!(
            result.outcome,
            FrameOutcome::InvalidAcceptClosed { reason: 14, .. }
        ));
        expect_close(&mut ctrl, b"temporarily_unavailable");
        assert_eq!(ctrl.subsession_state(id), Some(SubsessionState::Closed));
    }
}

#[test]
fn refuse_kind_field_invalid_discard() {
    let mut cases = Vec::new();
    cases.push(refuse_header(EXT_NEVER, 1, 1, 1, 0)); // reason present, then override to none
    cases[0].refuse_reason = None;
    let mut payload = refuse_header(EXT_NEVER, 1, 1, 1, 4);
    payload.payload = Some(vec![1]);
    cases.push(payload);
    let mut negotiated = refuse_header(EXT_NEVER, 1, 1, 1, 4);
    negotiated.negotiated = Some(Negotiated {
        selected_wire: 1,
        read_only: false,
        expires_in_secs: None,
        subsession_limit: 4,
    });
    cases.push(negotiated);
    for refuse in cases {
        let (mut ctrl, id) = controller_opening(EXT_NEVER);
        let mut refuse = refuse;
        refuse.subsession_id = id;
        let result = ctrl.receive_cbor(&incoming(EnvelopeSide::Controller, &refuse));
        expect_discard(result, DiscardReason::RefuseKindFieldInvalid);
        assert_eq!(ctrl.subsession_state(id), Some(SubsessionState::Opening));
        assert!(ctrl.drain_outbound().is_empty());
    }
}

#[test]
fn refuse_unknown_reason_normalize() {
    for reason in [0u8, 15, 255] {
        let (mut ctrl, id) = controller_opening(EXT_NEVER);
        let refuse = refuse_header(EXT_NEVER, id, 1, 1, reason);
        let result = ctrl.receive_cbor(&incoming(EnvelopeSide::Controller, &refuse));
        assert_eq!(
            result.outcome,
            FrameOutcome::Refused {
                subsession_id: id,
                reason: 14,
            }
        );
        assert_eq!(ctrl.subsession_state(id), Some(SubsessionState::Closed));
    }
}

#[test]
fn refuse_wire_version_mismatch_discard() {
    let (mut ctrl, id) = controller_opening(EXT_NEVER);
    let refuse = refuse_header(EXT_NEVER, id, 1, 2, 4);
    let result = ctrl.receive_cbor(&incoming(EnvelopeSide::Controller, &refuse));
    expect_discard(result, DiscardReason::RefuseWireVersionMismatch);
    assert_eq!(ctrl.subsession_state(id), Some(SubsessionState::Opening));
    assert!(ctrl.drain_outbound().is_empty());
}

#[test]
fn data_close_forbidden_field_discard() {
    let (mut ctrl, id) = controller_active(EXT_NEVER);
    let mut data = data_header(EXT_NEVER, id, 1, 1, Some(vec![1]));
    data.refuse_reason = Some(14);
    expect_discard(
        ctrl.receive_cbor(&incoming(EnvelopeSide::Controller, &data)),
        DiscardReason::DataCloseForbiddenField,
    );
    let mut data = data_header(EXT_NEVER, id, 1, 1, Some(vec![1]));
    data.negotiated = Some(Negotiated {
        selected_wire: 1,
        read_only: false,
        expires_in_secs: None,
        subsession_limit: 4,
    });
    expect_discard(
        ctrl.receive_cbor(&incoming(EnvelopeSide::Controller, &data)),
        DiscardReason::DataCloseForbiddenField,
    );
    let mut close = close_header(EXT_NEVER, id, 1, 1, None);
    close.refuse_reason = Some(4);
    expect_discard(
        ctrl.receive_cbor(&incoming(EnvelopeSide::Controller, &close)),
        DiscardReason::DataCloseForbiddenField,
    );
    let mut close = close_header(EXT_NEVER, id, 1, 1, None);
    close.negotiated = Some(Negotiated {
        selected_wire: 1,
        read_only: false,
        expires_in_secs: None,
        subsession_limit: 4,
    });
    expect_discard(
        ctrl.receive_cbor(&incoming(EnvelopeSide::Controller, &close)),
        DiscardReason::DataCloseForbiddenField,
    );
    assert_eq!(ctrl.subsession_state(id), Some(SubsessionState::Active));
}

#[test]
fn close_payload_fallback_close() {
    let invalid_payloads: [Option<Vec<u8>>; 4] = [
        Some(vec![0xff]),
        Some(b"unknown".to_vec()),
        Some(vec![b'a'; 64]),
        Some(b"peer_unsupported trailing".to_vec()),
    ];
    for payload in invalid_payloads {
        let (mut ctrl, id) = controller_active(EXT_NEVER);
        let close = close_header(EXT_NEVER, id, 1, 1, payload);
        let result = ctrl.receive_cbor(&incoming(EnvelopeSide::Controller, &close));
        assert_eq!(
            result.outcome,
            FrameOutcome::Closed {
                subsession_id: id,
                reason: Some(14),
            }
        );
        assert!(result.audits.is_empty());
        assert_eq!(ctrl.subsession_state(id), Some(SubsessionState::Closed));
    }
    let (mut ctrl, id) = controller_active(EXT_NEVER);
    let close = close_header(EXT_NEVER, id, 1, 1, None);
    assert_eq!(
        ctrl.receive_cbor(&incoming(EnvelopeSide::Controller, &close))
            .outcome,
        FrameOutcome::Closed {
            subsession_id: id,
            reason: None,
        }
    );
}

#[test]
fn data_payload_module_decode_close() {
    let (mut ctrl, id) = controller_active(EXT_NEVER);
    ctrl.set_decoder(Box::new(RejectData));
    let data = data_header(EXT_NEVER, id, 1, 1, Some(vec![1]));
    let result = ctrl.receive_cbor(&incoming(EnvelopeSide::Controller, &data));
    assert_eq!(
        result.outcome,
        FrameOutcome::DataDecodeFailedClosed {
            subsession_id: id,
            reason: 14,
        }
    );
    assert_eq!(
        result.audits,
        vec![airhand_link::envelope::EnvelopeAudit {
            extension_id: Some(EXT_NEVER),
            subsession_id: Some(id),
            kind: EnvelopeAuditKind::DataModuleDecode,
        }]
    );
    expect_close(&mut ctrl, b"temporarily_unavailable");
    assert_eq!(ctrl.subsession_state(id), Some(SubsessionState::Closed));
}

#[test]
fn data_generation_mismatch_discard() {
    let (mut ctrl, id) = controller_active(EXT_NEVER);
    let data = data_header(EXT_NEVER, id, 2, 1, Some(vec![1]));
    expect_discard(
        ctrl.receive_cbor(&incoming(EnvelopeSide::Controller, &data)),
        DiscardReason::DataGenerationMismatch,
    );
    assert_eq!(ctrl.subsession_state(id), Some(SubsessionState::Active));
}

#[test]
fn close_generation_mismatch_discard() {
    let (mut ctrl, id) = controller_active(EXT_NEVER);
    let close = close_header(EXT_NEVER, id, 2, 1, None);
    expect_discard(
        ctrl.receive_cbor(&incoming(EnvelopeSide::Controller, &close)),
        DiscardReason::CloseGenerationMismatch,
    );
    assert_eq!(ctrl.subsession_state(id), Some(SubsessionState::Active));

    let (mut ctrl, id) = controller_opening(EXT_NEVER);
    let refuse = refuse_header(EXT_NEVER, id, 2, 1, 4);
    expect_discard(
        ctrl.receive_cbor(&incoming(EnvelopeSide::Controller, &refuse)),
        DiscardReason::CloseGenerationMismatch,
    );
    assert_eq!(ctrl.subsession_state(id), Some(SubsessionState::Opening));
}

#[test]
fn data_wire_version_mismatch_discard() {
    let (mut ctrl, id) = controller_active(EXT_NEVER);
    let data = data_header(EXT_NEVER, id, 1, 2, Some(vec![1]));
    expect_discard(
        ctrl.receive_cbor(&incoming(EnvelopeSide::Controller, &data)),
        DiscardReason::DataWireVersionMismatch,
    );
    assert_eq!(ctrl.subsession_state(id), Some(SubsessionState::Active));
}

#[test]
fn close_wire_version_mismatch_discard() {
    let (mut ctrl, id) = controller_active(EXT_NEVER);
    let close = close_header(EXT_NEVER, id, 1, 2, None);
    expect_discard(
        ctrl.receive_cbor(&incoming(EnvelopeSide::Controller, &close)),
        DiscardReason::CloseWireVersionMismatch,
    );
    assert_eq!(ctrl.subsession_state(id), Some(SubsessionState::Active));
    let valid = close_header(EXT_NEVER, id, 1, 1, None);
    assert!(matches!(
        ctrl.receive_cbor(&incoming(EnvelopeSide::Controller, &valid))
            .outcome,
        FrameOutcome::Closed { .. }
    ));
}

#[test]
fn held_data_selected_mismatch_discard() {
    let protocol = synthetic_protocol(EXT_NEVER).with_wire(1, 2, 1);
    let (mut ctrl, id) = controller_opening_with(EXT_NEVER, protocol);
    let wrong = data_header(EXT_NEVER, id, 1, 2, Some(vec![1]));
    assert!(matches!(
        ctrl.receive_cbor(&incoming(EnvelopeSide::Controller, &wrong))
            .outcome,
        FrameOutcome::DataHeld { held_frames: 1, .. }
    ));
    let right = data_header(EXT_NEVER, id, 1, 1, Some(vec![2]));
    assert!(matches!(
        ctrl.receive_cbor(&incoming(EnvelopeSide::Controller, &right))
            .outcome,
        FrameOutcome::DataHeld { held_frames: 2, .. }
    ));
    let accept = accept_header(EXT_NEVER, id, 1, 1, false, None, 4);
    let result = ctrl.receive_cbor(&incoming(EnvelopeSide::Controller, &accept));
    assert_eq!(
        result.outcome,
        FrameOutcome::Accepted {
            subsession_id: id,
            selected_wire: 1,
            delivered_held: 1,
            discarded_held: 1,
        }
    );
    assert_eq!(ctrl.subsession_state(id), Some(SubsessionState::Active));
}

#[test]
fn post_close_data_accept_discard() {
    let (mut ctrl, id) = controller_active(EXT_NEVER);
    let close = close_header(EXT_NEVER, id, 1, 1, None);
    assert!(matches!(
        ctrl.receive_cbor(&incoming(EnvelopeSide::Controller, &close))
            .outcome,
        FrameOutcome::Closed { .. }
    ));
    let data = data_header(EXT_NEVER, id, 1, 1, Some(vec![1]));
    expect_discard(
        ctrl.receive_cbor(&incoming(EnvelopeSide::Controller, &data)),
        DiscardReason::PostCloseDataAccept,
    );
    let accept = accept_header(EXT_NEVER, id, 1, 1, false, None, 4);
    expect_discard(
        ctrl.receive_cbor(&incoming(EnvelopeSide::Controller, &accept)),
        DiscardReason::PostCloseDataAccept,
    );
    assert_eq!(ctrl.subsession_state(id), Some(SubsessionState::Closed));
}

#[test]
fn duplicate_open_refuse() {
    let mut host = host_with_open(EXT_NEVER, 1);
    let open = open_header(EXT_NEVER, 1, 1, 1);
    let result = host.receive_cbor(&incoming(EnvelopeSide::Host, &open));
    assert!(matches!(
        result.outcome,
        FrameOutcome::OpenRejected {
            reason: 14,
            cause: OpenRejectCause::Duplicate,
            ..
        }
    ));
    expect_refuse(&mut host, 14);
    assert_eq!(host.live_subsessions(EXT_NEVER), 1);
    assert_eq!(host.subsession_state(1), Some(SubsessionState::Opening));
}

#[test]
fn max_subsessions_open_refuse() {
    let mut host = host_endpoint(all_protocols());
    let max = host.module(EXT_NEVER).unwrap().max_subsessions as usize;
    for index in 0..max {
        let id = 1 + (index as u32) * 2;
        let open = open_header(EXT_NEVER, 1, id, 1);
        assert!(matches!(
            host.receive_cbor(&incoming(EnvelopeSide::Host, &open))
                .outcome,
            FrameOutcome::Opened { .. }
        ));
    }
    let id = 1 + (max as u32) * 2;
    let open = open_header(EXT_NEVER, 1, id, 1);
    let result = host.receive_cbor(&incoming(EnvelopeSide::Host, &open));
    assert!(matches!(
        result.outcome,
        FrameOutcome::OpenRejected {
            reason: 14,
            cause: OpenRejectCause::SubsessionLimit,
            ..
        }
    ));
    expect_refuse(&mut host, 14);
    assert_eq!(host.live_subsessions(EXT_NEVER), max);
}

#[test]
fn queue_full_never_open_refuse() {
    let mut host = host_endpoint(all_protocols());
    let cap = host.module(EXT_NEVER).unwrap().queue_bytes as usize;
    let filler = sized_frame(
        EnvelopeSide::Host,
        data_header(EXT_NEVER, 1, 1, 1, None),
        cap,
    );
    assert_eq!(
        host.queues_mut().enqueue_module(filler),
        EnqueueOutcome::Enqueued
    );
    let open = open_header(EXT_NEVER, 1, 1, 1);
    let result = host.receive_cbor(&incoming(EnvelopeSide::Host, &open));
    assert!(matches!(
        result.outcome,
        FrameOutcome::OpenRejected {
            reason: 14,
            cause: OpenRejectCause::QueueFull,
            ..
        }
    ));
    expect_refuse(&mut host, 14);
    assert_eq!(host.live_subsessions(EXT_NEVER), 0);
}

#[test]
fn queue_full_never_active_close() {
    let mut host = host_active(EXT_NEVER, 1);
    let cap = host.module(EXT_NEVER).unwrap().queue_bytes as usize;
    let filler = sized_frame(
        EnvelopeSide::Host,
        data_header(EXT_NEVER, 1, 1, 1, None),
        cap,
    );
    assert_eq!(
        host.queues_mut().enqueue_module(filler),
        EnqueueOutcome::Enqueued
    );
    let outcome = host
        .send_data(1, Some(vec![1]), None)
        .expect("send_data outcome");
    assert_eq!(outcome, SendOutcome::ClosedForQueueFull { reason: 14 });
    expect_close(&mut host, b"temporarily_unavailable");
    assert_eq!(host.subsession_state(1), Some(SubsessionState::Closed));
}

#[test]
fn queue_full_coalesce_no_target_discard() {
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
    assert_eq!(queues.queued_bulk_frames(EXT_COALESCE), 1);
    assert_eq!(queues.module_bytes(EXT_COALESCE), cap);
}

#[test]
fn queue_full_drop_oldest_no_target_discard() {
    let mut queues = PeerQueues::new(synthetic_protocols());
    let cap = synthetic_protocol(EXT_DROP).queue_bytes as usize;
    let mut remaining = cap;
    let mut id = 1u32;
    while remaining > 0 {
        let chunk = remaining.min(65_536);
        let control = sized_frame(
            EnvelopeSide::Controller,
            open_header(EXT_DROP, 1, id, 1),
            chunk,
        );
        assert_eq!(queues.enqueue_module(control), EnqueueOutcome::Enqueued);
        remaining -= chunk;
        id += 2;
    }
    assert_eq!(queues.module_bytes(EXT_DROP), cap);
    let data = sized_frame(
        EnvelopeSide::Controller,
        data_header(EXT_DROP, 3, 1, 1, Some(vec![1])),
        100,
    );
    assert_eq!(
        queues.enqueue_module(data),
        EnqueueOutcome::DroppedNew(EnqueueReject::DropOldestNoTarget)
    );
    assert_eq!(queues.queued_bulk_frames(EXT_DROP), 0);
    assert_eq!(queues.queued_control_frames(EXT_DROP), 16);
}

#[test]
fn frame_oversize_discard() {
    let mut host = host_endpoint(all_protocols());
    let mut open = open_header(EXT_NEVER, 1, 1, 1);
    open.payload = Some(vec![0x61; 70_000]);
    let wire = incoming(EnvelopeSide::Host, &open);
    expect_discard(host.receive_cbor(&wire), DiscardReason::FrameOversize);
    assert!(host.drain_outbound().is_empty());
    assert_eq!(host.live_subsessions(EXT_NEVER), 0);
}

#[test]
fn refuse_reserved_reason_normalize() {
    let (mut ctrl, id) = controller_opening(EXT_NEVER);
    let refuse = refuse_header(EXT_NEVER, id, 1, 1, 12);
    let result = ctrl.receive_cbor(&incoming(EnvelopeSide::Controller, &refuse));
    assert_eq!(
        result.outcome,
        FrameOutcome::Refused {
            subsession_id: id,
            reason: 14,
        }
    );
    assert_eq!(ctrl.subsession_state(id), Some(SubsessionState::Closed));
}

#[test]
fn wrong_extension_refuse_and_close_do_not_close_other_module() {
    let mut host = host_with_open(EXT_NEVER, 1);
    let wrong_refuse = refuse_header(EXT_DROP, 1, 1, 1, 4);
    expect_discard(
        host.receive_cbor(&incoming(EnvelopeSide::Host, &wrong_refuse)),
        DiscardReason::ExtensionIdMismatch,
    );
    assert_eq!(host.subsession_state(1), Some(SubsessionState::Opening));
    assert!(host.drain_outbound().is_empty());

    let wrong_close = close_header(EXT_DROP, 1, 1, 1, None);
    expect_discard(
        host.receive_cbor(&incoming(EnvelopeSide::Host, &wrong_close)),
        DiscardReason::ExtensionIdMismatch,
    );
    assert_eq!(host.subsession_state(1), Some(SubsessionState::Opening));

    let mut host = host_active(EXT_NEVER, 1);
    expect_discard(
        host.receive_cbor(&incoming(EnvelopeSide::Host, &wrong_refuse)),
        DiscardReason::ExtensionIdMismatch,
    );
    expect_discard(
        host.receive_cbor(&incoming(EnvelopeSide::Host, &wrong_close)),
        DiscardReason::ExtensionIdMismatch,
    );
    assert_eq!(host.subsession_state(1), Some(SubsessionState::Active));
    assert!(host.drain_outbound().is_empty());
}

#[test]
fn accept_subsession_limit_above_protocol_max_rejected() {
    let max = synthetic_protocol(EXT_NEVER).max_subsessions;
    // Local Accept API rejects a limit above protocol.max_subsessions.
    let mut host = host_with_open(EXT_NEVER, 1);
    assert_eq!(
        host.send_accept(
            1,
            AcceptConstraints {
                read_only: false,
                expires_in_secs: None,
                subsession_limit: max + 1,
            }
        ),
        Err(airhand_link::envelope::EnvelopeError::InvalidConstraint)
    );
    assert_eq!(host.subsession_state(1), Some(SubsessionState::Opening));
    assert!(host.drain_outbound().is_empty());
    assert!(
        host.send_accept(
            1,
            AcceptConstraints {
                read_only: false,
                expires_in_secs: None,
                subsession_limit: max,
            }
        )
        .is_ok()
    );
    assert_eq!(host.subsession_state(1), Some(SubsessionState::Active));

    // Received Accept with limit above local protocol.max_subsessions closes.
    let (mut ctrl, id) = controller_opening(EXT_NEVER);
    let accept = accept_header(EXT_NEVER, id, 1, 1, false, None, max + 1);
    let result = ctrl.receive_cbor(&incoming(EnvelopeSide::Controller, &accept));
    assert!(matches!(
        result.outcome,
        FrameOutcome::InvalidAcceptClosed {
            subsession_id,
            reason: 14
        } if subsession_id == id
    ));
    expect_close(&mut ctrl, b"temporarily_unavailable");
    assert_eq!(ctrl.subsession_state(id), Some(SubsessionState::Closed));
}

#[test]
fn drop_oldest_preserves_existing_frames_when_new_frame_cannot_fit() {
    let mut queues = PeerQueues::new(synthetic_protocols());
    let cap = synthetic_protocol(EXT_DROP).queue_bytes as usize;
    // Control frames occupy 655_360 bytes; one bulk Data frame holds the rest.
    for id in 0..10u32 {
        let control = sized_frame(
            EnvelopeSide::Controller,
            open_header(EXT_DROP, 1, 1 + id * 2, 1),
            65_536,
        );
        assert_eq!(queues.enqueue_module(control), EnqueueOutcome::Enqueued);
    }
    let bulk_len = cap - 655_360;
    let old = sized_frame(
        EnvelopeSide::Controller,
        data_header(EXT_DROP, 31, 1, 1, Some(vec![0xaa])),
        bulk_len,
    );
    assert_eq!(queues.enqueue_module(old), EnqueueOutcome::Enqueued);
    assert_eq!(queues.module_bytes(EXT_DROP), cap);
    assert_eq!(queues.queued_bulk_frames(EXT_DROP), 1);

    // Even dropping the only bulk frame leaves insufficient room.
    let new = sized_frame(
        EnvelopeSide::Controller,
        data_header(EXT_DROP, 33, 1, 1, Some(vec![0xbb])),
        500_000,
    );
    assert_eq!(
        queues.enqueue_module(new),
        EnqueueOutcome::DroppedNew(EnqueueReject::DropOldestNoTarget)
    );
    assert_eq!(queues.module_bytes(EXT_DROP), cap);
    assert_eq!(queues.queued_bulk_frames(EXT_DROP), 1);
    let mut retained = Vec::new();
    while let Some(frame) = queues.next() {
        if let Some(header) = frame.header {
            if header.kind == EnvelopeKind::Data {
                retained.push(header.payload);
            }
        }
    }
    assert_eq!(retained, vec![Some(vec![0xaa])]);
}
