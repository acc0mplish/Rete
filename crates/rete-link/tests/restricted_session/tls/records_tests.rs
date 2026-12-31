use super::records::{read_packet, read_partial, write_packet, write_partial, write_partial_raw};
use super::{CONTROLLER, HOST, MAX_PACKET};

const VERSION: u8 = 2;
const RESERVED: u8 = 0;

fn source_role(step: u8) -> u8 {
    match step {
        0 | 2 | 4 | 6 => CONTROLLER,
        1 | 3 | 5 => HOST,
        _ => panic!("invalid record step"),
    }
}

fn kind(step: u8) -> u8 {
    match step {
        0..=2 => 1,
        3 | 5 => 2,
        4 | 6 => 3,
        _ => panic!("invalid record step"),
    }
}

fn header(generation: u8, step: u8, length: usize) -> [u8; 8] {
    let length = u16::try_from(length).expect("record length fits in header");
    let [high, low] = length.to_be_bytes();
    [
        VERSION,
        generation,
        source_role(step),
        kind(step),
        step,
        RESERVED,
        high,
        low,
    ]
}

fn round_trip(generation: u8, step: u8, payload: &[u8]) {
    let mut wire = Vec::new();
    write_packet(&mut wire, generation, step, payload).expect("write valid record");
    let mut expected = header(generation, step, payload.len()).to_vec();
    expected.extend_from_slice(payload);
    assert_eq!(wire.as_slice(), expected.as_slice(), "record wire format");

    let mut input = wire.as_slice();
    let delivered =
        read_packet(&mut input, generation, step).expect("read valid record");
    assert_eq!(delivered.as_slice(), payload, "record payload mismatch");
    assert!(input.is_empty(), "valid record left unread bytes");
}

#[test]
fn positive_round_trip_covers_all_generations_and_steps() {
    for generation in 1..=4 {
        for step in 0..=6 {
            round_trip(generation, step, &[0xa5, generation, step, 0x5a]);
        }
    }
}

#[test]
fn positive_round_trip_covers_payload_size_boundaries() {
    round_trip(1, 0, &[0xa5]);
    round_trip(4, 6, &vec![0xa5; MAX_PACKET]);
}

#[test]
fn write_rejects_sizes_outside_wire_bounds() {
    let mut wire = Vec::new();
    assert!(write_packet(&mut wire, 1, 0, &[]).is_err());
    assert!(write_packet(&mut wire, 1, 0, &vec![0; MAX_PACKET + 1]).is_err());
}

#[test]
fn wrong_step_pairings_reject_without_consuming_payload() {
    let payload = [0xa5];
    for written in 0..7 {
        let mut wire = Vec::new();
        write_packet(&mut wire, 1, written, &payload).expect("write valid record");
        for expected in (0..7).filter(|&step| step != written) {
            let mut input = wire.as_slice();
            assert!(read_packet(&mut input, 1, expected).is_err());
            assert_eq!(input, &payload[..], "wrong step consumed the payload");
        }
    }
}

fn rejected_without_payload_read(
    generation: u8,
    step: u8,
    mutate: impl FnOnce(&mut [u8; 8]),
) {
    let payload = [0xa5];
    let mut record_header = header(generation, step, payload.len());
    mutate(&mut record_header);
    let mut wire = record_header.to_vec();
    wire.extend_from_slice(&payload);
    let mut input = wire.as_slice();
    assert!(read_packet(&mut input, generation, step).is_err());
    assert!(
        input.ends_with(&payload[..]),
        "invalid header consumed the payload"
    );
}

#[test]
fn malformed_headers_are_rejected_without_consuming_payload() {
    for generation in 1..=4 {
        for step in 0..=6 {
            let wrong_generation = if generation == 4 { 1 } else { generation + 1 };
            let wrong_step = (step + 1) % 7;
            rejected_without_payload_read(generation, step, |h| h[0] = 3);
            rejected_without_payload_read(generation, step, |h| h[1] = wrong_generation);
            rejected_without_payload_read(generation, step, |h| {
                let wrong = if h[2] == HOST { CONTROLLER } else { HOST };
                h[2] = wrong;
            });
            rejected_without_payload_read(generation, step, |h| {
                let wrong = if h[3] == 1 { 2 } else { 1 };
                h[3] = wrong;
            });
            rejected_without_payload_read(generation, step, |h| h[4] = wrong_step);
            rejected_without_payload_read(generation, step, |h| h[5] = 1);
            rejected_without_payload_read(generation, step, |h| {
                h[6..8].copy_from_slice(&0u16.to_be_bytes());
            });
            rejected_without_payload_read(generation, step, |h| {
                h[6..8].copy_from_slice(&((MAX_PACKET + 1) as u16).to_be_bytes());
            });
        }
    }
}

#[test]
fn partial_records_never_stand_in_for_a_complete_frame() {
    let payload: Vec<u8> = (0..64).map(|i| (i * 3) as u8).collect();
    let keep = crate::partial_prefix(payload.len());
    let mut full = Vec::new();
    write_packet(&mut full, 2, 3, &payload).unwrap();
    let mut partial = Vec::new();
    write_partial(&mut partial, 2, 3, &payload, keep).unwrap();
    assert_eq!(partial.as_slice(), &full[..8 + keep]);

    let mut partial_wire = partial.as_slice();
    assert!(read_packet(&mut partial_wire, 2, 3).is_err());
    assert!(partial_wire.is_empty(), "partial read consumed payload bytes");

    let mut input = partial.as_slice();
    let record = read_partial(&mut input, 2, 3).unwrap();
    assert_eq!(record.declared, payload.len());
    assert_eq!(record.bytes, payload[..keep]);
    assert!(input.is_empty());

    let mut reencoded = Vec::new();
    write_partial_raw(&mut reencoded, 2, 3, record.declared, &record.bytes).unwrap();
    assert_eq!(reencoded, partial);

    let mut full_wire = full.as_slice();
    let record = read_partial(&mut full_wire, 2, 3).unwrap();
    assert_eq!(record.bytes, payload[..keep]);
    assert_eq!(full_wire.len(), payload.len() - keep);
    assert!(read_packet(&mut full_wire, 2, 3).is_err());

    let mut invalid = Vec::new();
    assert!(write_partial(&mut invalid, 2, 3, &payload, 0).is_err());
    assert!(write_partial(&mut invalid, 2, 3, &payload, payload.len()).is_err());
    assert!(write_partial_raw(&mut invalid, 2, 3, 1, &[]).is_err());
    assert!(write_partial_raw(&mut invalid, 2, 3, payload.len(), &payload[..keep - 1]).is_err());
}

#[test]
fn truncated_headers_and_payloads_are_rejected() {
    for generation in 1..=4 {
        for step in 0..=6 {
            let record_header = header(generation, step, 4);
            for length in 0..record_header.len() {
                let mut input = &record_header[..length];
                assert!(read_packet(&mut input, generation, step).is_err());
                assert!(input.is_empty(), "truncated header left unread bytes");
            }
            for available in 0..4 {
                let mut wire = record_header.to_vec();
                wire.extend(std::iter::repeat(0xa5).take(available));
                let mut input = wire.as_slice();
                assert!(read_packet(&mut input, generation, step).is_err());
                assert!(input.is_empty(), "truncated payload left unread bytes");
            }
        }
    }

    let mut wire = header(1, 3, MAX_PACKET).to_vec();
    wire.extend(std::iter::repeat(0xa5).take(MAX_PACKET - 1));
    let mut input = wire.as_slice();
    assert!(read_packet(&mut input, 1, 3).is_err());
    assert!(input.is_empty(), "truncated maximum payload left unread bytes");
}
