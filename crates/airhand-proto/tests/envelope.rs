//! M0-15: envelope header wire codec, golden rows and canonical Open maps.

use std::fs;
use std::path::PathBuf;

use airhand_proto::SessionLane;
use airhand_proto::capability::{DiscardAudit, SessionDecoded};
use airhand_proto::envelope::{
    ClosePayload, EnvelopeHeader, EnvelopeKind, EnvelopeParseError, MessageDirection, Negotiated,
    is_canonical_cbor_map, normalize_refuse_reason, open_payload_is_valid, parse_close_payload,
    parse_envelope_message, reason_code_from_name, reason_name,
};
use airhand_proto::framing;
use airhand_proto::minicbor::{self, Encoder};
use airhand_proto::session::{ControllerMsg, HostMsg};

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn header(
    extension_id: u16,
    kind: EnvelopeKind,
    wire_version: u16,
    subsession_id: u32,
    generation: u16,
) -> EnvelopeHeader {
    EnvelopeHeader {
        extension_id,
        kind,
        wire_version,
        subsession_id,
        envelope_generation: generation,
        negotiated: None,
        refuse_reason: None,
        payload: None,
    }
}

fn golden_row(direction: &str, number: u16) -> String {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/golden/appendix_d.json");
    let doc: serde_json::Value = serde_json::from_str(&fs::read_to_string(path).unwrap()).unwrap();
    doc["rows"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["direction"] == direction && row["number"] == number)
        .and_then(|row| row["golden"].as_str())
        .unwrap_or_else(|| panic!("missing golden for {direction} {number}"))
        .to_string()
}

#[test]
fn module_control_and_bulk_four_rows_match_appendix_d_golden_table() {
    let mut open = header(60_000, EnvelopeKind::Open, 1, 1, 1);
    open.payload = Some(vec![0xa0]);
    let mut data = header(60_000, EnvelopeKind::Data, 1, 1, 1);
    data.payload = Some(vec![1, 2]);
    let mut accept = header(60_000, EnvelopeKind::Accept, 1, 1, 1);
    accept.negotiated = Some(Negotiated {
        selected_wire: 1,
        read_only: false,
        expires_in_secs: None,
        subsession_limit: 4,
    });

    let cases = [
        (
            "HostMsg",
            29u16,
            framing::to_vec(&HostMsg::ModuleControl(open.clone())),
        ),
        (
            "HostMsg",
            30,
            framing::to_vec(&HostMsg::ModuleBulk(data.clone())),
        ),
        (
            "ControllerMsg",
            25,
            framing::to_vec(&ControllerMsg::ModuleControl(accept.clone())),
        ),
        (
            "ControllerMsg",
            26,
            framing::to_vec(&ControllerMsg::ModuleBulk(data.clone())),
        ),
    ];
    for (direction, number, wire) in cases {
        assert_eq!(
            hex(&wire),
            golden_row(direction, number),
            "{direction} {number}"
        );
    }

    assert_eq!(
        framing::decode_known::<HostMsg>(&framing::to_vec(&HostMsg::ModuleControl(open.clone())))
            .unwrap()
            .lane(),
        SessionLane::Control
    );
    assert_eq!(
        framing::decode_known::<HostMsg>(&framing::to_vec(&HostMsg::ModuleBulk(data.clone())))
            .unwrap()
            .lane(),
        SessionLane::Bulk
    );
    assert_eq!(
        framing::decode_known::<ControllerMsg>(&framing::to_vec(&ControllerMsg::ModuleControl(
            accept.clone()
        )))
        .unwrap()
        .lane(),
        SessionLane::Control
    );
    assert_eq!(
        framing::decode_known::<ControllerMsg>(&framing::to_vec(&ControllerMsg::ModuleBulk(
            data.clone()
        )))
        .unwrap()
        .lane(),
        SessionLane::Bulk
    );

    for (direction, wire) in [
        ("HostMsg", framing::to_vec(&HostMsg::ModuleControl(open))),
        (
            "HostMsg",
            framing::to_vec(&HostMsg::ModuleBulk(data.clone())),
        ),
        (
            "ControllerMsg",
            framing::to_vec(&ControllerMsg::ModuleControl(accept)),
        ),
        (
            "ControllerMsg",
            framing::to_vec(&ControllerMsg::ModuleBulk(data)),
        ),
    ] {
        let parsed = parse_envelope_message(&wire).unwrap();
        let expected = if direction == "HostMsg" {
            MessageDirection::Host
        } else {
            MessageDirection::Controller
        };
        assert_eq!(parsed.direction, expected);
    }
}

