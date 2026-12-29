//! Local synthetic preview. Callers supply trusted policy and fixture records.

#![forbid(unsafe_code)]

use std::num::NonZeroU32;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Policy {
    Disabled,
    Optional,
    Required,
    Unknown,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Surface {
    SyntheticBgra,
    UnsupportedFormat,
    HardwareOnly,
    Unknown,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Preview {
    pub opted_in: bool,
    pub policy: Policy,
    pub surface: Surface,
    pub capture_protection_required: bool,
    pub capture_protection_supported: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Blocked {
    UnknownPolicy,
    RuntimeOptInRequired,
    UntrustedSource,
    UnsupportedFormat,
    HardwareOnly,
    CaptureProtectionUnavailable,
    MissingApproval,
    InvalidLayout,
    InsufficientSpace,
    NonOpaqueTile,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Decision {
    Inactive,
    Ready,
    Blocked(Blocked),
}

pub fn decide(preview: Preview) -> Decision {
    use Blocked::*;
    match preview.policy {
        Policy::Unknown => return Decision::Blocked(UnknownPolicy),
        Policy::Disabled => return Decision::Inactive,
        Policy::Optional if !preview.opted_in => return Decision::Inactive,
        Policy::Required if !preview.opted_in => return Decision::Blocked(RuntimeOptInRequired),
        Policy::Optional | Policy::Required => {}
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

/// Use fixture-assigned opaque numbers only. No names or arbitrary display text.
pub struct ApprovedTrace {
    organization: NonZeroU32,
    number: NonZeroU32,
    session_reference: NonZeroU32,
}

impl ApprovedTrace {
    pub fn synthetic(
        organization: NonZeroU32,
        number: NonZeroU32,
        session_reference: NonZeroU32,
    ) -> Self {
        Self {
            organization,
            number,
            session_reference,
        }
    }
}

/// Authorization and organization come from the same trusted verifier context.
pub struct Verifier {
    pub organization: NonZeroU32,
    pub may_verify: bool,
}

pub fn lookup(
    records: &[ApprovedTrace],
    verifier: Verifier,
    number: NonZeroU32,
) -> Option<NonZeroU32> {
    if !verifier.may_verify {
        return None;
    }
    unique_trace(records, verifier.organization, number).map(|record| record.session_reference)
}

fn unique_trace(
    records: &[ApprovedTrace],
    organization: NonZeroU32,
    number: NonZeroU32,
) -> Option<&ApprovedTrace> {
    let mut matches = records
        .iter()
        .filter(|record| record.organization == organization && record.number == number);
    let record = matches.next()?;
    matches.next().is_none().then_some(record)
}

pub struct BgraFrame<'a> {
    pub bytes: &'a mut [u8],
    pub width: usize,
    pub height: usize,
    pub stride: usize,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Composition {
    Inactive,
    Applied,
}

#[path = "session_watermark_render.rs"]
mod render;

#[path = "session_watermark_pipeline.rs"]
pub mod pipeline;

/// An error leaves the frame untouched. Required policy callers must discard it.
/// This routine neither applies nor verifies OS capture protection.
pub fn compose(
    preview: Preview,
    organization: NonZeroU32,
    trace: Option<&ApprovedTrace>,
    frame: BgraFrame<'_>,
) -> Result<Composition, Blocked> {
    match decide(preview) {
        Decision::Inactive => return Ok(Composition::Inactive),
        Decision::Blocked(reason) => return Err(reason),
        Decision::Ready => {}
    }
    let trace = trace
        .filter(|trace| trace.organization == organization)
        .ok_or(Blocked::MissingApproval)?;
    render::render(trace.number, frame)
}

#[cfg(test)]
#[path = "session_watermark_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "session_watermark_evidence_tests.rs"]
mod evidence_tests;
