use std::io;
use std::sync::Mutex;
use std::time::Instant;

use super::super::virtual_display;
use super::{Action, RECONNECT, STATE, State, lock, state};

impl State {
    fn begin_linger(&mut self) {
        // A running wait already has a distinct epoch. Keep its timer valid.
        if !self.waiting {
            self.epoch += 1;
        }
        self.release_floor = self.epoch;
    }
}

pub(in crate::host) fn begin_linger() {
    state().begin_linger();
}

#[derive(Clone, Copy)]
pub(in crate::host) struct Release<'a> {
    state: &'a Mutex<State>,
    epoch: u64,
}

impl Release<'_> {
    // Only acquire under the display lock. Keep the guard through the mutation.
    pub(in crate::host) fn guard(&self) -> Option<(impl Drop + '_, bool)> {
        let state = self.state.lock().unwrap();
        let waiting = state.waiting;
        (!state.stopping && self.epoch >= state.release_floor).then_some((state, waiting))
    }
}

fn release(epoch: u64) {
    virtual_display::release_privacy(Release {
        state: &STATE,
        epoch,
    });
}

pub(super) fn run(transition: impl FnOnce(&mut State) -> Action) {
    let (action, epoch) = {
        let mut state = state();
        (transition(&mut state), state.epoch)
    };
    dispatch(action, epoch);
}

fn dispatch(action: Action, epoch: u64) {
    match action {
        Action::Nothing => {}
        Action::Release => release(epoch),
        Action::Wait(epoch) => spawn_or_recover(
            spawn,
            move || {
                std::thread::sleep(RECONNECT);
                run(|s| s.expire(epoch));
            },
            move || recover_failed_action(&STATE, action, virtual_display::release_privacy),
        ),
        Action::End(epoch) => spawn_or_recover(
            spawn,
            move || {
                lock(|| state().may_dispatch(epoch, Instant::now()));
                release(epoch);
            },
            move || recover_failed_action(&STATE, action, virtual_display::release_privacy),
        ),
    }
}

pub(super) fn local_input() {
    let epoch = {
        let mut state = state();
        if state.local_input(Instant::now()) != Action::Release {
            return;
        }
        state.epoch
    };
    tracing::info!("someone at the computer wants to use it, not waiting for reconnection");
    schedule_local_release(
        spawn,
        move || release(epoch),
        |cleanup| {
            // The OS input callback must return to its event loop before display teardown.
            let runtime = state().cleanup_runtime.clone();
            if let Some(runtime) = runtime {
                runtime.spawn(async move { cleanup() });
            } else {
                tauri::async_runtime::spawn(async move { cleanup() });
            }
        },
    );
}

fn schedule_local_release<F>(
    start: impl FnOnce(F) -> io::Result<()>,
    cleanup: F,
    defer: impl FnOnce(F),
) where
    F: FnOnce() + Copy,
{
    spawn_or_recover(start, cleanup, || defer(cleanup));
}

fn recover_failed_action<'a>(
    state: &'a Mutex<State>,
    action: Action,
    release_privacy: impl FnOnce(Release<'a>),
) {
    let epoch = match action {
        Action::Wait(epoch) => {
            let mut state = state.lock().unwrap();
            if epoch != state.epoch || !state.waiting || state.stopping {
                return;
            }
            state.stop_waiting(false);
            state.epoch
        }
        Action::End(epoch) => epoch,
        _ => return,
    };
    release_privacy(Release { state, epoch });
}

fn spawn_or_recover<F>(start: impl FnOnce(F) -> io::Result<()>, worker: F, recover: impl FnOnce())
where
    F: FnOnce(),
{
    if let Err(error) = start(worker) {
        tracing::warn!("can't start session ending worker: {error}");
        recover();
    }
}

fn spawn(worker: impl FnOnce() + Send + 'static) -> io::Result<()> {
    std::thread::Builder::new()
        .name("rete-session-end".into())
        .spawn(worker)
        .map(|_| ())
}

#[cfg(test)]
fn check_join(desktop: bool) {
    for dropped in [false, true] {
        let state = &Mutex::new(State::default());
        assert!(state.lock().unwrap().join(1, true));
        virtual_display::ending_release::check_unprotected(
            desktop,
            || state.lock().unwrap().begin_linger(),
            || {
                let mut s = state.lock().unwrap();
                let Action::End(epoch) = s.leave(1, true) else {
                    panic!("expected desktop ending");
                };
                assert!(s.may_dispatch(epoch, Instant::now()));
                assert_eq!(s.join(2, desktop), desktop);
                assert!(!s.may_dispatch(epoch, Instant::now()));
                Release { state, epoch }
            },
            dropped.then_some(|| {
                let action = state.lock().unwrap().leave(2, false);
                assert!(matches!(action, Action::Wait(_)));
            }),
        );
    }
}

#[cfg(test)]
#[path = "ending_recovery_tests.rs"]
mod tests;