#[test]
fn header_always_writes_eight_elements_with_explicit_nulls() {
    let bare = header(1, EnvelopeKind::Close, 1, 1, 1);
    let wire = framing::to_vec(&bare);
    assert_eq!(wire[0], 0x88);
    assert_eq!(hex(&wire), "880104010101f6f6f6");

    let mut with_all = header(60_000, EnvelopeKind::Accept, 2, 7, 9);
    with_all.negotiated = Some(Negotiated {
        selected_wire: 2,
        read_only: true,
        expires_in_secs: Some(60),
        subsession_limit: 4,
    });
    with_all.refuse_reason = Some(14);
    with_all.payload = Some(vec![0xde, 0xad]);
    let wire = framing::to_vec(&with_all);
    assert_eq!(wire[0], 0x88);
    let decoded: EnvelopeHeader = framing::decode_known(&wire).unwrap();
    assert_eq!(decoded, with_all);
}

#[test]
fn short_header_arrays_read_missing_tail_as_null() {
    let full = hex(&framing::to_vec(&header(7, EnvelopeKind::Data, 1, 3, 1)));
    // 8-element header is `88 ...`; truncate to 5, 6 and 7 elements.
    let elements = ["1807", "03", "01", "03", "01", "f6", "f6", "f6"];
    for len in 5..=7 {
        let mut raw = vec![0x80 | len as u8];
        for element in &elements[..len] {
            raw.extend_from_slice(
                &(0..element.len())
                    .step_by(2)
                    .map(|i| u8::from_str_radix(&element[i..i + 2], 16).unwrap())
                    .collect::<Vec<_>>(),
            );
        }
        let decoded: EnvelopeHeader = framing::decode_known(&raw).unwrap();
        assert!(decoded.negotiated.is_none());
        assert!(decoded.refuse_reason.is_none());
        assert!(decoded.payload.is_none());
        assert_eq!(hex(&framing::to_vec(&decoded)), full);
    }
}

#[test]
fn header_tail_elements_after_eight_are_skipped() {
    let mut raw = framing::to_vec(&header(7, EnvelopeKind::Data, 1, 3, 1));
    raw[0] = 0x8a;
    raw.extend_from_slice(&[0x05, 0x43, 1, 2, 3]);
    let mut message = Vec::new();
    Encoder::new(&mut message)
        .array(2)
        .unwrap()
        .u16(29)
        .unwrap()
        .array(1)
        .unwrap();
    message.extend_from_slice(&raw);
    let parsed = parse_envelope_message(&message).unwrap();
    assert_eq!(parsed.header.kind, EnvelopeKind::Data);
}

fn raw_message(variant: u16, header_bytes: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    Encoder::new(&mut out)
        .array(2)
        .unwrap()
        .u16(variant)
        .unwrap()
        .array(1)
        .unwrap();
    out.extend_from_slice(header_bytes);
    out
}

