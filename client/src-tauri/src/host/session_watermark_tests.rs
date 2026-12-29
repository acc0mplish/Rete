use super::*;

#[path = "session_watermark_policy_tests.rs"]
pub(super) mod policy_tests;

use policy_tests::{PREVIEW, id};

#[test]
fn repeats_readable_digits_and_preserves_alpha_padding_and_outside_bytes() {
    let (width, height, stride) = (70, 23, 284);
    let mut bytes = vec![77; stride * height + 5];
    for row in bytes[..stride * height].chunks_exact_mut(stride) {
        for pixel in row[..width * 4].chunks_exact_mut(4) {
            pixel.copy_from_slice(&[10, 20, 30, 255]);
        }
    }
    bytes[width * 4 - 1] = 0;
    let before = bytes.clone();
    let trace = ApprovedTrace::synthetic(id(1), id(12), id(3));
    assert_eq!(
        compose(
            PREVIEW,
            id(1),
            id(3),
            Some(&trace),
            BgraFrame {
                bytes: &mut bytes,
                width,
                height,
                stride,
            }
        ),
        Ok(Composition::Applied)
    );
    let glyphs = ["0100111", "1100001", "0100111", "0100100", "1110111"];
    for (y, (row, original)) in bytes[..stride * height]
        .chunks_exact(stride)
        .zip(before.chunks_exact(stride))
        .enumerate()
    {
        assert_eq!(&original[width * 4..], &row[width * 4..]);
        for x in 0..width {
            let local_x = match x {
                0..=26 => Some(x),
                39..=65 => Some(x - 39),
                _ => None,
            };
            let pixel = &row[x * 4..x * 4 + 4];
            if let Some(column) = local_x.filter(|_| y < 21) {
                let (glyph_column, glyph_row) = (column / 3, y / 3);
                let white = (1..=5).contains(&glyph_row)
                    && (1..=7).contains(&glyph_column)
                    && glyphs[glyph_row - 1].as_bytes()[glyph_column - 1] == b'1';
                let shade = if white { 255 } else { 0 };
                assert_eq!(pixel, &[shade, shade, shade, 255]);
            } else {
                assert_eq!(pixel, &original[x * 4..x * 4 + 4]);
            }
        }
    }
    assert_eq!(&bytes[stride * height..], &before[stride * height..]);
}

#[test]
fn blocked_and_inactive_paths_leave_frame_untouched() {
    let trace = ApprovedTrace::synthetic(id(1), id(12), id(3));
    let mut bytes = vec![255; 280 * 21];
    bytes[39 * 4 + 3] = 254; // The second tile would be translucent.
    let before = bytes.clone();
    for (preview, organization, approved, width, height, stride, expected) in [
        (
            PREVIEW,
            id(1),
            None,
            70,
            21,
            280,
            Err(Blocked::MissingApproval),
        ),
        (
            Preview {
                entitlement: Some(Entitlement::synthetic(id(2), id(3))),
                ..PREVIEW
            },
            id(2),
            Some(&trace),
            70,
            21,
            280,
            Err(Blocked::MissingApproval),
        ),
        (
            PREVIEW,
            id(1),
            Some(&trace),
            70,
            21,
            280,
            Err(Blocked::NonOpaqueTile),
        ),
        (
            PREVIEW,
            id(1),
            Some(&trace),
            27,
            21,
            280,
            Err(Blocked::InsufficientSpace),
        ),
        (
            PREVIEW,
            id(1),
            Some(&trace),
            0,
            21,
            280,
            Err(Blocked::InvalidLayout),
        ),
        (
            PREVIEW,
            id(1),
            Some(&trace),
            70,
            21,
            279,
            Err(Blocked::InvalidLayout),
        ),
        (
            PREVIEW,
            id(1),
            Some(&trace),
            70,
            22,
            280,
            Err(Blocked::InvalidLayout),
        ),
        (
            PREVIEW,
            id(1),
            Some(&trace),
            usize::MAX,
            21,
            280,
            Err(Blocked::InvalidLayout),
        ),
        (
            PREVIEW,
            id(1),
            Some(&trace),
            70,
            usize::MAX,
            280,
            Err(Blocked::InvalidLayout),
        ),
        (
            Preview {
                opted_in: false,
                ..PREVIEW
            },
            id(1),
            None,
            70,
            21,
            280,
            Err(Blocked::RuntimeOptInRequired),
        ),
        (
            Preview {
                policy: Policy::Disabled,
                ..PREVIEW
            },
            id(1),
            None,
            70,
            21,
            280,
            Ok(Composition::Inactive),
        ),
    ] {
        assert_eq!(
            compose(
                preview,
                organization,
                id(3),
                approved,
                BgraFrame {
                    bytes: &mut bytes,
                    width,
                    height,
                    stride,
                }
            ),
            expected
        );
        assert_eq!(bytes, before);
    }
}
