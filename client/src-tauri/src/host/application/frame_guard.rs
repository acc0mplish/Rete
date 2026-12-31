use std::sync::atomic::{AtomicU64, Ordering};

const READY: u64 = 1;
const RETIRED: u64 = 2;
const FAILED: u64 = 4;
const FLAGS_MASK: u64 = READY | RETIRED | FAILED;
const GENERATION_STEP: u64 = 1 << 8;

fn flags(word: u64) -> u64 {
    word & FLAGS_MASK
}

fn generation(word: u64) -> u64 {
    word >> 8
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct FrameToken(u64);

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum FrameDecision {
    Publish,
    Pause,
    Stop,
}

fn committed_state(word: u64, token: FrameToken) -> Option<u64> {
    (flags(word) & (RETIRED | FAILED) == 0 && generation(word) == token.0)
        .then_some(word | READY)
}

#[derive(Default)]
pub(crate) struct FrameGuard(AtomicU64);

impl FrameGuard {
    fn clear_ready(&self) {
        self.0.fetch_and(!READY, Ordering::AcqRel);
    }

    fn invalidate(&self) {
        // Clear readiness and advance the generation so copies that started before
        // this observation can no longer commit after a restore.
        let _ = self.0.fetch_update(Ordering::AcqRel, Ordering::Acquire, |word| {
            Some((word & !READY).wrapping_add(GENERATION_STEP))
        });
    }

    /// Capture the generation before copying a frame so minimize can invalidate it.
    pub(crate) fn begin_copy(&self) -> FrameToken {
        FrameToken(generation(self.0.load(Ordering::Acquire)))
    }

    pub(crate) fn after_copy(&self, minimized: bool) -> FrameDecision {
        let token = self.begin_copy();
        self.after_copy_at(token, minimized)
    }

    pub(crate) fn after_copy_at(&self, token: FrameToken, minimized: bool) -> FrameDecision {
        if minimized {
            if self.terminal() {
                return FrameDecision::Stop;
            }
            // A paused copy cannot prove the previous frame still matches the window.
            self.invalidate();
            return FrameDecision::Pause;
        }
        if self.commit_at(token, true) {
            FrameDecision::Publish
        } else if self.terminal() {
            FrameDecision::Stop
        } else {
            // The copy started before a minimize; wait for a fresh frame.
            FrameDecision::Pause
        }
    }

    pub(crate) fn commit(&self, available: bool) -> bool {
        let token = self.begin_copy();
        self.commit_at(token, available)
    }

    pub(crate) fn commit_at(&self, token: FrameToken, available: bool) -> bool {
        if !available {
            // An unavailable observation invalidates every previously published frame.
            self.clear_ready();
            return false;
        }
        self.0
            .fetch_update(Ordering::AcqRel, Ordering::Acquire, |word| {
                committed_state(word, token)
            })
            .is_ok()
    }

    pub(crate) fn minimize(&self) {
        // Observing a minimized window invalidates the last published frame and every
        // in-flight copy, even if the copy is skipped before `after_copy`.
        self.invalidate();
    }

    pub(crate) fn retire(&self) {
        self.0.fetch_or(RETIRED, Ordering::AcqRel);
    }

    pub(crate) fn fail(&self) {
        self.0.fetch_or(FAILED, Ordering::AcqRel);
    }

    fn terminal(&self) -> bool {
        flags(self.0.load(Ordering::Acquire)) & (RETIRED | FAILED) != 0
    }

    pub(crate) fn retired(&self) -> bool {
        flags(self.0.load(Ordering::Acquire)) & RETIRED != 0
    }

    pub(crate) fn failed(&self) -> bool {
        flags(self.0.load(Ordering::Acquire)) & FAILED != 0
    }

    pub(crate) fn ready(&self) -> bool {
        flags(self.0.load(Ordering::Acquire)) == READY
    }
}

#[cfg(test)]
#[path = "frame_guard_tests.rs"]
mod tests;
