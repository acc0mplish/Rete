use super::*;

#[test]
fn red_stroke_keeps_its_own_chroma_and_stream_is_high_profile() {
    // Non-macroblock dimensions also exercise the three plane strides.
    let (w, h) = (254, 130);
    let mut encoder = Av1HighEncoder::new((w, h), 30, 4000).unwrap();
    let len = (w * h) as usize;
    let mut bgra = vec![255; len * 4];
    for row in bgra.chunks_exact_mut(w as usize * 4) {
        row[65 * 4..66 * 4].copy_from_slice(&[0, 0, 255, 255]);
    }
    let frame = encoder.encode(&bgra, true).unwrap().unwrap();
    let i = w as usize * 63 + 65;
    for (offset, expected) in [(0, 63), (len, 102), (2 * len, 240)] {
        assert!(encoder.pixels[i + offset].abs_diff(expected) <= 1);
    }
    assert_eq!(encoder.pixels[i - 1 + 2 * len], 128);
    assert!(frame.key && av1::is_keyframe(&frame.data));
    let mut i = 0;
    loop {
        let (kind, size, next) = av1::parse_obu(&frame.data, i).unwrap();
        if kind == 1 {
            assert_eq!(frame.data[next - size] >> 5, 1, "seq_profile must be High");
            break;
        }
        i = next;
    }

    encoder.set_bitrate(2000);
    assert_eq!(encoder.cfg.rc_target_bitrate, 2000);
    assert!(!encoder.encode(&bgra, false).unwrap().unwrap().key);
    assert!(encoder.encode(&bgra, true).unwrap().unwrap().key);
}
