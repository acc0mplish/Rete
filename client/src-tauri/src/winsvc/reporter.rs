//! Process-local ownership observations. No registration secrets or delivery.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Scope {
    System,
    User,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Login {
    session: u32,
    active: Option<bool>,
}

#[derive(Default)]
pub(crate) struct Reporter {
    owner: Option<(Scope, u128)>,
    login: Option<Login>,
    generation: u32,
    stopped: bool,
}

impl Reporter {
    fn start(&mut self, scope: Scope, instance: u128) {
        if !self.stopped && self.owner.is_none() {
            self.owner = Some((scope, instance));
            if scope == Scope::User {
                self.generation = 1;
            }
        }
    }

    fn console(&mut self, session: u32) {
        if !matches!(self.owner, Some((Scope::System, _))) {
            return;
        }
        if session == 0 || session == u32::MAX {
            self.login = None;
        } else if self.login.is_none_or(|login| login.session != session) {
            self.login = Some(Login { session, active: None });
            self.generation = self.generation.saturating_add(1);
        }
    }

    fn login_changed(&mut self, session: u32, active: bool) {
        let Some(login) = self.login.as_mut().filter(|login| login.session == session) else {
            return;
        };
        if login.active != Some(active) {
            login.active = Some(active);
            if active {
                self.generation = self.generation.saturating_add(1);
            }
        }
    }

    fn stop(&mut self) {
        self.stopped = true;
        self.owner = None;
        self.login = None;
    }
}

#[cfg(windows)]
mod native {
    use std::sync::Mutex;

    use windows::Win32::System::RemoteDesktop::WTSSESSION_NOTIFICATION;
    use windows::Win32::System::Services::{
        SERVICE_RUNNING, SERVICE_STATUS_CURRENT_STATE, SERVICE_STOP_PENDING, SERVICE_STOPPED,
    };
    use windows::Win32::UI::WindowsAndMessaging::{WTS_SESSION_LOGOFF, WTS_SESSION_LOGON};

    use super::{Reporter, Scope};

    static REPORTER: Mutex<Reporter> = Mutex::new(Reporter {
        owner: None,
        login: None,
        generation: 0,
        stopped: false,
    });

    pub(crate) fn service_status(
        state: SERVICE_STATUS_CURRENT_STATE,
        publish: impl FnOnce() -> bool,
    ) {
        if state == SERVICE_STOP_PENDING || state == SERVICE_STOPPED {
            stop();
        }
        if publish() && state == SERVICE_RUNNING {
            REPORTER.lock().unwrap().start(Scope::System, rand::random());
        }
    }

    pub(crate) fn observe_console(read: impl FnOnce() -> u32) -> u32 {
        let mut reporter = REPORTER.lock().unwrap();
        let session = read();
        reporter.console(session);
        session
    }

    /// The SCM supplies a WTSSESSION_NOTIFICATION for session-change controls.
    pub(crate) unsafe fn session_notification(event: u32, data: *mut core::ffi::c_void) {
        if !matches!(event, WTS_SESSION_LOGON | WTS_SESSION_LOGOFF) {
            return;
        }
        let Some(data) = (unsafe { data.cast::<WTSSESSION_NOTIFICATION>().as_ref() }) else {
            return;
        };
        if data.cbSize as usize >= size_of::<WTSSESSION_NOTIFICATION>() {
            REPORTER.lock().unwrap().login_changed(data.dwSessionId, event == WTS_SESSION_LOGON);
        }
    }

    pub(crate) fn tray_created(app: &tauri::AppHandle) {
        use crate::winsvc::{system_install_present, user};
        if !matches!(system_install_present(), Ok(false)) || !user::installed_here() {
            return;
        }
        let lifecycle = tauri::plugin::Builder::<tauri::Wry>::new("windows-ownership")
            .on_event(|_, event| {
                if matches!(event, tauri::RunEvent::Exit) {
                    stop();
                }
            })
            .build();
        if app.plugin(lifecycle).is_ok() {
            REPORTER.lock().unwrap().start(Scope::User, rand::random());
        }
    }

    pub(crate) fn stop() {
        REPORTER.lock().unwrap().stop();
    }
}

#[cfg(windows)]
pub(crate) use native::*;

#[cfg(test)]
#[path = "reporter_tests.rs"]
mod tests;
#[cfg(test)]
#[path = "reporter_fixture.rs"]
mod fixture;
