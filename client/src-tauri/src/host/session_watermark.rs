//! Local synthetic preview. Callers supply trusted policy and fixture records.

#![forbid(unsafe_code)]

use std::num::NonZeroU32;

#[path = "session_watermark_access.rs"]
mod access;
pub use access::{Capability, Entitlement, Source, decide};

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
    pub entitlement: Option<Entitlement>,
    pub source: Source,
    pub surface: Surface,
    pub host_capability: Capability,
    pub viewer_capability: Capability,
    pub capture_protection_required: bool,
    pub capture_protection_supported: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Blocked {
    UnknownPolicy,
    RuntimeOptInRequired,
    EntitlementRequired,
    UntrustedSource,
    UnsupportedSource,
    HostCapabilityUnavailable,
    ViewerCapabilityUnavailable,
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

#[path = "session_watermark_receipt.rs"]
pub mod receipt;

/// An error leaves the frame untouched. Required policy callers must discard it.
/// This routine neither applies nor verifies OS capture protection.
pub fn compose(
    preview: Preview,
    organization: NonZeroU32,
    session_reference: NonZeroU32,
    trace: Option<&ApprovedTrace>,
    frame: BgraFrame<'_>,
) -> Result<Composition, Blocked> {
    match decide(preview, organization, session_reference) {
        Decision::Inactive => return Ok(Composition::Inactive),
        Decision::Blocked(reason) => return Err(reason),
        Decision::Ready => {}
    }
    let trace = trace
        .filter(|trace| {
            trace.organization == organization && trace.session_reference == session_reference
        })
        .ok_or(Blocked::MissingApproval)?;
    render::render(trace.number, frame)
}

#[cfg(test)]
#[path = "session_watermark_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "session_watermark_evidence_tests.rs"]
mod evidence_tests;
