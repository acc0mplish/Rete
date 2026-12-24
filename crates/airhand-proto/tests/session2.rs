//! M0-23: SESSION 2 approval/refusal codecs, append encoding freeze, and the
//! twelve-row PRD-2 appendix D golden table.

use std::fs;
use std::path::PathBuf;

use airhand_proto::capability::{
    ApprovalCancel, ApprovalNotice, DiscardAudit, ModuleRefusal, SessionDecoded,
};
use airhand_proto::framing;
use airhand_proto::handshake::{
    ControllerIntro, DeviceAction, ExtensionPosition, HostVerdict, Refusal, RoutePolicy,
    SessionMode,
};
use airhand_proto::minicbor::Encoder;
use airhand_proto::session::{ControllerMsg, HostMsg, QualitySettings};

const CAPS: &[u8] = &[0x81, 0x86, 1, 1, 1, 2, 0, 0];

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn unhex(text: &str) -> Vec<u8> {
    (0..text.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&text[i..i + 2], 16).unwrap())
        .collect()
}

fn notice() -> ApprovalNotice {
    ApprovalNotice {
        request_id: [0x11; 16],
        extension_id: 12,
        subsession_id: 7,
        approval_generation: 1,
        terminal_id: 42,
        state: 1,
    }
}

fn cancel() -> ApprovalCancel {
    ApprovalCancel {
        request_id: [0x22; 16],
        extension_id: 1003,
    }
}

fn refusal() -> ModuleRefusal {
    ModuleRefusal {
        extension_id: 1003,
        subsession_id: 7,
        terminal_id: 42,
        reason: 5,
    }
}

fn intro() -> ControllerIntro {
    ControllerIntro {
        version: 1,
        name: "ctl".into(),
        os: "test".into(),
        settings: QualitySettings::default(),
        audio: true,
        view: vec![],
        privacy: false,
        mode: SessionMode::Desktop,
        route: None,
        extension_position: None,
        session_range: None,
        capabilities: None,
    }
}

fn verdict(version: u16, refused: Option<Refusal>) -> HostVerdict {
    HostVerdict {
        version,
        refused,
        selected_session_version: None,
        capabilities: None,
    }
}

fn appendix_d_rows() -> Vec<(String, u16, String, String)> {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../docs/prd/PRD-2-protocol.md");
    let prd = fs::read_to_string(path).unwrap();
    let section = prd
        .split("## 부록 D.")
        .nth(1)
        .unwrap()
        .split("## 부록 F.")
        .next()
        .unwrap();
    let mut rows = Vec::new();
    for line in section.lines() {
        let cells: Vec<String> = line
            .trim()
            .trim_matches('|')
            .split('|')
            .map(|c| c.trim().trim_matches('`').to_string())
            .collect();
        if cells.len() == 4
            && (cells[0] == "HostMsg" || cells[0] == "ControllerMsg")
            && let Ok(number) = cells[1].parse::<u16>()
        {
            rows.push((cells[0].clone(), number, cells[2].clone(), cells[3].clone()));
        }
    }
    rows
}

#[test]
fn appendix_d_golden_table_tracks_all_twelve_rows() {
    let expected = appendix_d_rows();
    assert_eq!(expected.len(), 12);
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/golden/appendix_d.json");
    let doc: serde_json::Value = serde_json::from_str(&fs::read_to_string(path).unwrap()).unwrap();
    let rows = doc["rows"].as_array().unwrap();
    assert_eq!(rows.len(), 12, "appendix D table must list every row");
    let mut seen = Vec::new();
    for row in rows {
        let direction = row["direction"].as_str().unwrap().to_string();
        let number = u16::try_from(row["number"].as_u64().unwrap()).unwrap();
        let variant = row["variant"].as_str().unwrap().to_string();
        let lane = row["lane"].as_str().unwrap().to_string();
        let owner = row["owner"].as_str().expect("row needs an owner");
        let expected_owner = match (direction.as_str(), number) {
            ("HostMsg", 29 | 30) | ("ControllerMsg", 25 | 26) => "M0-15",
            ("HostMsg", 31) | ("ControllerMsg", 27) => "M0-13",
            _ => "M0-23",
        };
        assert_eq!(owner, expected_owner, "{direction} {number} owner");
        match &row["golden"] {
            serde_json::Value::Null => {
                assert_ne!(owner, "M0-23", "M0-23 rows must pin golden bytes");
            }
            serde_json::Value::String(s) => {
                assert!(unhex(s).len() > 2);
            }
            _ => panic!("golden must be hex or null"),
        }
        seen.push((direction, number, variant, lane));
    }
    seen.sort();
    let mut expected = expected;
    expected.sort();
    assert_eq!(seen, expected, "table must match PRD-2 appendix D exactly");
}

