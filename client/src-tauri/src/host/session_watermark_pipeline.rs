use super::{
    ApprovedTrace, BgraFrame, Blocked, Composition, Decision, NonZeroU32, Preview, compose, decide,
    unique_trace,
};

/// Fixture identifiers supplied by the trusted synthetic session context.
pub struct Session {
    pub organization: NonZeroU32,
    pub reference: NonZeroU32,
    pub trace_number: NonZeroU32,
}

pub struct SyntheticFrame {
    pub bytes: Vec<u8>,
    pub width: usize,
    pub height: usize,
    pub stride: usize,
}

pub struct MarkedSamples(SyntheticFrame);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Sample<'a> {
    pub bytes: &'a [u8],
    pub width: usize,
    pub height: usize,
    pub stride: usize,
}

impl MarkedSamples {
    fn sample(&self) -> Sample<'_> {
        let frame = &self.0;
        Sample {
            bytes: &frame.bytes,
            width: frame.width,
            height: frame.height,
            stride: frame.stride,
        }
    }

    pub fn screen(&self) -> Sample<'_> {
        self.sample()
    }

    pub fn recording(&self) -> Sample<'_> {
        self.sample()
    }

    pub fn recognition(&self) -> Sample<'_> {
        self.sample()
    }
}

/// A single successful composition supplies every synthetic consumer.
/// Inactive and blocked outcomes carry no frame.
pub fn prepare_samples(
    preview: Preview,
    session: Session,
    records: &[ApprovedTrace],
    mut frame: SyntheticFrame,
) -> Result<Option<MarkedSamples>, Blocked> {
    match decide(preview, session.organization, session.reference) {
        Decision::Inactive => return Ok(None),
        Decision::Blocked(reason) => return Err(reason),
        Decision::Ready => {}
    }
    let trace = unique_trace(records, session.organization, session.trace_number)
        .filter(|trace| trace.session_reference == session.reference)
        .ok_or(Blocked::MissingApproval)?;
    let result = compose(
        preview,
        session.organization,
        session.reference,
        Some(trace),
        BgraFrame {
            bytes: &mut frame.bytes,
            width: frame.width,
            height: frame.height,
            stride: frame.stride,
        },
    )?;
    match result {
        Composition::Inactive => Ok(None),
        Composition::Applied => {
            // The compositor has checked the product and buffer length.
            frame.bytes.truncate(frame.stride * frame.height);
            let visible = frame.width * 4;
            if visible < frame.stride {
                for row in frame.bytes.chunks_exact_mut(frame.stride) {
                    row[visible..].fill(0);
                }
            }
            Ok(Some(MarkedSamples(frame)))
        }
    }
}

#[cfg(test)]
#[path = "session_watermark_pipeline_tests.rs"]
mod tests;
