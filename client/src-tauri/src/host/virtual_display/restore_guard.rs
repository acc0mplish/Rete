#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct Owner {
    pub(super) session: u64,
    generation: u64,
}

impl Owner {
    pub(super) fn new(session: u64, generation: u64) -> Self {
        Self { session, generation }
    }

    pub(super) fn matches(self, current: Option<u64>) -> bool {
        current == Some(self.generation)
    }
}

/// Departure can release a managed virtual device only with a known local
/// display still active. It never authorizes a physical layout write.
#[cfg(any(windows, test))]
pub(super) fn can_disable_after_departure(
    managed: bool, enabled: Option<bool>, local_active: Option<bool>,
) -> bool {
    managed && enabled == Some(true) && local_active == Some(true)
}

// Unknown driver state suspends permission without surrendering ownership.
#[cfg(any(windows, test))]
pub(super) fn observe_owned(managed: &mut bool, enabled: Option<bool>) -> bool {
    if enabled == Some(false) { *managed = false; }
    *managed && enabled == Some(true)
}

#[cfg(any(windows, test))]
use super::plan::{Facts, Plan, Step, Wants};

#[cfg(any(windows, test))]
pub(super) fn isolation_lost(plan: &Plan, privacy: bool, enabled: Option<bool>) -> bool {
    plan.isolated && privacy && enabled != Some(true)
}

#[cfg(any(windows, test))]
pub(super) fn recovery_pending(plan: &Plan, privacy: bool) -> bool {
    plan.isolated && !privacy
}

#[cfg(any(windows, test))]
pub(super) fn revoke_isolation(w: &mut super::Wanted, usable: bool) {
    w.set_usable(usable);
    w.on = false;
    w.holders.clear();
    w.linger = None;
    let detail = if usable {
        "virtual display lost during privacy mode"
    } else {
        "virtual display driver unavailable during privacy mode"
    };
    w.failed = Some(detail.into());
}

#[cfg(any(windows, test))]
pub(super) fn owned_disable<E>(
    managed: &std::cell::Cell<bool>,
    enabled: Option<bool>,
    disable: impl FnOnce() -> Result<(), E>,
) -> Option<impl FnOnce() -> Result<(), E>> {
    if enabled == Some(false) { managed.set(false); }
    (managed.get() && enabled == Some(true)).then_some(move || {
        disable()?;
        managed.set(false);
        Ok(())
    })
}

#[cfg(any(windows, test))]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Purpose {
    Planned, RestorePrivacy, Departure, Extension, ManualLayout, Resolution,
}

#[cfg(any(windows, test))]
impl Purpose {
    pub(super) fn planned(plan: &Plan, wants: Wants, departed: bool) -> Self {
        match (departed, plan.isolated, wants.extend) {
            (_, true, _) => Self::RestorePrivacy,
            (_, false, true) => Self::Extension,
            (true, false, false) => Self::Departure,
            (false, _, _) => Self::Planned,
        }
    }

    pub(super) fn for_rebuild(wants: Wants) -> Option<Self> {
        wants.layout.then_some(Self::ManualLayout)
    }

    pub(super) fn decide(
        self,
        plan: &Plan,
        wants: Wants,
        managed: &mut bool,
        enabled: impl FnOnce() -> Option<bool>,
        facts: impl FnOnce() -> Option<Facts>,
    ) -> Step {
        if wants.privacy {
            return Step::Idle;
        }
        if !observe_owned(managed, enabled()) {
            return if self == Self::RestorePrivacy { Step::Restore } else { Step::Idle };
        }
        let allowed = match self {
            Self::RestorePrivacy | Self::Extension => true,
            Self::Departure => facts().is_some_and(|f| {
                can_disable_after_departure(
                    *managed,
                    Some(f.enabled),
                    Some(f.physical_active && !f.physical_stale),
                )
            }),
            Self::ManualLayout | Self::Resolution => facts().is_some_and(|f| {
                if self == Self::Resolution {
                    plan.can_resize_fill(wants, &f)
                } else {
                    wants.layout && wants.sessions && !wants.extend && !plan.isolated
                        && f.enabled && !f.physical_stale
                        && (f.physical_active
                            || (f.virtual_active && f.physical_connected.is_empty()))
                }
            }),
            Self::Planned => true,
        };
        if allowed { Step::Disable } else { Step::Idle }
    }
}

#[cfg(any(windows, test))]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum LocalLayout {
    Viable, NeedsRecovery, NoPhysical, Uncertain,
}

#[cfg(any(windows, test))]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum RestoreOutcome {
    Preserved, Restored, Deferred(LocalLayout),
}

// A separate fill plan retains retry timers without touching isolation or authorizing teardown.
#[cfg(any(windows, test))]
pub(super) fn pending_step(
    fill: &mut Plan, wants: Wants, f: &Facts, local: LocalLayout, now: std::time::Instant,
) -> Step {
    if wants.privacy || !wants.sessions || local != LocalLayout::NoPhysical
        || f.physical_active || f.physical_stale || !f.physical_connected.is_empty()
    {
        return Step::Restore;
    }
    match fill.pending_fill(wants, f, now) {
        step @ (Step::Enable | Step::Attach | Step::Wait | Step::Idle | Step::Backoff) => step,
        _ => Step::Wait,
    }
}

#[cfg(any(windows, test))]
pub(super) fn restore_local<E>(
    plan: &mut Plan,
    mut inspect: impl FnMut() -> Result<LocalLayout, E>,
    disable_owned: Option<impl FnOnce() -> Result<(), E>>,
    restore: impl FnOnce() -> Result<(), E>,
    clear_marker: impl FnOnce(),
) -> Result<RestoreOutcome, E> {
    use LocalLayout::*;
    use RestoreOutcome::*;

    let mut live = inspect()?;
    if live == NeedsRecovery && let Some(disable) = disable_owned {
        disable()?;
        live = inspect()?;
    }
    let outcome = match live {
        Viable => Preserved,
        NeedsRecovery => {
            restore()?;
            let live = inspect()?;
            if live != Viable {
                return Ok(Deferred(live));
            }
            Restored
        }
        NoPhysical | Uncertain => return Ok(Deferred(live)),
    };
    clear_marker();
    plan.isolated = false;
    Ok(outcome)
}

#[cfg(test)]
#[path = "local_restore_tests.rs"]
mod local_restore_tests;
#[cfg(test)]
#[path = "restore_guard_tests.rs"]
mod tests;
