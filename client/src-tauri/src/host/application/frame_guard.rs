use std::sync::atomic::{AtomicU8, Ordering};

const READY: u8 = 1;
const RETIRED: u8 = 2;
const FAILED: u8 = 4;

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum FrameDecision {
    Publish,
    Pause,
    Stop,
}

fn committed_state(state: u8, available: bool) -> Option<u8> {
    (available && state & (RETIRED | FAILED) == 0).then_some(state | READY)
}

#[derive(Default)]
pub(crate) struct FrameGuard(AtomicU8);

impl FrameGuard {
    pub(crate) fn after_copy(&self, minimized: bool) -> FrameDecision {
        if minimized {
            if self.0.load(Ordering::Acquire) & (RETIRED | FAILED) != 0 {
                return FrameDecision::Stop;
            }
            return FrameDecision::Pause;
        }
        if self.commit(true) {
            FrameDecision::Publish
        } else {
            FrameDecision::Stop
        }
    }

    pub(crate) fn commit(&self, available: bool) -> bool {
        self.0
            .fetch_update(Ordering::AcqRel, Ordering::Acquire, |state| {
                committed_state(state, available)
            })
            .is_ok()
    }

    pub(crate) fn retire(&self) {
        self.0.fetch_or(RETIRED, Ordering::AcqRel);
    }

    pub(crate) fn fail(&self) {
        self.0.fetch_or(FAILED, Ordering::AcqRel);
    }

    pub(crate) fn retired(&self) -> bool {
        self.0.load(Ordering::Acquire) & RETIRED != 0
    }

    pub(crate) fn failed(&self) -> bool {
        self.0.load(Ordering::Acquire) & FAILED != 0
    }

    pub(crate) fn ready(&self) -> bool {
        self.0.load(Ordering::Acquire) == READY
    }
}

#[cfg(test)]
#[path = "frame_guard_tests.rs"]
mod tests;
