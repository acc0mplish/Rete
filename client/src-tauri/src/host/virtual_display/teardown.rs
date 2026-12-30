use super::{Hub, Instant, Wanted, input_protection, privacy_status};

impl Wanted {
    // Fence pending work even if the previous request never reached On.
    pub(super) fn begin_privacy_cycle(&mut self) {
        self.privacy_cycle = self.privacy_cycle.wrapping_add(1);
        self.on = false;
        #[cfg(windows)]
        {
            self.screen_only = false;
        }
    }

    #[cfg(target_os = "macos")]
    pub(super) fn set_curtain_available(&mut self, available: bool) {
        if self.curtain && !available {
            self.begin_privacy_cycle();
        }
        self.curtain = available;
    }

    #[cfg(any(windows, target_os = "macos", test))]
    pub(super) fn current_privacy(&self, cycle: u64) -> bool {
        !self.stopping && self.privacy_cycle == cycle && self.privacy(Instant::now())
    }

    #[cfg(any(windows, target_os = "macos", test))]
    pub(super) fn confirm_protection(&mut self, cycle: u64, ready: bool) {
        if self.privacy_cycle != cycle {
            return;
        }
        let on = ready && self.current_privacy(cycle);
        if on && !self.on {
            tracing::info!("privacy mode is on");
        }
        self.on = on;
    }
}

impl Hub {
    pub(super) fn publish_privacy(&self, w: &Wanted) {
        let next = privacy_status(w, Instant::now());
        if self.privacy.send_if_modified(|old| input_protection::update(old, next)) {
            self.displays.send_modify(|g| *g = g.wrapping_add(1));
        }
    }

    pub(super) fn stop_privacy(&self, w: &mut Wanted) {
        w.stopping = true;
        w.begin_privacy_cycle();
        self.publish_privacy(w);
    }

    #[cfg(any(windows, target_os = "macos", test))]
    pub(super) fn release_protection<T>(&self, resource: &mut Option<T>) {
        {
            let mut w = self.wants.lock().unwrap();
            if resource.is_some() || w.on {
                w.begin_privacy_cycle();
            }
            self.publish_privacy(&w);
        }
        // Hook and curtain destructors may join threads that need the hub.
        drop(resource.take());
    }
}

#[cfg(test)]
#[path = "teardown_tests.rs"]
mod tests;
