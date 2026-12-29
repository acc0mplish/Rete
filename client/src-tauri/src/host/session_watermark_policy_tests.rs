use super::super::*;

pub(super) fn id(number: u32) -> NonZeroU32 {
    NonZeroU32::new(number).unwrap()
}

pub(super) const PREVIEW: Preview = Preview {
    opted_in: true,
    policy: Policy::Required,
    surface: Surface::SyntheticBgra,
    capture_protection_required: false,
    capture_protection_supported: false,
};

#[test]
fn decisions_distinguish_policy_runtime_and_capability() {
    assert_eq!(decide(PREVIEW), Decision::Ready);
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
        assert_eq!(decide(preview), expected);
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