#[test]
fn approval_and_refusal_golden_bytes_match_appendix_d_table() {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/golden/appendix_d.json");
    let doc: serde_json::Value = serde_json::from_str(&fs::read_to_string(path).unwrap()).unwrap();
    let golden = |direction: &str, number: u16| -> String {
        doc["rows"]
            .as_array()
            .unwrap()
            .iter()
            .find(|r| r["direction"] == direction && r["number"] == number)
            .and_then(|r| r["golden"].as_str())
            .unwrap_or_else(|| panic!("missing golden for {direction} {number}"))
            .to_string()
    };

    let cases = [
        (
            "HostMsg",
            32,
            framing::to_vec(&HostMsg::ApprovalNotice(notice())),
        ),
        (
            "HostMsg",
            33,
            framing::to_vec(&HostMsg::ModuleRefusal(refusal())),
        ),
        (
            "HostMsg",
            34,
            framing::to_vec(&HostMsg::ApprovalCancel(cancel())),
        ),
        (
            "ControllerMsg",
            28,
            framing::to_vec(&ControllerMsg::ApprovalCancel(cancel())),
        ),
        (
            "ControllerMsg",
            29,
            framing::to_vec(&ControllerMsg::ApprovalNotice(notice())),
        ),
        (
            "ControllerMsg",
            30,
            framing::to_vec(&ControllerMsg::ModuleRefusal(refusal())),
        ),
    ];
    for (direction, number, wire) in cases {
        assert_eq!(
            hex(&wire),
            golden(direction, number),
            "{direction} {number}"
        );
    }

    for wire in [
        framing::to_vec(&HostMsg::ApprovalNotice(notice())),
        framing::to_vec(&HostMsg::ModuleRefusal(refusal())),
        framing::to_vec(&HostMsg::ApprovalCancel(cancel())),
    ] {
        let msg: HostMsg = framing::decode_known(&wire).unwrap();
        assert_eq!(framing::to_vec(&msg), wire);
    }
    for wire in [
        framing::to_vec(&ControllerMsg::ApprovalCancel(cancel())),
        framing::to_vec(&ControllerMsg::ApprovalNotice(notice())),
        framing::to_vec(&ControllerMsg::ModuleRefusal(refusal())),
    ] {
        let msg: ControllerMsg = framing::decode_known(&wire).unwrap();
        assert_eq!(framing::to_vec(&msg), wire);
    }
}

#[test]
fn approval_and_refusal_messages_use_the_control_lane() {
    let msgs: [(&str, HostMsg); 3] = [
        ("ApprovalNotice", HostMsg::ApprovalNotice(notice())),
        ("ModuleRefusal", HostMsg::ModuleRefusal(refusal())),
        ("ApprovalCancel", HostMsg::ApprovalCancel(cancel())),
    ];
    for (name, msg) in msgs {
        assert_eq!(msg.lane(), airhand_proto::SessionLane::Control, "{name}");
    }
    let msgs: [(&str, ControllerMsg); 3] = [
        ("ApprovalCancel", ControllerMsg::ApprovalCancel(cancel())),
        ("ApprovalNotice", ControllerMsg::ApprovalNotice(notice())),
        ("ModuleRefusal", ControllerMsg::ModuleRefusal(refusal())),
    ];
    for (name, msg) in msgs {
        assert_eq!(msg.lane(), airhand_proto::SessionLane::Control, "{name}");
    }
}

fn pinned_intro(range: bool, caps: Option<&[u8]>) -> ControllerIntro {
    let mut i = intro();
    i.version = 2;
    i.session_range = range.then_some([2, 3]);
    i.capabilities = caps.map(<[u8]>::to_vec);
    i
}

#[test]
fn intro_and_verdict_match_m0_22_pinned_bytes() {
    let settings = "85181e190fa0190438f500";
    let fields = [(true, false), (false, true), (true, true), (false, false)];
    let intro_tails = [
        "820203f6",
        "f6488186010101020000",
        "820203488186010101020000",
        "f6f6",
    ];
    for ((range, caps), tail) in fields.into_iter().zip(intro_tails) {
        assert_eq!(
            hex(&framing::to_vec(&pinned_intro(range, caps.then_some(CAPS)))),
            format!("8c026363746c6474657374{settings}f580f4f4f6f6{tail}"),
        );
    }
    for ((selected, caps), tail) in fields.into_iter().zip([
        "02f6",
        "f6488186010101020000",
        "02488186010101020000",
        "f6f6",
    ]) {
        let mut v = verdict(2, None);
        v.selected_session_version = selected.then_some(2);
        v.capabilities = caps.then_some(CAPS.to_vec());
        assert_eq!(hex(&framing::to_vec(&v)), format!("8402f6{tail}"));
    }
}

