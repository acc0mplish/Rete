//! Rete #180 pacing Ping/Pong wire contract.
//!
//! Extensions are trailing-only: legacy datagrams keep their exact bytes and legacy
//! decoders accept opt-in values by ignoring the trailing extension.
use rete_proto::framing;
use rete_proto::minicbor::Decode;
use rete_proto::session::{ControllerDatagram, HostDatagram};

// Ping { t: 5 } => [0, [5]]
const LEGACY_PING: [u8; 4] = [0x82, 0x00, 0x81, 0x05];
// Pong { t: 99 } => [0, [99]]
const LEGACY_PONG: [u8; 5] = [0x82, 0x00, 0x81, 0x18, 0x63];
// Opt-in Ping { t: 5 } => [0, [5, 1]]
const OPT_IN_PING: [u8; 5] = [0x82, 0x00, 0x82, 0x05, 0x01];
// [0, [99, [1, epoch=0x01020304, sequence=0x00010203, firstSeq=256,
//          mode=1 active, appliedFps=60, remainingMs=1500]]]
const OPT_IN_PONG_ACTIVE: [u8; 26] = [
    0x82, 0x00, 0x82, 0x18, 0x63, 0x87, 0x01, 0x1a, 0x01, 0x02, 0x03, 0x04, 0x1a, 0x00, 0x01,
    0x02, 0x03, 0x19, 0x01, 0x00, 0x01, 0x18, 0x3c, 0x19, 0x05, 0xdc,
];
// [0, [100, [1, epoch=7, sequence=1, firstSeq=0, mode=2 idle,
//           appliedFps=30, remainingMs=5000]]] (zero firstSeq wraps)
const OPT_IN_PONG_WRAP: [u8; 16] = [
    0x82, 0x00, 0x82, 0x18, 0x64, 0x87, 0x01, 0x07, 0x01, 0x00, 0x02, 0x18, 0x1e, 0x19, 0x13,
    0x88,
];

#[derive(Decode, Debug, PartialEq)]
enum LegacyControllerDatagram {
    #[n(0)]
    Ping {
        #[n(0)]
        t: u64,
    },
}

#[derive(Decode, Debug, PartialEq)]
enum LegacyHostDatagram {
    #[n(0)]
    Pong {
        #[n(0)]
        t: u64,
    },
}

fn assert_bytes(actual: &[u8], expected: &[u8]) {
    assert_eq!(actual, expected);
}

#[test]
fn legacy_ping_and_pong_roundtrip_with_exact_old_bytes() {
    let ping: ControllerDatagram = framing::decode_known(&LEGACY_PING).unwrap();
    assert!(matches!(ping, ControllerDatagram::Ping { t: 5, .. }));
    assert_bytes(&framing::to_vec(&ping), &LEGACY_PING);

    let pong: HostDatagram = framing::decode_known(&LEGACY_PONG).unwrap();
    assert!(matches!(pong, HostDatagram::Pong { t: 99, .. }));
    assert_bytes(&framing::to_vec(&pong), &LEGACY_PONG);
}

#[test]
fn structurally_legacy_decoders_ignore_opt_in_extensions() {
    let ping: LegacyControllerDatagram = framing::decode_known(&OPT_IN_PING).unwrap();
    assert_eq!(ping, LegacyControllerDatagram::Ping { t: 5 });

    for (wire, t) in [
        (OPT_IN_PONG_ACTIVE.as_slice(), 99),
        (OPT_IN_PONG_WRAP.as_slice(), 100),
    ] {
        let pong: LegacyHostDatagram = framing::decode_known(wire).unwrap();
        assert_eq!(pong, LegacyHostDatagram::Pong { t });
    }
}

#[test]
fn production_decoder_roundtrips_opt_in_ping_exact_bytes() {
    let ping: ControllerDatagram = framing::decode_known(&OPT_IN_PING).unwrap();
    assert!(matches!(ping, ControllerDatagram::Ping { t: 5, .. }));
    assert_bytes(&framing::to_vec(&ping), &OPT_IN_PING);
}

#[test]
fn production_decoder_roundtrips_opt_in_pong_exact_bytes() {
    let pong: HostDatagram = framing::decode_known(&OPT_IN_PONG_ACTIVE).unwrap();
    assert!(matches!(pong, HostDatagram::Pong { t: 99, .. }));
    assert_bytes(&framing::to_vec(&pong), &OPT_IN_PONG_ACTIVE);

    let wrap: HostDatagram = framing::decode_known(&OPT_IN_PONG_WRAP).unwrap();
    assert!(matches!(wrap, HostDatagram::Pong { t: 100, .. }));
    assert_bytes(&framing::to_vec(&wrap), &OPT_IN_PONG_WRAP);
}
