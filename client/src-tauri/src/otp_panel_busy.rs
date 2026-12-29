use super::{Access, Instant, Mutex, Panel, Phase, Validity, profile};

pub(super) struct State<W> {
    busy: bool,
    last: u64,
    panel: Option<Panel<W>>,
}

impl<W> State<W> {
    pub(super) const fn new() -> Self {
        Self {
            busy: false,
            last: 0,
            panel: None,
        }
    }

    pub(super) fn reserve(
        &mut self,
        register: bool,
        bundle: String,
        window: W,
        access: Access,
        clock: fn() -> Option<(u64, Instant)>,
    ) -> Option<u64> {
        if self
            .panel
            .as_mut()
            .is_some_and(|panel| panel.checked(&clock, |_| ()).is_some())
            || !access.current()
        {
            return None;
        }
        self.last = self.last.checked_add(1)?;
        self.panel = Some(Panel {
            token: self.last,
            register,
            bundle,
            window,
            access,
            phase: Phase::Input,
            validity: None,
        });
        Some(self.last)
    }

    pub(super) fn matching(&mut self, token: u64) -> Option<&mut Panel<W>> {
        self.panel.as_mut().filter(|panel| panel.token == token)
    }

    pub(super) fn remove(&mut self, token: u64) -> Option<Panel<W>> {
        self.matching(token)?.access.grant.cancel();
        self.panel.take()
    }
}

// The synchronous worker owns this slot independently of any panel token.
// The result lock is acquired later, so it drops before this guard.
struct Busy<'a, W>(&'a Mutex<State<W>>);

impl<W> Drop for Busy<'_, W> {
    fn drop(&mut self) {
        if let Ok(mut state) = self.0.lock() {
            state.busy = false;
        }
    }
}

pub(super) fn submit_with<W>(
    state: &Mutex<State<W>>,
    token: u64,
    alias: &[u8],
    clock: impl Fn() -> Option<(u64, Instant)>,
    work: impl FnOnce(bool, &[u8; 16], &Access) -> Option<Phase>,
) -> bool {
    let begin = || {
        let mut state = state.lock().ok()?;
        if state.busy {
            return None;
        }
        let panel = state.matching(token)?;
        if panel.checked(&clock, |_| ()).is_none() || !matches!(panel.phase, Phase::Input) {
            return None;
        }
        let profile = profile(&panel.bundle, alias)?;
        if !panel.register {
            let (wall, tick) = clock()?;
            panel.validity = Some((Validity::new(wall, tick), wall));
        }
        panel.phase = Phase::Working;
        let request = (panel.register, profile, panel.access.clone());
        state.busy = true;
        Some(request)
    };
    let Some((register, profile, access)) = begin() else {
        return false;
    };
    let _busy = Busy(state);
    let result = if access.current() {
        work(register, &profile, &access)
    } else {
        None
    };
    let Ok(mut state) = state.lock() else {
        return false;
    };
    let Some(panel) = state.matching(token) else {
        return false;
    };
    panel
        .checked(&clock, |panel| {
            let success = result.is_some();
            panel.phase = result.unwrap_or(Phase::Input);
            if !success {
                panel.validity = None;
            }
            success
        })
        .unwrap_or(false)
}