#[test]
fn controller_intro_is_always_twelve_elements_with_explicit_defaults() {
    let modes = [
        SessionMode::Desktop,
        SessionMode::Terminal,
        SessionMode::Application,
        SessionMode::ViewOnly,
        SessionMode::Extension(airhand_proto::handshake::ExtensionResolution {
            width: 1080,
            height: 1920,
        }),
        SessionMode::DeviceAction(DeviceAction::Restart),
    ];
    for privacy in [false, true] {
        for mode in modes {
            for route in [None, Some(RoutePolicy::RelayOnly)] {
                for extension_position in [None, Some(ExtensionPosition::Left)] {
                    for range in [None, Some([2, 3])] {
                        for caps in [None, Some(vec![1, 2, 3])] {
                            let mut i = intro();
                            i.privacy = privacy;
                            i.mode = mode;
                            i.route = route;
                            i.extension_position = extension_position;
                            i.session_range = range;
                            i.capabilities = caps.clone();
                            let wire = framing::to_vec(&i);
                            assert_eq!(wire[0], 0x8c, "intro must be a 12-element array");
                            let back: ControllerIntro = framing::decode_known(&wire).unwrap();
                            assert_eq!(back, i);
                            assert_eq!(framing::to_vec(&back), wire);
                        }
                    }
                }
            }
        }
    }
}

#[test]
fn host_verdict_is_always_four_elements_and_refusals_ignore_append_fields() {
    let mut accepted = verdict(2, None);
    accepted.selected_session_version = Some(2);
    accepted.capabilities = Some(CAPS.to_vec());
    let wire = framing::to_vec(&accepted);
    assert_eq!(wire[0], 0x84);
    assert_eq!(hex(&wire), "8402f602488186010101020000");
    assert_eq!(
        framing::decode_known::<HostVerdict>(&wire).unwrap(),
        accepted
    );

    // Both encoders drop selected/capabilities on a refused verdict.
    let mut refused = verdict(2, Some(Refusal::Incompatible));
    refused.selected_session_version = Some(2);
    refused.capabilities = Some(CAPS.to_vec());
    assert_eq!(hex(&framing::to_vec(&refused)), "840200f6f6");
    assert_eq!(
        framing::to_vec(&verdict(1, Some(Refusal::PairingRequired)))[0],
        0x84
    );

    // And a refused verdict received with both append fields ignores them.
    let wire = unhex("84020002488186010101020000");
    let decoded: HostVerdict = framing::decode_known(&wire).unwrap();
    assert_eq!(decoded.version, 2);
    assert_eq!(decoded.refused, Some(Refusal::Incompatible));
    assert_eq!(decoded.selected_session_version, None);
    assert_eq!(decoded.capabilities, None);
}

#[test]
fn short_arrays_decode_with_tail_defaults() {
    let cases = [
        (
            "8601625043615785181e190fa0190438f500f580",
            false,
            SessionMode::Desktop,
            None,
        ),
        (
            "8701625043615785181e190fa0190438f500f580f5",
            true,
            SessionMode::Desktop,
            None,
        ),
        (
            "8801625043615785181e190fa0190438f500f480f4f5",
            false,
            SessionMode::Terminal,
            None,
        ),
        (
            "8801625043615785181e190fa0190438f500f480f402",
            false,
            SessionMode::Application,
            None,
        ),
        (
            "8801625043615785181e190fa0190438f500f580f403",
            false,
            SessionMode::ViewOnly,
            None,
        ),
        (
            "8a01625043615785181e190fa0190438f500f580f48304190438190780f601",
            false,
            SessionMode::Extension(airhand_proto::handshake::ExtensionResolution {
                width: 1080,
                height: 1920,
            }),
            Some(ExtensionPosition::Left),
        ),
    ];
    for (wire, privacy, mode, position) in cases {
        let decoded: ControllerIntro = framing::decode_known(&unhex(wire)).unwrap();
        assert_eq!(decoded.privacy, privacy);
        assert_eq!(decoded.mode, mode);
        assert_eq!(decoded.extension_position, position);
        assert_eq!(decoded.route, None);
        assert_eq!(decoded.session_range, None);
        assert_eq!(decoded.capabilities, None);
    }

    // A short legacy array can still carry route at position 8.
    let route_wire = unhex("8901625043615785181e190fa0190438f500f480f4f501");
    let decoded: ControllerIntro = framing::decode_known(&route_wire).unwrap();
    assert_eq!(decoded.mode, SessionMode::Terminal);
    assert_eq!(decoded.route, Some(RoutePolicy::PreferDirect));

    let v: HostVerdict = framing::decode_known(&unhex("8101")).unwrap();
    assert_eq!(v, verdict(1, None));
    let v: HostVerdict = framing::decode_known(&unhex("820101")).unwrap();
    assert_eq!(v, verdict(1, Some(Refusal::PairingRequired)));
    let v: HostVerdict = framing::decode_known(&unhex("8302f602")).unwrap();
    assert_eq!(
        v,
        HostVerdict {
            version: 2,
            refused: None,
            selected_session_version: Some(2),
            capabilities: None,
        }
    );

    // Required leading fields cannot be omitted.
    assert!(framing::decode_known::<ControllerIntro>(&[0x85, 1]).is_err());
    assert!(framing::decode_known::<HostVerdict>(&[0x80]).is_err());
}

