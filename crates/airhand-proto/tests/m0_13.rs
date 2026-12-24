//! M0-13: capability advertisement codec, budgets, canonicalization,
//! CapabilityUpdate golden rows, and generation-side gate tests.

use std::fs;
use std::path::PathBuf;

use airhand_proto::advertisement::{
    AdvertiseRole, AdvertisedItem, Advertisement, AdvertisementError, AdvertisementTracker,
    CapabilitySender, CapabilityUpdate, MAX_ADVERTISED_MODULES, MAX_ADVERTISEMENT_BYTES,
    UpdateError, UpdateOutcome, decode_controller_advertisement, decode_host_advertisement,
    validate_handshake_payload,
};
use airhand_proto::capability::{DiscardAudit, SessionDecoded};
use airhand_proto::framing;
use airhand_proto::handshake::{
    ControllerIntro, HostVerdict, MAX_MSG, Pattern, Refusal, SessionMode,
};
use airhand_proto::session::{ControllerMsg, HostMsg, QualitySettings};

fn unhex(text: &str) -> Vec<u8> {
    (0..text.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&text[i..i + 2], 16).unwrap())
        .collect()
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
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

fn raw_item(ext: u16, min: u16, max: u16, roles: u8, ah: u16, ac: u16) -> Vec<u8> {
    let mut out = vec![0x86];
    for value in [ext, min, max, u16::from(roles), ah, ac] {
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

fn controller_item() -> AdvertisedItem {
    AdvertisedItem {
        extension_id: 1,
        wire_min: 1,
        wire_max: 1,
        roles: 2,
        actions_host: 0,
        actions_controller: 0,
    }
}

fn caps_controller_one() -> Vec<u8> {
    unhex("8186010101020000")
}

#[test]
fn golden_vectors_are_written_independently_from_appendix_f() {
    // Empty advertisement: empty array.
    assert_eq!(Advertisement::empty().encode().unwrap(), [0x80]);
    assert_eq!(
        decode_host_advertisement(&[0x80]).unwrap(),
        Advertisement::empty()
    );

    // One host item [1, 1, 1, 1, 2, 0].
    let one = unhex("8186010101010200");
    let decoded = decode_host_advertisement(&one).unwrap();
    assert_eq!(
        decoded,
        Advertisement {
            items: vec![AdvertisedItem {
                extension_id: 1,
                wire_min: 1,
                wire_max: 1,
                roles: 1,
                actions_host: 2,
                actions_controller: 0,
            }]
        }
    );
    assert_eq!(decoded.encode().unwrap(), one);

    // Two items exercising 16-bit CBOR encodings.
    let two = unhex("8286010101010200861903eb19010019012c010700");
    let decoded = decode_host_advertisement(&two).unwrap();
    assert_eq!(
        decoded.items,
        vec![
            AdvertisedItem {
                extension_id: 1,
                wire_min: 1,
                wire_max: 1,
                roles: 1,
                actions_host: 2,
                actions_controller: 0,
            },
            AdvertisedItem {
                extension_id: 1003,
                wire_min: 256,
                wire_max: 300,
                roles: 1,
                actions_host: 7,
                actions_controller: 0,
            },
        ]
    );
    assert_eq!(decoded.encode().unwrap(), two);

    // Seed-derived host/controller Windows advertisements, independently
    // encoded from the M0-04 seed table.
    let host_hex = concat!(
        "918601010101020086020101010100860301010101008604010101010086050101010300",
        "86060101010300860701010103008608010101030086090101010300860a0101010300",
        "860b0101010300860c010101070086100101010300861903eb0101010700861903ee010101",
        "0300861903ef0101010300861903f10101010700"
    );
    let host = decode_host_advertisement(&unhex(host_hex)).unwrap();
    assert_eq!(host.items.len(), 17);
    assert_eq!(host.items[0].extension_id, 1);
    assert_eq!(host.items[11].extension_id, 12);
    assert_eq!(host.items[11].actions_host, 7);
    assert_eq!(host.items.last().unwrap().extension_id, 1009);
    assert_eq!(hex(&host.encode().unwrap()), host_hex);

    let controller_hex = concat!(
        "8a8601010102000186020101020002860301010200028604010102000286090101020003",
        "860a0101020003860b010102000386100101020003861903ef0101020003861903f00101",
        "020003"
    );
    let controller = decode_controller_advertisement(&unhex(controller_hex)).unwrap();
    assert_eq!(controller.items.len(), 10);
    assert!(
        controller
            .items
            .iter()
            .all(|item| item.roles == 2 && item.actions_host == 0)
    );
    assert_eq!(hex(&controller.encode().unwrap()), controller_hex);
}

#[test]
fn decoding_rejects_duplicates_and_order_violations() {
    let duplicate = raw_ad(&[raw_item(1, 1, 1, 1, 2, 0), raw_item(1, 1, 2, 1, 2, 0)]);
    assert_eq!(
        decode_host_advertisement(&duplicate),
        Err(AdvertisementError::DuplicateExtensionId(1))
    );

    let unsorted = raw_ad(&[raw_item(2, 1, 1, 1, 1, 0), raw_item(1, 1, 1, 1, 1, 0)]);
    assert_eq!(
        decode_host_advertisement(&unsorted),
        Err(AdvertisementError::UnsortedExtensionIds)
    );
}

#[test]
fn decoding_enforces_module_byte_and_shape_budgets() {
    let mut items = Vec::new();
    for ext in 1..=MAX_ADVERTISED_MODULES as u16 {
        items.push(raw_item(ext, 1, 1, 1, 1, 0));
    }
    assert!(decode_host_advertisement(&raw_ad(&items)).is_ok());
    items.push(raw_item(100, 1, 1, 1, 1, 0));
    assert_eq!(
        decode_host_advertisement(&raw_ad(&items)),
        Err(AdvertisementError::TooManyModules)
    );

    let mut too_large = vec![0u8; MAX_ADVERTISEMENT_BYTES + 1];
    too_large[0] = 0x80;
    assert_eq!(
        decode_host_advertisement(&too_large),
        Err(AdvertisementError::TooLarge)
    );
    // At the exact byte budget the parser runs (and rejects non-canonical
    // content) instead of returning the budget error.
    let mut at_budget = vec![0u8; MAX_ADVERTISEMENT_BYTES];
    at_budget[0] = 0x80;
    assert_eq!(
        decode_host_advertisement(&at_budget),
        Err(AdvertisementError::TrailingBytes)
    );

    assert_eq!(
        decode_host_advertisement(&[0x81, 0x85, 1, 1, 1, 1, 2]),
        Err(AdvertisementError::InvalidItemShape)
    );
    assert_eq!(
        decode_host_advertisement(&[0x81, 0x86, 0x41, 0, 1, 1, 1, 2, 0]),
        Err(AdvertisementError::NonCanonical)
    );
    assert_eq!(
        decode_host_advertisement(&[0x9f, 0xff]),
        Err(AdvertisementError::NonCanonical)
    );
    assert_eq!(
        decode_host_advertisement(&[0x81, 0x86, 0x18, 1, 1, 1, 1, 2, 0]),
        Err(AdvertisementError::NonCanonical)
    );
    assert_eq!(
        decode_host_advertisement(&[0x80, 0x00]),
        Err(AdvertisementError::TrailingBytes)
    );
    assert!(AdvertisementError::TooLarge.maps_to_peer_unsupported());
}

#[test]
fn decoding_ignores_invalid_unknown_and_role_filtered_items() {
    let ignored = raw_ad(&[
        raw_item(1, 1, 1, 0, 1, 0),    // roles = 0
        raw_item(2, 1, 1, 3, 0, 1),    // both roles set
        raw_item(3, 1, 1, 5, 1, 0),    // undefined role bit
        raw_item(4, 0, 1, 1, 1, 0),    // wire_min = 0
        raw_item(5, 2, 1, 1, 1, 0),    // wire_min > wire_max
        raw_item(6, 1, 1, 2, 0, 1),    // controller item in host advertisement
        raw_item(7, 1, 1, 1, 1, 1),    // opposite action bitset nonzero
        raw_item(13, 1, 1, 1, 1, 0),   // tombstone id
        raw_item(9999, 1, 1, 1, 1, 0), // unknown id
    ]);
    assert_eq!(
        decode_host_advertisement(&ignored).unwrap(),
        Advertisement::empty()
    );

    // Role filter symmetrically for controller advertisements.
    let controller_ignored = raw_ad(&[raw_item(1, 1, 1, 1, 1, 0), raw_item(2, 1, 1, 2, 1, 0)]);
    assert_eq!(
        decode_controller_advertisement(&controller_ignored).unwrap(),
        Advertisement::empty()
    );
}

#[test]
fn unknown_action_bits_are_ignored_without_rejecting_the_item() {
    // Bit 15 is not defined for any module in appendix I, but it is a legal
    // u16 bitset bit and must not reject the advertisement.
    let ad = decode_host_advertisement(&raw_ad(&[raw_item(1, 1, 1, 1, 0x8002, 0)])).unwrap();
    assert_eq!(ad.items.len(), 1);
    assert_eq!(ad.items[0].actions_host & 0x0002, 0x0002);
    assert_eq!(ad.items[0].actions_host & 0x8000, 0x8000);
    assert_eq!(ad.items[0].actions_controller, 0);
}

fn capability_update(generation: u32, capabilities: Vec<u8>) -> CapabilityUpdate {
    CapabilityUpdate {
        capability_generation: generation,
        capabilities,
    }
}

#[test]
fn capability_update_two_rows_match_m0_23_golden_table() {
    let update = capability_update(1, caps_controller_one());
    let host_wire = framing::to_vec(&HostMsg::CapabilityUpdate(update.clone()));
    let controller_wire = framing::to_vec(&ControllerMsg::CapabilityUpdate(update.clone()));
    assert_eq!(hex(&host_wire), "82181f818201488186010101020000");
    assert_eq!(hex(&controller_wire), "82181b818201488186010101020000");

    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/golden/appendix_d.json");
    let doc: serde_json::Value = serde_json::from_str(&fs::read_to_string(path).unwrap()).unwrap();
    let row = |direction: &str, number: u16| {
        doc["rows"]
            .as_array()
            .unwrap()
            .iter()
            .find(|row| row["direction"] == direction && row["number"] == number)
            .unwrap_or_else(|| panic!("missing table row {direction} {number}"))
    };
    let host_row = row("HostMsg", 31);
    assert_eq!(host_row["owner"], "M0-13");
    assert_eq!(host_row["golden"], hex(&host_wire));
    let controller_row = row("ControllerMsg", 27);
    assert_eq!(controller_row["owner"], "M0-13");
    assert_eq!(controller_row["golden"], hex(&controller_wire));

    let decoded: HostMsg = framing::decode_known(&host_wire).unwrap();
    assert_eq!(decoded.lane(), airhand_proto::SessionLane::Control);
    assert!(matches!(
        decoded,
        HostMsg::CapabilityUpdate(ref back) if *back == update
    ));
    let decoded: ControllerMsg = framing::decode_known(&controller_wire).unwrap();
    assert_eq!(decoded.lane(), airhand_proto::SessionLane::Control);
    assert!(matches!(
        decoded,
        ControllerMsg::CapabilityUpdate(ref back) if *back == update
    ));
}

fn wrap(variant: u16, payload: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    let mut e = airhand_proto::minicbor::Encoder::new(&mut out);
    e.array(2).unwrap().u16(variant).unwrap().array(1).unwrap();
    out.extend_from_slice(payload);
    out
}

#[test]
fn malformed_capability_update_discards_only_that_message() {
    let malformed: &[&[u8]] = &[
        &[],
        &[0x81],
        &[0x83, 0x01, 0x48, 0, 0, 0, 0, 0, 0, 0, 0],
        &[0x82, 0x61, b'x', 0x40],
        &[0x9f, 0x01, 0x40, 0xff],
    ];
    for payload in malformed {
        match HostMsg::decode_session(&wrap(31, payload)).unwrap() {
            SessionDecoded::Discarded(discarded) => {
                assert_eq!(discarded.variant, 31);
                assert_eq!(discarded.message, "CapabilityUpdate");
                assert_eq!(discarded.audit, DiscardAudit::Module);
            }
            other => panic!("expected HostMsg 31 discard, got {other:?}"),
        }
        match ControllerMsg::decode_session(&wrap(27, payload)).unwrap() {
            SessionDecoded::Discarded(discarded) => {
                assert_eq!(discarded.variant, 27);
                assert_eq!(discarded.message, "CapabilityUpdate");
                assert_eq!(discarded.audit, DiscardAudit::Module);
            }
            other => panic!("expected ControllerMsg 27 discard, got {other:?}"),
        }
    }

    let valid = capability_update(2, Advertisement::empty().encode().unwrap());
    assert!(matches!(
        HostMsg::decode_session(&framing::to_vec(&HostMsg::CapabilityUpdate(valid.clone())))
            .unwrap(),
        SessionDecoded::Msg(HostMsg::CapabilityUpdate(_))
    ));
    assert!(matches!(
        ControllerMsg::decode_session(&framing::to_vec(&ControllerMsg::CapabilityUpdate(valid)))
            .unwrap(),
        SessionDecoded::Msg(ControllerMsg::CapabilityUpdate(_))
    ));
}

#[test]
fn sender_generation_starts_at_zero_and_first_update_is_one() {
    let mut sender = CapabilitySender::new(AdvertiseRole::Host, Pattern::Known);
    assert_eq!(sender.initial_generation(), 0);
    assert_eq!(sender.generation(), 0);
    assert!(sender.may_send_capability_update());
    let first = sender.next_update(caps_controller_one()).unwrap();
    assert_eq!(first.capability_generation, 1);
    assert_eq!(first.capabilities, caps_controller_one());
    let second = sender
        .next_update(Advertisement::empty().encode().unwrap())
        .unwrap();
    assert_eq!(second.capability_generation, 2);
    assert_eq!(sender.generation(), 2);

    let mut pairing = CapabilitySender::new(AdvertiseRole::Controller, Pattern::Pairing);
    assert!(pairing.may_send_module_data());
    assert_eq!(
        pairing
            .next_update(Advertisement::empty().encode().unwrap())
            .unwrap()
            .capability_generation,
        1
    );
}

#[test]
fn safety_code_gate_blocks_capability_advertisement_before_confirmation() {
    let mut sender = CapabilitySender::new(AdvertiseRole::Controller, Pattern::First);
    assert_eq!(sender.initial_generation(), 0);
    assert!(sender.safety_gate_closed());
    assert!(!sender.may_send_capability_update());
    assert!(!sender.may_send_module_data());
    assert!(!sender.may_use_peer_advertisement());
    assert_eq!(
        sender.next_update(caps_controller_one()),
        Err(UpdateError::SafetyCodeUnconfirmed)
    );
    assert_eq!(sender.generation(), 0);

    sender.confirm_safety_code();
    assert!(!sender.safety_gate_closed());
    assert!(sender.may_send_capability_update());
    assert!(sender.may_send_module_data());
    assert!(sender.may_use_peer_advertisement());
    let first = sender.next_update(caps_controller_one()).unwrap();
    assert_eq!(first.capability_generation, 1);
}

#[test]
fn tracker_discards_same_or_lower_generation_and_keeps_previous_on_invalid() {
    let initial = Advertisement {
        items: vec![controller_item()],
    };
    let initial_bytes = initial.encode().unwrap();
    let mut tracker =
        AdvertisementTracker::from_initial_bytes(AdvertiseRole::Controller, &initial_bytes)
            .unwrap();
    assert_eq!(tracker.generation(), 0);
    assert_eq!(tracker.advertisement(), &initial);

    let replacement = Advertisement {
        items: vec![AdvertisedItem {
            extension_id: 2,
            wire_min: 1,
            wire_max: 1,
            roles: 2,
            actions_host: 0,
            actions_controller: 2,
        }],
    };
    let replacement_bytes = replacement.encode().unwrap();
    let applied = CapabilityUpdate {
        capability_generation: 1,
        capabilities: replacement_bytes.clone(),
    };
    assert_eq!(
        tracker.apply_update(&applied),
        UpdateOutcome::Applied {
            previous_generation: 0,
            new_generation: 1
        }
    );
    assert_eq!(tracker.generation(), 1);
    assert_eq!(tracker.advertisement(), &replacement);

    // Same generation is discarded even if the body differs.
    let same = CapabilityUpdate {
        capability_generation: 1,
        capabilities: initial_bytes.clone(),
    };
    assert_eq!(
        tracker.apply_update(&same),
        UpdateOutcome::StaleGeneration {
            current_generation: 1,
            received_generation: 1
        }
    );
    let lower = CapabilityUpdate {
        capability_generation: 0,
        capabilities: initial_bytes.clone(),
    };
    assert_eq!(
        tracker.apply_update(&lower),
        UpdateOutcome::StaleGeneration {
            current_generation: 1,
            received_generation: 0
        }
    );
    assert_eq!(tracker.advertisement(), &replacement);

    // Canonicalization violation in a newer update discards only that update.
    let duplicate = CapabilityUpdate {
        capability_generation: 2,
        capabilities: raw_ad(&[raw_item(1, 1, 1, 2, 0, 0), raw_item(1, 1, 2, 2, 0, 0)]),
    };
    assert_eq!(
        tracker.apply_update(&duplicate),
        UpdateOutcome::Rejected(AdvertisementError::DuplicateExtensionId(1))
    );
    assert_eq!(tracker.generation(), 1);
    assert_eq!(tracker.advertisement(), &replacement);

    // Monotonic jump after a rejected update is still accepted.
    let next = CapabilityUpdate {
        capability_generation: 3,
        capabilities: initial_bytes,
    };
    assert_eq!(
        tracker.apply_update(&next),
        UpdateOutcome::Applied {
            previous_generation: 1,
            new_generation: 3
        }
    );
    assert_eq!(tracker.advertisement(), &initial);
}

fn make_intro() -> ControllerIntro {
    ControllerIntro {
        version: 2,
        name: "ctl".into(),
        os: "test".into(),
        settings: QualitySettings::default(),
        audio: false,
        view: vec![],
        privacy: false,
        mode: SessionMode::Desktop,
        route: None,
        extension_position: None,
        session_range: Some([2, 2]),
        capabilities: None,
    }
}

fn verdict() -> HostVerdict {
    HostVerdict {
        version: 2,
        refused: None,
        selected_session_version: Some(2),
        capabilities: None,
    }
}

#[test]
fn handshake_append_fields_carry_advertisements_and_enforce_budgets() {
    let mut intro = make_intro();
    let ad = Advertisement {
        items: vec![controller_item()],
    };
    intro.set_capability_advertisement(&ad).unwrap();
    assert_eq!(intro.capabilities, Some(caps_controller_one()));
    assert_eq!(intro.capability_advertisement().unwrap(), Some(ad.clone()));
    intro.validate_handshake_budget().unwrap();
    let wire = framing::to_vec(&intro);
    let decoded: ControllerIntro = framing::decode_known(&wire).unwrap();
    assert_eq!(decoded.capabilities, Some(caps_controller_one()));
    assert_eq!(decoded.capability_advertisement().unwrap(), Some(ad));

    let mut verdict = verdict();
    let host_ad = Advertisement {
        items: vec![AdvertisedItem {
            extension_id: 1,
            wire_min: 1,
            wire_max: 1,
            roles: 1,
            actions_host: 2,
            actions_controller: 0,
        }],
    };
    verdict.set_capability_advertisement(&host_ad).unwrap();
    assert_eq!(verdict.capability_advertisement().unwrap(), Some(host_ad));
    verdict.validate_handshake_budget().unwrap();
    let wire = framing::to_vec(&verdict);
    let decoded: HostVerdict = framing::decode_known(&wire).unwrap();
    assert_eq!(
        decoded.capability_advertisement().unwrap(),
        Some(host_ad_inner())
    );

    // A refused verdict ignores any advertisement on the wire and on encode.
    let mut refused = HostVerdict {
        version: 2,
        refused: Some(Refusal::Incompatible),
        selected_session_version: Some(2),
        capabilities: Some(caps_controller_one()),
    };
    refused
        .set_capability_advertisement(&host_ad_inner())
        .unwrap();
    assert_eq!(refused.capabilities, None);
    assert_eq!(refused.capability_advertisement().unwrap(), None);
    assert_eq!(hex(&framing::to_vec(&refused)), "840200f6f6");

    // Advertisement 4 KiB budget is checked before parsing.
    let mut oversized = make_intro();
    oversized.capabilities = Some(vec![0u8; MAX_ADVERTISEMENT_BYTES + 1]);
    assert_eq!(
        oversized.validate_handshake_budget(),
        Err(AdvertisementError::TooLarge)
    );
    assert_eq!(
        oversized.capability_advertisement(),
        Err(AdvertisementError::TooLarge)
    );

    // Handshake MAX_MSG 16 KiB budget applies to the whole intro/verdict.
    let mut huge = make_intro();
    huge.name = "n".repeat(MAX_MSG);
    assert_eq!(
        huge.validate_handshake_budget(),
        Err(AdvertisementError::HandshakeTooLarge)
    );
    assert!(validate_handshake_payload(&vec![0u8; MAX_MSG]).is_ok());
    assert_eq!(
        validate_handshake_payload(&vec![0u8; MAX_MSG + 1]),
        Err(AdvertisementError::HandshakeTooLarge)
    );
}

fn host_ad_inner() -> Advertisement {
    Advertisement {
        items: vec![AdvertisedItem {
            extension_id: 1,
            wire_min: 1,
            wire_max: 1,
            roles: 1,
            actions_host: 2,
            actions_controller: 0,
        }],
    }
}
