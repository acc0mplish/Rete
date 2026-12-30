use super::{ClipSync, ClipboardReader, sequence};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct Sample {
    pub(super) seq: u32,
    epoch: u64,
    source: Source,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Source {
    #[cfg(any(target_os = "linux", test))]
    Offline,
    Baseline,
    Content,
}

#[cfg(any(target_os = "linux", test))]
impl Sample {
    pub(super) const INITIAL: Self = Self {
        seq: 1,
        epoch: 0,
        source: Source::Offline,
    };

    pub(super) fn lost(&mut self) {
        // Keep the ordinary sync retry bump, even for failed connection attempts.
        self.seq = self.seq.wrapping_add(1);
        self.epoch = self.epoch.wrapping_add(1);
        self.source = Source::Offline;
    }

    pub(super) fn restored(&mut self) {
        self.source = Source::Baseline;
    }

    pub(super) fn changed(&mut self) {
        self.seq = self.seq.wrapping_add(1);
        self.source = Source::Content;
    }
}

impl Sample {
    pub(super) fn ordinary(seq: u32) -> Self {
        Self {
            seq,
            epoch: 0,
            source: Source::Content,
        }
    }
}

impl ClipSync {
    pub(super) fn sample(&self) -> Sample {
        #[cfg(target_os = "linux")]
        if self.is_guarded() {
            return super::x11_watch::snapshot();
        }
        Sample::ordinary(sequence())
    }

    pub(super) fn read_sequence(&mut self, sample: Sample) -> Option<u32> {
        let Some(last) = self.last_seq else {
            self.last_seq = Some(sample);
            return None;
        };
        if last.epoch != sample.epoch {
            // The outage may fit between polls. Discard old results once, even
            // when the first real event has already arrived on the new watch.
            self.protected_reader = Some(ClipboardReader::shared_budget());
            self.last_seq = Some(Sample {
                source: Source::Baseline,
                ..sample
            });
        }
        if sample.source != Source::Content {
            self.last_seq = Some(sample);
            return None;
        }
        (self.last_seq != Some(sample)).then_some(sample.seq)
    }
}
