use super::super::{Policy, Surface, Verifier, lookup};
use super::*;

const PREVIEW: Preview = Preview {
    opted_in: true,
    policy: Policy::Required,
    surface: Surface::SyntheticBgra,
    capture_protection_required: false,
    capture_protection_supported: false,
};

fn id(number: u32) -> NonZeroU32 {
    NonZeroU32::new(number).unwrap()
}

fn session() -> Session {
    Session {
        organization: id(1),
        reference: id(3),
        trace_number: id(12),
    }
}

fn frame() -> SyntheticFrame {
    SyntheticFrame {
        bytes: [10, 20, 30, 255].repeat(70 * 21),
        width: 70,
        height: 21,
        stride: 280,
    }
}

#[test]
fn every_consumer_borrows_the_same_rendered_digits() {
    let mut input = frame();
    input.stride = 284;
    input.bytes = [10, 20, 30, 255].repeat(71 * 21);
    let mut expected = input.bytes.clone();
    let trace = ApprovedTrace::synthetic(id(1), id(12), id(3));
    assert_eq!(
        compose(
            PREVIEW,
            id(1),
            Some(&trace),
            BgraFrame {
                bytes: &mut expected,
                width: input.width,
                height: input.height,
                stride: input.stride,
            },
        ),
        Ok(Composition::Applied)
    );
    assert_ne!(expected, input.bytes);
    for row in expected.chunks_exact_mut(input.stride) {
        row[280..].fill(0);
    }

    let samples = prepare_samples(PREVIEW, session(), &[trace], input)
        .unwrap()
        .unwrap();
    let screen = samples.screen();
    assert_eq!((screen.width, screen.height, screen.stride), (70, 21, 284));
    for sample in [screen, samples.recording(), samples.recognition()] {
        assert_eq!(sample, screen);
        assert_eq!(sample.bytes, expected.as_slice());
        assert!(std::ptr::eq(sample.bytes, screen.bytes));
        for x in [6, 45] {
            let digit_ink = 3 * sample.stride + x * 4;
            assert_eq!(&sample.bytes[digit_ink..digit_ink + 4], &[255; 4]);
        }
    }
}

#[test]
fn inactive_and_blocked_previews_publish_no_samples() {
    let records = [ApprovedTrace::synthetic(id(1), id(12), id(3))];
    for (preview, expected) in [
        (
            Preview {
                policy: Policy::Disabled,
                ..PREVIEW
            },
            None,
        ),
        (
            Preview {
                policy: Policy::Optional,
                opted_in: false,
                ..PREVIEW
            },
            None,
        ),
        (
            Preview {
                opted_in: false,
                ..PREVIEW
            },
            Some(Blocked::RuntimeOptInRequired),
        ),
        (
            Preview {
                policy: Policy::Unknown,
                ..PREVIEW
            },
            Some(Blocked::UnknownPolicy),
        ),
        (
            Preview {
                surface: Surface::UnsupportedFormat,
                ..PREVIEW
            },
            Some(Blocked::UnsupportedFormat),
        ),
        (
            Preview {
                surface: Surface::HardwareOnly,
                ..PREVIEW
            },
            Some(Blocked::HardwareOnly),
        ),
        (
            Preview {
                surface: Surface::Unknown,
                ..PREVIEW
            },
            Some(Blocked::UntrustedSource),
        ),
        (
            Preview {
                capture_protection_required: true,
                ..PREVIEW
            },
            Some(Blocked::CaptureProtectionUnavailable),
        ),
    ] {
        let output = prepare_samples(preview, session(), &records, frame());
        match expected {
            None => assert!(matches!(output, Ok(None))),
            Some(reason) => assert_eq!(output.err(), Some(reason)),
        }
    }
}

#[test]
fn compositor_rejections_publish_no_samples() {
    let records = [ApprovedTrace::synthetic(id(1), id(12), id(3))];
    let mut invalid = frame();
    invalid.stride -= 1;
    let mut small = frame();
    small.width = 27;
    let mut translucent = frame();
    translucent.bytes[39 * 4 + 3] = 254;
    for (input, reason) in [
        (invalid, Blocked::InvalidLayout),
        (small, Blocked::InsufficientSpace),
        (translucent, Blocked::NonOpaqueTile),
    ] {
        assert_eq!(
            prepare_samples(PREVIEW, session(), &records, input).err(),
            Some(reason)
        );
    }
}

#[test]
fn approval_and_lookup_require_the_expected_organization_and_unambiguous_trace() {
    let cross_org = ApprovedTrace::synthetic(id(2), id(12), id(3));
    let other_session = ApprovedTrace::synthetic(id(1), id(12), id(4));
    let approved = ApprovedTrace::synthetic(id(1), id(12), id(3));
    for records in [
        &[][..],
        &[cross_org][..],
        &[other_session][..],
        &[
            ApprovedTrace::synthetic(id(1), id(12), id(4)),
            ApprovedTrace::synthetic(id(1), id(12), id(3)),
        ][..],
    ] {
        assert_eq!(
            prepare_samples(PREVIEW, session(), records, frame()).err(),
            Some(Blocked::MissingApproval)
        );
    }
    for (organization, may_verify, expected) in
        [(1, true, Some(id(3))), (1, false, None), (2, true, None)]
    {
        assert_eq!(
            lookup(
                std::slice::from_ref(&approved),
                Verifier {
                    organization: id(organization),
                    may_verify
                },
                session().trace_number,
            ),
            expected
        );
    }
}
