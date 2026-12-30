use std::collections::VecDeque;
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

pub(super) type Guard = Arc<dyn Fn() -> bool + Send + Sync>;

/// Bounded packet queue shared between the session's `MicSink` and the
/// playback thread. Releasing it clears packets that arrived before the lease
/// ended, so queued audio cannot leak past a lease transition.
pub(super) struct PacketQueue {
    inner: Mutex<QueueInner>,
    ready: Condvar,
    guard: Option<Guard>,
}

struct QueueInner {
    packets: VecDeque<Vec<u8>>,
    capacity: usize,
    closed: bool,
}

impl PacketQueue {
    #[cfg(test)]
    pub(super) fn new(capacity: usize) -> Self {
        Self::with_guard(capacity, None)
    }

    pub(super) fn with_guard(capacity: usize, guard: Option<Guard>) -> Self {
        Self {
            inner: Mutex::new(QueueInner {
                packets: VecDeque::with_capacity(capacity),
                capacity,
                closed: false,
            }),
            ready: Condvar::new(),
            guard,
        }
    }

    // The ticket callback finishes before taking the queue lock or entering a backend.
    pub(super) fn protection_valid(&self) -> bool {
        let Some(guard) = &self.guard else {
            return true;
        };
        if self.is_closed() {
            return false;
        }
        if !guard() {
            self.release();
            return false;
        }
        !self.is_closed()
    }

    pub(super) fn push(&self, packet: Vec<u8>) {
        if !self.protection_valid() {
            return;
        }
        let mut inner = self.inner.lock().unwrap();
        if inner.closed || inner.packets.len() >= inner.capacity {
            return;
        }
        inner.packets.push_back(packet);
        drop(inner);
        self.ready.notify_one();
    }

    pub(super) fn release(&self) {
        let mut inner = self.inner.lock().unwrap();
        inner.closed = true;
        inner.packets.clear();
        drop(inner);
        self.ready.notify_all();
    }

    pub(super) fn is_closed(&self) -> bool {
        self.inner.lock().unwrap().closed
    }

    pub(super) fn recv_timeout(&self, timeout: Duration) -> Option<Vec<u8>> {
        let deadline = Instant::now() + timeout;
        loop {
            if !self.protection_valid() {
                return None;
            }
            let mut inner = self.inner.lock().unwrap();
            if let Some(packet) = inner.packets.pop_front() {
                return Some(packet);
            }
            if inner.closed {
                return None;
            }
            let now = Instant::now();
            if now >= deadline {
                return None;
            }
            drop(self.ready.wait_timeout(inner, deadline - now).unwrap());
        }
    }

    pub(super) fn try_recv(&self) -> Option<Vec<u8>> {
        if !self.protection_valid() {
            return None;
        }
        self.inner.lock().unwrap().packets.pop_front()
    }

    #[cfg(test)]
    pub(super) fn queued(&self) -> usize {
        self.inner.lock().unwrap().packets.len()
    }
}
