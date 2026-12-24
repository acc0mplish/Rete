//! M0-22: does a decoder for the 8-element envelope header skip trailing elements?
//! `ModuleControl`/`ModuleBulk` don't exist yet, so this is a synthetic SESSION 2 decoder that
//! uses the same minicbor derive as the real messages. Results: docs/prd/M0-22-result.md.

use airhand_proto::framing::{self, Decoded};
use airhand_proto::minicbor::{self, Decode, Encode, Encoder};

#[derive(Encode, Decode, Debug, PartialEq)]
struct Negotiated {
    #[n(0)]
    selected_wire: u16,
    #[n(1)]
    read_only: bool,
    #[n(2)]
    expires_in_secs: Option<u32>,
    #[n(3)]
    subsession_limit: u8,
}

#[derive(Encode, Decode, Debug, PartialEq)]
struct Header {
    #[n(0)]
    extension_id: u16,
    #[n(1)]
    kind: u8,
    #[n(2)]
    wire_version: u16,
    #[n(3)]
    subsession_id: u32,
    #[n(4)]
    envelope_generation: u16,
    #[n(5)]
    negotiated: Option<Negotiated>,
    #[n(6)]
    refuse_reason: Option<u8>,
    #[cbor(n(7), with = "minicbor::bytes")]
    payload: Option<Vec<u8>>,
}

/// Same shape and numbers as HostMsg in PRD-2 appendix D.
#[derive(Encode, Decode, Debug, PartialEq)]
enum Msg {
    #[n(29)]
    ModuleControl(#[n(0)] Header),
    #[n(30)]
    ModuleBulk(#[n(0)] Header),
}

fn headers() -> [Header; 3] {
    let base = |kind, negotiated, refuse_reason, payload| Header {
        extension_id: 60_000,
        kind,
        wire_version: 1,
        subsession_id: 7,
        envelope_generation: 1,
        negotiated,
        refuse_reason,
        payload,
    };
    let negotiated = Negotiated {
        selected_wire: 1,
        read_only: true,
        expires_in_secs: Some(60),
        subsession_limit: 4,
    };
    [
        base(0, None, None, Some(vec![0xa0])),
        base(1, Some(negotiated), None, None),
        base(2, None, Some(14), None),
    ]
}

/// The frozen encoding: always 8 elements, absent ones null, then `extra` raw CBOR items.
/// The derive can't produce it, see `the_derive_drops_trailing_nulls`.
fn extended(h: &Header, extra: &[&[u8]]) -> Vec<u8> {
    let mut wire = framing::to_vec(h);
    let written = wire[0] - 0x80;
    wire[0] = 0x88 + extra.len() as u8;
    wire.extend(std::iter::repeat_n(0xf6, usize::from(8 - written)));
    wire.extend(extra.concat());
    wire
}

fn message(variant: u8, header: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    Encoder::new(&mut out)
        .array(2)
        .unwrap()
        .u8(variant)
        .unwrap()
        .array(1)
        .unwrap();
    out.extend_from_slice(header);
    out
}

#[test]
fn trailing_header_elements_are_skipped() {
    let extras: [&[&[u8]]; 9] = [
        &[],
        &[&[0x05]],                               // integer
        &[&[0xf6]],                               // null
        &[&[0x43, 1, 2, 3]],                      // bytes
        &[&[0x62, b'h', b'i']],                   // text
        &[&[0x82, 0x01, 0x81, 0x02]],             // nested array
        &[&[0xa1, 0x61, b'k', 0x82, 0x01, 0xf5]], // map holding an array
        &[&[0x9f, 0x01, 0x02, 0xff]],             // indefinite-length array
        &[&[0x05], &[0xf6], &[0x81, 0x01]],       // several at once
    ];
    for i in 0..3 {
        for extra in extras {
            for variant in [29, 30] {
                let expected = headers().into_iter().nth(i).unwrap();
                let wire = message(variant, &extended(&expected, extra));
                let expected = match variant {
                    29 => Msg::ModuleControl(expected),
                    _ => Msg::ModuleBulk(expected),
                };
                // The frame after it must still be read from the right place.
                let mut stream = framing::frame(&wire);
                stream.extend(framing::encode(&Msg::ModuleControl(
                    headers().into_iter().next().unwrap(),
                )));
                let mut rest = &stream[..];
                assert_eq!(
                    framing::take_msg(&mut rest, 1 << 16).unwrap(),
                    Some(expected)
                );
                let next: Option<Msg> = framing::take_msg(&mut rest, 1 << 16).unwrap();
                assert!(next.is_some() && rest.is_empty());
            }
        }
    }
}

/// The skipping is not blind: truncated trailing data is still an error.
#[test]
fn a_truncated_trailing_element_is_an_error() {
    let header = extended(&headers()[0], &[&[0x43, 1]]);
    assert!(framing::decode::<Msg>(&message(29, &header)).is_err());
}

/// M0-05 added the envelope variants to the session enums; they now decode as known
/// variants instead of being skipped as Unknown. A later number is still skipped.
#[test]
fn envelope_variants_decode_after_m0_05() {
    use airhand_proto::session::{ControllerMsg, HostMsg};
    let header = framing::to_vec(&headers()[0]);
    for v in [29, 30] {
        let wire = message(v, &header);
        assert!(matches!(
            framing::decode::<HostMsg>(&wire).unwrap(),
            Decoded::Msg(HostMsg::ModuleControl(_) | HostMsg::ModuleBulk(_))
        ));
    }
    for v in [25, 26] {
        let wire = message(v, &header);
        assert!(matches!(
            framing::decode::<ControllerMsg>(&wire).unwrap(),
            Decoded::Msg(ControllerMsg::ModuleControl(_) | ControllerMsg::ModuleBulk(_))
        ));
    }
    let wire = message(35, &header);
    assert!(matches!(
        framing::decode::<HostMsg>(&wire).unwrap(),
        Decoded::Unknown(35)
    ));
}

/// Finding for M0-13 and M0-15: the derive cuts trailing `None`s off, so "always 8 elements"
/// (and 12 / 4 for the handshake structs) needs a hand-written encoder. Decoding accepts both.
#[test]
fn the_derive_drops_trailing_nulls() {
    for (h, len) in headers().into_iter().zip([8, 6, 7]) {
        let short = framing::to_vec(&h);
        assert_eq!(short[0], 0x80 + len);
        for wire in [short, extended(&h, &[])] {
            assert_eq!(framing::decode_known::<Header>(&wire).unwrap(), h);
        }
    }
}