#[test]
fn malformed_and_short_headers_are_classified_for_disposition() {
    let mut malformed = raw_message(29, &[0x88, 0x05]);
    assert!(matches!(
        parse_envelope_message(&malformed),
        Err(EnvelopeParseError::MalformedHeader(_))
    ));
    malformed = raw_message(29, &[0xbf, 0xff]);
    assert!(matches!(
        parse_envelope_message(&malformed),
        Err(EnvelopeParseError::MalformedHeader(_))
    ));

    let short = raw_message(29, &[0x84, 0x00, 0x00, 0x01, 0x01]);
    assert_eq!(
        parse_envelope_message(&short),
        Err(EnvelopeParseError::ShortHeader(4))
    );
    let empty = raw_message(25, &[0x80]);
    assert_eq!(
        parse_envelope_message(&empty),
        Err(EnvelopeParseError::ShortHeader(0))
    );

    let unknown_kind = raw_message(29, &{
        let mut raw = framing::to_vec(&header(1, EnvelopeKind::Open, 1, 1, 1));
        raw[2] = 5;
        raw
    });
    assert_eq!(
        parse_envelope_message(&unknown_kind),
        Err(EnvelopeParseError::UnknownKind(5))
    );
    assert!(framing::decode::<HostMsg>(&unknown_kind).is_err());
    assert!(matches!(
        HostMsg::decode_session(&unknown_kind).unwrap(),
        SessionDecoded::Discarded(d) if d.variant == 29 && d.audit == DiscardAudit::Module
    ));

    assert!(matches!(
        parse_envelope_message(&raw_message(31, &[0x88])),
        Err(EnvelopeParseError::NotEnvelopeVariant(31))
    ));
}

#[test]
fn malformed_envelope_payload_shapes_are_discarded_with_module_audit() {
    let malformed: &[&[u8]] = &[
        &[0x80],
        &[0x84, 0x00, 0x00, 0x01, 0x01],
        &[0x88, 0x00, 0x00, 0x01, 0x01, 0x01, 0xf6, 0xf6],
    ];
    for payload in malformed {
        for variant in [29u16, 30] {
            let wire = raw_message(variant, payload);
            match HostMsg::decode_session(&wire).unwrap() {
                SessionDecoded::Discarded(discarded) => {
                    assert_eq!(discarded.variant, i64::from(variant));
                    assert_eq!(discarded.audit, DiscardAudit::Module);
                    assert!(matches!(discarded.message, "ModuleControl" | "ModuleBulk"));
                }
                other => panic!("expected discard for HostMsg {variant}: {other:?}"),
            }
        }
        for variant in [25u16, 26] {
            let wire = raw_message(variant, payload);
            match ControllerMsg::decode_session(&wire).unwrap() {
                SessionDecoded::Discarded(discarded) => {
                    assert_eq!(discarded.variant, i64::from(variant));
                    assert_eq!(discarded.audit, DiscardAudit::Module);
                }
                other => panic!("expected discard for ControllerMsg {variant}: {other:?}"),
            }
        }
    }
}

#[test]
fn open_payload_must_be_a_canonical_definite_map() {
    assert!(open_payload_is_valid(Some(&[0xa0])));
    assert!(!open_payload_is_valid(None));
    assert!(!open_payload_is_valid(Some(&[])));
    assert!(!open_payload_is_valid(Some(&[0x80])));
    assert!(!open_payload_is_valid(Some(&[0x01])));

    // {"a": 1}
    assert!(is_canonical_cbor_map(&[0xa1, 0x61, b'a', 0x01]));
    // {"bb": 1, "a": 2} fails ordering (longer key first).
    assert!(!is_canonical_cbor_map(&[
        0xa2, 0x62, b'b', b'b', 0x01, 0x61, b'a', 0x02,
    ]));
    // {"a": 1, "a": 2} duplicates fail.
    assert!(!is_canonical_cbor_map(&[
        0xa2, 0x61, b'a', 0x01, 0x61, b'a', 0x02,
    ]));
    // Indefinite-length map fails.
    assert!(!is_canonical_cbor_map(&[0xbf, 0x61, b'a', 0x01, 0xff,]));
    // Trailing byte after a valid map fails.
    assert!(!is_canonical_cbor_map(&[0xa0, 0x00]));
    // Non-text key fails.
    assert!(!is_canonical_cbor_map(&[0xa1, 0x01, 0x02]));
    // Non-minimal integer key length / value encoding fails.
    assert!(!is_canonical_cbor_map(&[0xa1, 0x61, b'a', 0x18, 0x01]));

    // Depth 4 nested maps are allowed; depth 5 is rejected.
    let mut depth4 = vec![0xa1, 0x61, b'a', 0x01];
    for _ in 0..3 {
        let mut next = vec![0xa1, 0x61, b'a'];
        next.extend_from_slice(&depth4);
        depth4 = next;
    }
    assert!(is_canonical_cbor_map(&depth4));
    let mut depth5 = vec![0xa1, 0x61, b'a'];
    depth5.extend_from_slice(&depth4);
    assert!(!is_canonical_cbor_map(&depth5));

    // Arrays inside maps count as nested containers; definite-length arrays are allowed.
    assert!(is_canonical_cbor_map(&[0xa1, 0x61, b'a', 0x82, 0x01, 0x02]));
    assert!(!is_canonical_cbor_map(&[
        0xa1, 0x61, b'a', 0x9f, 0x01, 0xff,
    ]));
}

