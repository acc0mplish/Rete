use std::sync::mpsc;

use tokio::sync::watch;

use super::*;
use crate::status::AppStatus;

struct Projection {
    rule: Option<LockOnEndRule>,
    actual: Option<bool>,
}

/// One writer per observed hub. A borrowed view cannot stall another hub.
/// Wakeups carry no state and at most one can wait behind an active write.
pub(super) struct View {
    hub: Weak<watch::Sender<AppStatus>>,
    pending: Arc<Mutex<Option<Projection>>>,
    wake: mpsc::SyncSender<()>,
}

impl View {
    pub(super) fn new(hub: &StatusHub) -> Self {
        let (wake, events) = mpsc::sync_channel(1);
        let view = Self {
            hub: Arc::downgrade(hub),
            pending: Arc::new(Mutex::new(None)),
            wake,
        };
        let target = view.hub.clone();
        let pending = view.pending.clone();
        std::thread::spawn(move || {
            while events.recv().is_ok() {
                let Some(hub) = target.upgrade() else {
                    break;
                };
                // Take the newest projection only after acquiring the watch
                // write lock. Never carry a snapshot across a blocked write.
                hub.send_if_modified(|status| {
                    let mut slot = pending.lock().unwrap();
                    let Some(next) = slot.take() else {
                        return false;
                    };
                    let host = &mut status.host;
                    let actual = next.actual.or(host.lock_on_end);
                    let changed = host.lock_on_end_rule != next.rule || host.lock_on_end != actual;
                    host.lock_on_end_rule = next.rule;
                    host.lock_on_end = actual;
                    changed
                });
            }
        });
        view
    }

    pub(super) fn matches(&self, hub: &StatusHub) -> bool {
        self.hub.ptr_eq(&Arc::downgrade(hub))
    }

    pub(super) fn schedule(&self, rule: &Option<LockOnEndRule>, actual: Option<bool>) -> bool {
        if self.hub.strong_count() == 0 {
            return false;
        }
        let next = Projection {
            rule: rule.clone(),
            actual,
        };
        if self.pending.lock().unwrap().replace(next).is_some() {
            return true;
        }
        !matches!(
            self.wake.try_send(()),
            Err(mpsc::TrySendError::Disconnected(_))
        )
    }

    #[cfg(test)]
    pub(super) fn idle(&self) -> bool {
        self.hub.strong_count() == 0 || self.pending.lock().unwrap().is_none()
    }
}

#[cfg(test)]
#[path = "publish_tests.rs"]
mod tests;