fn wrap(variant: u16, payload: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    let mut e = Encoder::new(&mut out);
    e.array(2).unwrap().u16(variant).unwrap().array(1).unwrap();
    out.extend_from_slice(payload);
    out
}

#[test]
fn malformed_payload_shapes_discard_only_the_message() {
    // payload arrays with wrong arity or wrong element types
    let malformed: &[&[u8]] = &[
        &[0x80],                                                    // empty array
        &[0x81, 0x00],                                              // one element
        &[0x85, 0x50, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], // short notice
        &[0x82, 0x61, b'x', 0x0c], // wrong first element type for cancel
        &[0x84, 0x0c, 0x07, 0x18, 0x2a, 0xf5], // bool reason for refusal
    ];
    for payload in malformed {
        for (variant, message, audit) in [
            (32u16, "ApprovalNotice", DiscardAudit::Approval),
            (33, "ModuleRefusal", DiscardAudit::Module),
            (34, "ApprovalCancel", DiscardAudit::Approval),
        ] {
            let wire = wrap(variant, payload);
            match HostMsg::decode_session(&wire).unwrap() {
                SessionDecoded::Discarded(d) => {
                    assert_eq!(d.variant, i64::from(variant));
                    assert_eq!(d.message, message);
                    assert_eq!(d.audit, audit);
                    assert_eq!(
                        d.audit.as_str(),
                        if audit == DiscardAudit::Approval {
                            "approval"
                        } else {
                            "module"
                        }
                    );
                }
                other => panic!("expected discard for HostMsg {variant}: {other:?}"),
            }
        }
        for (variant, message, audit) in [
            (28u16, "ApprovalCancel", DiscardAudit::Approval),
            (29, "ApprovalNotice", DiscardAudit::Approval),
            (30, "ModuleRefusal", DiscardAudit::Module),
        ] {
            let wire = wrap(variant, payload);
            match ControllerMsg::decode_session(&wire).unwrap() {
                SessionDecoded::Discarded(d) => {
                    assert_eq!(d.variant, i64::from(variant));
                    assert_eq!(d.message, message);
                    assert_eq!(d.audit, audit);
                }
                other => panic!("expected discard for ControllerMsg {variant}: {other:?}"),
            }
        }
    }

    // Wrong arity for each payload array specifically.
    let notice_too_long = [
        0x87, 0x50, 0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x11,
        0x11, 0x11, 0x11, 0x0c, 0x07, 0x01, 0x18, 0x2a, 0x01, 0x00,
    ];
    assert!(matches!(
        HostMsg::decode_session(&wrap(32, &notice_too_long)).unwrap(),
        SessionDecoded::Discarded(d) if d.message == "ApprovalNotice"
    ));
    let cancel_too_short = [0x81, 0x50];
    assert!(matches!(
        ControllerMsg::decode_session(&wrap(28, &cancel_too_short)).unwrap(),
        SessionDecoded::Discarded(d) if d.message == "ApprovalCancel"
    ));
    let refusal_too_long = [0x85, 0x0c, 0x07, 0x18, 0x2a, 0x05, 0x00];
    assert!(matches!(
        HostMsg::decode_session(&wrap(33, &refusal_too_long)).unwrap(),
        SessionDecoded::Discarded(d) if d.message == "ModuleRefusal"
    ));

    // The single-field wrapper must be exactly `[variant, [payload]]`.
    let mut extra_wrapper = Vec::new();
    let mut e = Encoder::new(&mut extra_wrapper);
    e.array(2).unwrap().u16(32).unwrap().array(2).unwrap();
    extra_wrapper.extend_from_slice(&unhex("8650111111111111111111111111111111110c0701182a01"));
    extra_wrapper.push(0);
    assert!(matches!(
        HostMsg::decode_session(&extra_wrapper).unwrap(),
        SessionDecoded::Discarded(d) if d.message == "ApprovalNotice"
    ));

    // Unknown variants still skip, and malformed existing variants still fail the message.
    // Variants 29-31 are declared placeholders from M0-05 (codecs owned by M0-15/M0-13).
    assert!(matches!(
        HostMsg::decode_session(&wrap(35, &[0x80])).unwrap(),
        SessionDecoded::Unknown(35)
    ));
    assert!(HostMsg::decode_session(&wrap(8, &[0x81, 0x05])).is_err());
}