#[test]
fn close_payload_and_refuse_reason_normalization_match_appendix_g() {
    assert_eq!(parse_close_payload(None), ClosePayload::Absent);
    assert_eq!(
        parse_close_payload(Some(b"temporarily_unavailable")),
        ClosePayload::Reason(14)
    );
    assert_eq!(
        parse_close_payload(Some(b"not_included")),
        ClosePayload::Reason(1)
    );
    assert_eq!(
        parse_close_payload(Some(b"unknown")),
        ClosePayload::Reason(14)
    );
    assert_eq!(parse_close_payload(Some(&[0xff])), ClosePayload::Reason(14));
    assert_eq!(
        parse_close_payload(Some(b"peer_unsupported-trailing")),
        ClosePayload::Reason(14)
    );
    assert_eq!(
        parse_close_payload(Some(&[b'a'; 64])),
        ClosePayload::Reason(14)
    );

    for (code, name) in [
        (1u8, "not_included"),
        (2, "disabled_local"),
        (3, "dependency_unavailable"),
        (4, "policy_denied"),
        (5, "approval_denied"),
        (6, "entitlement_required"),
        (7, "entitlement_expired"),
        (8, "peer_unsupported"),
        (9, "platform_unavailable"),
        (10, "module_busy"),
        (11, "session_mode_forbidden"),
        (12, "quota_exceeded"),
        (13, "audit_unavailable"),
        (14, "temporarily_unavailable"),
    ] {
        assert_eq!(reason_name(code), Some(name));
        assert_eq!(reason_code_from_name(name), Some(code));
    }
    assert_eq!(normalize_refuse_reason(0), 14);
    assert_eq!(normalize_refuse_reason(15), 14);
    assert_eq!(normalize_refuse_reason(12), 14);
    for code in 1..=14u8 {
        if code != 12 {
            assert_eq!(normalize_refuse_reason(code), code);
        }
    }
}

#[test]
fn envelope_kind_and_lane_assignment_stays_frozen() {
    assert_eq!(EnvelopeKind::Open.as_u8(), 0);
    assert_eq!(EnvelopeKind::Accept.as_u8(), 1);
    assert_eq!(EnvelopeKind::Refuse.as_u8(), 2);
    assert_eq!(EnvelopeKind::Data.as_u8(), 3);
    assert_eq!(EnvelopeKind::Close.as_u8(), 4);
    for kind in [
        EnvelopeKind::Open,
        EnvelopeKind::Accept,
        EnvelopeKind::Refuse,
        EnvelopeKind::Close,
    ] {
        assert!(kind.is_control());
        assert!(!kind.is_bulk());
    }
    assert!(EnvelopeKind::Data.is_bulk());
    assert!(!EnvelopeKind::Data.is_control());
    assert_eq!(EnvelopeKind::from_u8(5), None);
    assert_eq!(EnvelopeHeader::WIRE_LEN, 8);

    // A header parser rejects an unknown kind even when the wrapper is otherwise valid.
    let mut raw = framing::to_vec(&header(1, EnvelopeKind::Open, 1, 1, 1));
    raw[2] = 9;
    assert!(minicbor::decode::<EnvelopeHeader>(&raw).is_err());
}
