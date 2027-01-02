//! Phase A tests for the H.264 Annex-B picture guard.
//!
//! `h264_output_has_vcl` is a structural guard, not proof of a decodable picture. Multi-slice
//! and other nontrivial frames stay unverified and are rejected conservatively; later decoder
//! verification is still required before claiming a picture.

use super::h264_output_has_vcl;

const SPS: &[u8] = &[0, 0, 1, 0x67, 0x42, 0x00, 0x1e, 0x95, 0xa8, 0x14, 0x01];
const PPS: &[u8] = &[0, 0, 1, 0x68, 0xce, 0x3c, 0x80];
const AUD: &[u8] = &[0, 0, 1, 0x09, 0x10];
const IDR: &[u8] = &[0, 0, 1, 0x65, 0x88, 0x84, 0x21];
const NON_IDR: &[u8] = &[0, 0, 0, 1, 0x41, 0x88, 0x84, 0x21];

#[test]
fn accepts_parameter_sets_with_one_full_vcl() {
    let mut stream = Vec::new();
    stream.extend_from_slice(SPS);
    stream.extend_from_slice(PPS);
    stream.extend_from_slice(IDR);
    assert!(h264_output_has_vcl(&stream));
}

#[test]
fn accepts_lone_normal_vcl_with_four_byte_start_code() {
    assert!(h264_output_has_vcl(NON_IDR));
    assert!(h264_output_has_vcl(&[0, 0, 0, 1, 0x65, 0x88, 0x84, 0x21]));
}

#[test]
fn rejects_missing_vcl_and_all_zero_input() {
    assert!(!h264_output_has_vcl(&[]));
    assert!(!h264_output_has_vcl(&[0, 0, 0, 0]));

    let mut headers = Vec::new();
    headers.extend_from_slice(SPS);
    headers.extend_from_slice(PPS);
    headers.extend_from_slice(AUD);
    assert!(!h264_output_has_vcl(&headers));
}

#[test]
fn rejects_vcl_without_payload_before_end_or_delimiter() {
    assert!(!h264_output_has_vcl(&[0, 0, 1, 0x65]));
    assert!(!h264_output_has_vcl(&[0, 0, 0, 1, 0x41]));

    let mut headers_then_header_only = Vec::new();
    headers_then_header_only.extend_from_slice(SPS);
    headers_then_header_only.extend_from_slice(PPS);
    headers_then_header_only.extend_from_slice(&[0, 0, 1, 0x65]);
    assert!(!h264_output_has_vcl(&headers_then_header_only));

    // VCL header immediately followed by an AUD delimiter (3-byte start code).
    assert!(!h264_output_has_vcl(&[0, 0, 1, 0x65, 0, 0, 1, 0x09, 0x10]));
    // VCL header immediately followed by a 4-byte delimiter and PPS.
    assert!(!h264_output_has_vcl(&[
        0, 0, 0, 1, 0x41, 0, 0, 0, 1, 0x68, 0xce, 0x3c, 0x80,
    ]));
}

#[test]
fn rejects_stop_byte_partial_and_all_zero_vcl_payloads() {
    for payload in [
        &[0x80u8][..],
        &[0x88][..],
        &[0x88, 0x84][..],
        &[0x88, 0x84, 0x00][..],
        &[0x00][..],
        &[0x00, 0x00][..],
        &[0x00, 0x00, 0x00][..],
    ] {
        let mut stream = Vec::new();
        stream.extend_from_slice(&[0, 0, 0, 1, 0x41]);
        stream.extend_from_slice(payload);
        assert!(
            !h264_output_has_vcl(&stream),
            "partial or empty VCL payload was accepted: {payload:?}"
        );
    }
}

#[test]
fn rejects_forbidden_zero_bit() {
    for header in [0xe5u8, 0xc1] {
        let stream = [0, 0, 0, 1, header, 0x88, 0x84, 0x21];
        assert!(
            !h264_output_has_vcl(&stream),
            "VCL with forbidden_zero_bit set was accepted: {header:#04x}"
        );
    }
}

#[test]
fn rejects_partition_nal_types() {
    for header in [0x02u8, 0x03, 0x04, 0x62, 0x63, 0x64] {
        let stream = [0, 0, 1, header, 0x88, 0x84, 0x21];
        assert!(
            !h264_output_has_vcl(&stream),
            "partition NAL type was accepted: {header:#04x}"
        );
    }

    let mut partitioned = Vec::new();
    partitioned.extend_from_slice(&[0, 0, 1, 0x41, 0x88, 0x84, 0x21]);
    partitioned.extend_from_slice(&[0, 0, 1, 0x03, 0x88, 0x84, 0x21]);
    partitioned.extend_from_slice(&[0, 0, 1, 0x04, 0x88, 0x84, 0x21]);
    assert!(!h264_output_has_vcl(&partitioned));
}

#[test]
fn rejects_two_picture_starts_including_aud_and_repeated_idr() {
    let mut repeated_idr = Vec::new();
    repeated_idr.extend_from_slice(IDR);
    repeated_idr.extend_from_slice(IDR);
    assert!(!h264_output_has_vcl(&repeated_idr));

    let mut concatenated = Vec::new();
    concatenated.extend_from_slice(IDR);
    concatenated.extend_from_slice(NON_IDR);
    assert!(!h264_output_has_vcl(&concatenated));

    let mut aud_delimited = Vec::new();
    aud_delimited.extend_from_slice(AUD);
    aud_delimited.extend_from_slice(IDR);
    aud_delimited.extend_from_slice(AUD);
    aud_delimited.extend_from_slice(NON_IDR);
    assert!(!h264_output_has_vcl(&aud_delimited));

    let mut aud_repeated_idr = Vec::new();
    aud_repeated_idr.extend_from_slice(AUD);
    aud_repeated_idr.extend_from_slice(IDR);
    aud_repeated_idr.extend_from_slice(AUD);
    aud_repeated_idr.extend_from_slice(IDR);
    assert!(!h264_output_has_vcl(&aud_repeated_idr));
}

#[test]
fn rejects_unverified_multi_slice_frames_conservatively() {
    let mut multi_slice = Vec::new();
    multi_slice.extend_from_slice(&[0, 0, 1, 0x41, 0x88, 0x84, 0x21]);
    multi_slice.extend_from_slice(&[0, 0, 0, 1, 0x41, 0x9a, 0x00, 0x21]);
    assert!(!h264_output_has_vcl(&multi_slice));
}
