use super::super::*;

pub(in super::super) const fn id(number: u32) -> NonZeroU32 {
    NonZeroU32::new(number).unwrap()
}

pub(in super::super) const PREVIEW: Preview = Preview {
    opted_in: true,
    policy: Policy::Required,
    surface: Surface::SyntheticBgra,
    entitlement: Some(Entitlement::synthetic(id(1), id(3))),
    source: Source::SyntheticFixture,
    host_capability: Capability::Supported,
    viewer_capability: Capability::Supported,
    capture_protection_required: false,
    capture_protection_supported: false,
};

#[test]
fn decisions_distinguish_policy_runtime_and_capability() {
    assert_eq!(decide(PREVIEW, id(1), id(3)), Decision::Ready);
    for (preview, expected) in [
        (
            Preview {
                policy: Policy::Disabled,
                ..PREVIEW
            },
            Decision::Inactive,
        ),
        (
            Preview {
                policy: Policy::Optional,
                opted_in: false,
                ..PREVIEW
            },
            Decision::Inactive,
        ),
        (
            Preview {
                policy: Policy::Unknown,
                ..PREVIEW
            },
            Decision::Blocked(Blocked::UnknownPolicy),
        ),
        (
            Preview {
                opted_in: false,
                ..PREVIEW
            },
            Decision::Blocked(Blocked::RuntimeOptInRequired),
        ),
        (
            Preview {
                surface: Surface::Unknown,
                ..PREVIEW
            },
            Decision::Blocked(Blocked::UntrustedSource),
        ),
        (
            Preview {
                surface: Surface::HardwareOnly,
                ..PREVIEW
            },
            Decision::Blocked(Blocked::HardwareOnly),
        ),
        (
            Preview {
                surface: Surface::UnsupportedFormat,
                ..PREVIEW
            },
            Decision::Blocked(Blocked::UnsupportedFormat),
        ),
        (
            Preview {
                capture_protection_required: true,
                ..PREVIEW
            },
            Decision::Blocked(Blocked::CaptureProtectionUnavailable),
        ),
    ] {
        assert_eq!(decide(preview, id(1), id(3)), expected);
    }
}

#[test]
fn required_access_rejections_leave_bytes_untouched_and_publish_no_samples() {
    use pipeline::{Session, SyntheticFrame, prepare_samples};

    let trace = ApprovedTrace::synthetic(id(1), id(12), id(3));
    let records = std::slice::from_ref(&trace);
    let original = [10, 20, 30, 255].repeat(70 * 21);
    for (preview, reason) in [
        (
            Preview {
                entitlement: None,
                ..PREVIEW
            },
            Blocked::EntitlementRequired,
        ),
        (
            Preview {
                entitlement: Some(Entitlement::synthetic(id(2), id(3))),
                ..PREVIEW
            },
            Blocked::EntitlementRequired,
        ),
        (
            Preview {
                entitlement: Some(Entitlement::synthetic(id(1), id(4))),
                ..PREVIEW
            },
            Blocked::EntitlementRequired,
        ),
        (
            Preview {
                source: Source::Unknown,
                ..PREVIEW
            },
            Blocked::UntrustedSource,
        ),
        (
            Preview {
                source: Source::Unsupported,
                ..PREVIEW
            },
            Blocked::UnsupportedSource,
        ),
        (
            Preview {
                host_capability: Capability::Unsupported,
                ..PREVIEW
            },
            Blocked::HostCapabilityUnavailable,
        ),
        (
            Preview {
                host_capability: Capability::Unknown,
                ..PREVIEW
            },
            Blocked::HostCapabilityUnavailable,
        ),
        (
            Preview {
                viewer_capability: Capability::Unsupported,
                ..PREVIEW
            },
            Blocked::ViewerCapabilityUnavailable,
        ),
        (
            Preview {
                viewer_capability: Capability::Unknown,
                ..PREVIEW
            },
            Blocked::ViewerCapabilityUnavailable,
        ),
    ] {
        let mut bytes = original.clone();
        assert_eq!(
            compose(
                preview,
                id(1),
                id(3),
                Some(&trace),
                BgraFrame {
                    bytes: &mut bytes,
                    width: 70,
                    height: 21,
                    stride: 280
                },
            ),
            Err(reason),
        );
        assert_eq!(bytes, original);
        let session = Session {
            organization: id(1),
            reference: id(3),
            trace_number: id(12),
        };
        let frame = SyntheticFrame {
            bytes,
            width: 70,
            height: 21,
            stride: 280,
        };
        assert_eq!(
            prepare_samples(preview, session, records, frame).err(),
            Some(reason)
        );
    }
}

#[test]
fn lookup_requires_verifier_permission_and_unique_match_in_its_organization() {
    let records = [
        ApprovedTrace::synthetic(id(1), id(12), id(3)),
        ApprovedTrace::synthetic(id(2), id(12), id(4)),
        ApprovedTrace::synthetic(id(1), id(13), id(5)),
        ApprovedTrace::synthetic(id(1), id(13), id(6)),
    ];
    let verifier = |organization, may_verify| Verifier {
        organization: id(organization),
        may_verify,
    };
    assert_eq!(lookup(&records, verifier(1, true), id(12)), Some(id(3)));
    assert_eq!(lookup(&records, verifier(2, true), id(12)), Some(id(4)));
    assert_eq!(lookup(&records, verifier(3, true), id(12)), None);
    assert_eq!(lookup(&records, verifier(1, false), id(12)), None);
    assert_eq!(lookup(&records, verifier(1, true), id(13)), None);
}
