use super::{Blocked, Decision, NonZeroU32, Policy, Preview, Surface};

/// Immutable grant from the trusted synthetic session context.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Entitlement {
    organization: NonZeroU32,
    session_reference: NonZeroU32,
}

impl Entitlement {
    pub const fn synthetic(organization: NonZeroU32, session_reference: NonZeroU32) -> Self {
        Self {
            organization,
            session_reference,
        }
    }

    pub(super) fn permits(self, organization: NonZeroU32, session_reference: NonZeroU32) -> bool {
        self.organization == organization && self.session_reference == session_reference
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Source {
    SyntheticFixture,
    Unsupported,
    Unknown,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Capability {
    Supported,
    Unsupported,
    Unknown,
}

pub fn decide(
    preview: Preview,
    organization: NonZeroU32,
    session_reference: NonZeroU32,
) -> Decision {
    use Blocked::*;
    match preview.policy {
        Policy::Unknown => return Decision::Blocked(UnknownPolicy),
        Policy::Disabled => return Decision::Inactive,
        Policy::Optional if !preview.opted_in => return Decision::Inactive,
        Policy::Required if !preview.opted_in => return Decision::Blocked(RuntimeOptInRequired),
        Policy::Optional | Policy::Required => {}
    }
    if !preview
        .entitlement
        .is_some_and(|grant| grant.permits(organization, session_reference))
    {
        return Decision::Blocked(EntitlementRequired);
    }
    match preview.source {
        Source::SyntheticFixture => {}
        Source::Unsupported => return Decision::Blocked(UnsupportedSource),
        Source::Unknown => return Decision::Blocked(UntrustedSource),
    }
    if preview.host_capability != Capability::Supported {
        return Decision::Blocked(HostCapabilityUnavailable);
    }
    if preview.viewer_capability != Capability::Supported {
        return Decision::Blocked(ViewerCapabilityUnavailable);
    }
    if preview.capture_protection_required && !preview.capture_protection_supported {
        return Decision::Blocked(CaptureProtectionUnavailable);
    }
    match preview.surface {
        Surface::SyntheticBgra => Decision::Ready,
        Surface::UnsupportedFormat => Decision::Blocked(UnsupportedFormat),
        Surface::HardwareOnly => Decision::Blocked(HardwareOnly),
        Surface::Unknown => Decision::Blocked(UntrustedSource),
    }
}
