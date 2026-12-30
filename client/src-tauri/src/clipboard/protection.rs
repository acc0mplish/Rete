use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock, Weak};
use std::time::Duration;

use rete_link::files::RemoteOffer;
use tokio::sync::watch;
use tracing::debug;

use super::{hash, image, set_text, with_checked_clipboard};

pub(super) type Guard = Option<Arc<dyn Fn() -> bool + Send + Sync>>;

pub(super) fn permitted(guard: &Guard) -> bool {
    guard.as_ref().is_none_or(|check| check())
}

#[cfg(any(windows, test))]
pub(super) fn guarded_read<T>(
    current: &dyn Fn() -> bool,
    read: impl FnOnce() -> Option<T>,
) -> Option<T> {
    if !current() {
        return None;
    }
    let result = read();
    if current() { result } else { None }
}

pub(super) fn retry_write(current: impl Fn() -> bool, mut write: impl FnMut() -> bool) -> bool {
    for attempt in 0..3 {
        if !current() {
            return false;
        }
        if write() {
            return true;
        }
        if attempt < 2 {
            std::thread::sleep(Duration::from_millis(40));
        }
    }
    false
}

#[derive(Default)]
pub(super) struct ClipboardWriter {
    state: Mutex<Writes>,
    changed: watch::Sender<()>,
}

#[derive(Default)]
struct Writes {
    running: bool,
    pending: Option<Update>,
    // Only the newest push can still have a live watch receiver, even after dequeue.
    latest: Weak<AtomicU64>,
}

pub(super) enum Write {
    Text(String),
    Image(Box<image::Incoming>),
}

pub(super) struct Update {
    pub(super) value: Write,
    synced: Weak<AtomicU64>,
    guard: Guard,
    changed: watch::Receiver<()>,
}

impl Update {
    pub(super) fn current(&self) -> bool {
        !self.changed.has_changed().unwrap_or(true)
            && self.synced.strong_count() != 0
            && permitted(&self.guard)
    }

    pub(super) fn write(&mut self) -> Option<u64> {
        let changed = self.changed.clone();
        let current = || {
            !changed.has_changed().unwrap_or(true)
                && self.synced.strong_count() != 0
                && permitted(&self.guard)
        };
        match &mut self.value {
            Write::Text(text) => retry_write(current, || {
                if self.guard.is_none() {
                    set_text(text).is_ok()
                } else {
                    with_checked_clipboard(&current, |clipboard| clipboard.set_text(text.as_str()))
                        .is_ok()
                }
            })
            .then(|| hash(text)),
            Write::Image(image) => image.write(&mut self.changed, current),
        }
    }
}

impl ClipboardWriter {
    pub(super) fn busy(&self) -> bool {
        self.state.lock().unwrap().running
    }

    pub(super) fn prepare_offer(
        &self,
        synced: &Arc<AtomicU64>,
        guard: &Guard,
        can_place: bool,
    ) -> bool {
        let mut state = self.state.lock().unwrap();
        if !permitted(guard) {
            return false;
        }
        if can_place || state.latest.ptr_eq(&Arc::downgrade(synced)) {
            self.changed.send_replace(());
            state.latest = Weak::new();
            let pending = state.pending.take();
            drop(state);
            drop(pending);
        }
        can_place
    }

    pub(super) fn apply_offer(
        &self,
        offer: RemoteOffer,
        synced: &Arc<AtomicU64>,
        guard: &Guard,
        applied: &Mutex<Option<RemoteOffer>>,
    ) {
        // Linux and Windows hand off to a platform queue that cannot carry the ticket.
        let can_place = guard.is_none() || !cfg!(any(windows, target_os = "linux"));
        if !self.prepare_offer(synced, guard, can_place) {
            offer.ready();
            return;
        }
        let mut applied = applied.lock().unwrap();
        if permitted(guard) {
            *applied = Some(offer.clone());
            crate::clipfiles::apply(offer);
        } else {
            offer.ready();
        }
    }

    pub(super) fn push(&self, value: Write, synced: &Arc<AtomicU64>, guard: &Guard) -> bool {
        let mut state = self.state.lock().unwrap();
        if !permitted(guard) {
            return false;
        }
        self.changed.send_replace(());
        state.latest = Arc::downgrade(synced);
        state.pending = Some(Update {
            value,
            synced: state.latest.clone(),
            guard: guard.clone(),
            changed: self.changed.subscribe(),
        });
        !std::mem::replace(&mut state.running, true)
    }

    pub(super) fn drain(&self, mut write: impl FnMut(&mut Update) -> Option<u64>) {
        loop {
            let mut update = {
                let mut state = self.state.lock().unwrap();
                match state.pending.take() {
                    Some(update) => update,
                    None => {
                        state.running = false;
                        state.latest = Weak::new();
                        return;
                    }
                }
            };
            if !update.current() {
                continue;
            }
            if let Some(h) = write(&mut update) {
                if let Some(synced) = update.synced.upgrade() {
                    synced.store(h, Ordering::Release);
                }
            } else {
                debug!("clipboard write skipped or failed");
            }
        }
    }
}

pub(super) fn writer() -> &'static Arc<ClipboardWriter> {
    static WRITER: OnceLock<Arc<ClipboardWriter>> = OnceLock::new();
    WRITER.get_or_init(Arc::default)
}
