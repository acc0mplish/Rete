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
    fn clear_ready(&self) {
        self.0.fetch_and(!READY, Ordering::AcqRel);
    }

    pub(crate) fn after_copy(&self, minimized: bool) -> FrameDecision {
        if minimized {
            if self.0.load(Ordering::Acquire) & (RETIRED | FAILED) != 0 {
                return FrameDecision::Stop;
            }
            // A paused copy cannot prove the previous frame still matches the window.
            self.clear_ready();
            return FrameDecision::Pause;
        }
        if self.commit(true) {
            FrameDecision::Publish
        } else {
            FrameDecision::Stop
        }
    }

    pub(crate) fn commit(&self, available: bool) -> bool {
        if !available {
            // An unavailable observation invalidates every previously published frame.
            self.clear_ready();
            return false;
        }
        self.0
            .fetch_update(Ordering::AcqRel, Ordering::Acquire, |state| {
                committed_state(state, true)
            })
            .is_ok()
    }

    pub(crate) fn minimize(&self) {
        // Observing a minimized window invalidates the last published frame even if
        // the copy is skipped before `after_copy`; terminal flags are preserved.
        self.clear_ready();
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
