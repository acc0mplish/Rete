use serde::Serialize;
#[cfg(all(windows, feature = "profile-full", not(feature = "profile-controller")))]
use tauri::Manager;

const SUPPORTED: bool = cfg!(all(
    windows,
    feature = "profile-full",
    not(feature = "profile-controller")
));

#[derive(Debug, Serialize)]
pub(crate) struct WindowsLocalReadiness {
    install: &'static str,
    service: &'static str,
    tray: &'static str,
    console: &'static str,
    agent: &'static str,
}

fn check_console(
    supported: bool,
    webview: &str,
    window: &str,
    check: impl FnOnce() -> Option<WindowsLocalReadiness>,
) -> Option<WindowsLocalReadiness> {
    if supported && webview == crate::CONSOLE && window == crate::CONSOLE {
        check()
    } else {
        None
    }
}

pub(crate) fn read_for_console(window: &tauri::WebviewWindow) -> Option<WindowsLocalReadiness> {
    check_console(
        SUPPORTED,
        window.label(),
        window.as_ref().window().label(),
        || {
            #[cfg(all(windows, feature = "profile-full", not(feature = "profile-controller")))]
            return Some(snapshot::read(
                window.app_handle(),
                &window.state::<crate::AppState>(),
            ));
            #[cfg(not(all(
                windows,
                feature = "profile-full",
                not(feature = "profile-controller")
            )))]
            None
        },
    )
}

#[cfg(any(
    test,
    all(windows, feature = "profile-full", not(feature = "profile-controller"))
))]
mod snapshot {
    use super::WindowsLocalReadiness;
    use crate::status::ServicePhase;

    #[derive(Clone, Copy)]
    pub(super) struct Sample {
        pub install_service: Option<(&'static str, &'static str)>,
        pub tray_registered: bool,
        pub sessions: Option<(u32, u32)>,
        pub link: Option<(bool, ServicePhase)>,
    }

    fn compare_sessions(sessions: Option<(u32, u32)>) -> &'static str {
        match sessions {
            None | Some((0 | u32::MAX, _)) | Some((_, 0 | u32::MAX)) => "unknown",
            Some((local, active)) if local == active => "current",
            Some(_) => "different",
        }
    }

    pub(super) fn validate(before: Sample, after: Sample) -> WindowsLocalReadiness {
        let (install, service) = match (before.install_service, after.install_service) {
            (Some(("user", "not-applicable")), Some(("user", "not-applicable"))) => {
                ("user", "not-applicable")
            }
            (Some(("system", first)), Some(("system", last))) => (
                "system",
                match (first, last) {
                    ("running", "running") => "running",
                    ("stopped", "stopped") => "stopped",
                    _ => "unknown",
                },
            ),
            _ => ("unknown", "unknown"),
        };
        let tray = if before.tray_registered && after.tray_registered {
            "running"
        } else {
            "unknown"
        };
        let console = if before.sessions == after.sessions {
            compare_sessions(before.sessions)
        } else {
            "unknown"
        };
        let agent = match install {
            "user" => "not-applicable",
            "system" if before.link == after.link && tray == "running" => {
                match (service, console, before.link) {
                    ("running", "current", Some((true, ServicePhase::Unknown))) => "connected",
                    // The IPC observer uses Starting for a running SCM service
                    // in this console while it has no agent connection.
                    ("running", "current", Some((false, ServicePhase::Starting)))
                    | ("running", "different", Some((false, ServicePhase::Elsewhere)))
                    | ("stopped", "current" | "different", Some((false, ServicePhase::Stopped))) => {
                        "disconnected"
                    }
                    _ => "unknown",
                }
            }
            _ => "unknown",
        };
        WindowsLocalReadiness {
            install,
            service,
            tray,
            console,
            agent,
        }
    }

    #[cfg(all(windows, feature = "profile-full", not(feature = "profile-controller")))]
    pub(super) fn read(app: &tauri::AppHandle, state: &crate::AppState) -> WindowsLocalReadiness {
        use windows::Win32::System::RemoteDesktop::{
            ProcessIdToSessionId, WTSGetActiveConsoleSessionId,
        };
        use windows::Win32::System::Threading::GetCurrentProcessId;

        let sample = || {
            let install_service = crate::windows_install_readiness();
            let tray_registered = app.tray_by_id(crate::tray::TRAY_ID).is_some();
            // Compare only the current process session and the active console session.
            let mut local = 0;
            let sessions = unsafe {
                ProcessIdToSessionId(GetCurrentProcessId(), &mut local)
                    .ok()
                    .map(|()| (local, WTSGetActiveConsoleSessionId()))
            };
            let link = if state.service_mode {
                state
                    .hub
                    .borrow()
                    .service
                    .map(|link| (link.connected, link.phase))
            } else {
                None
            };
            Sample {
                install_service,
                tray_registered,
                sessions,
                link,
            }
        };
        let before = sample();
        let after = sample();
        validate(before, after)
    }
}

#[cfg(test)]
#[path = "windows_local_readiness_tests.rs"]
mod tests;
