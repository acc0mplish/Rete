use rete_link::ServerState;

use crate::status::{
    AppStatus, HostStatus, HostView, ServiceObservation, ServicePhase, ServiceStatus,
};

#[test]
fn disconnected_service_requires_confirmed_state_and_valid_sessions() {
    use ServiceObservation as Scm;
    use ServicePhase as Phase;

    let cases = [
        (Scm::Unknown, 7, 7, Phase::Unknown),
        (Scm::Unknown, 7, 8, Phase::Unknown),
        (Scm::Unknown, 7, u32::MAX, Phase::Unknown),
        (Scm::Missing, 7, 7, Phase::Stopped),
        (Scm::Stopped, 7, u32::MAX, Phase::Stopped),
        (Scm::Starting, 7, 8, Phase::Starting),
        (Scm::Stopping, 7, 7, Phase::Unknown),
        (Scm::Stopping, 7, 8, Phase::Unknown),
        (Scm::Stopping, 7, u32::MAX, Phase::Unknown),
        (Scm::Running, 0, 8, Phase::Unknown),
        (Scm::Running, u32::MAX, u32::MAX, Phase::Unknown),
        (Scm::Running, 7, 0, Phase::Unknown),
        (Scm::Stopped, 7, 0, Phase::Unknown),
        (Scm::Missing, 0, 8, Phase::Unknown),
        (Scm::Running, 7, u32::MAX, Phase::NoConsole),
        (Scm::Running, 7, 8, Phase::Elsewhere),
        (Scm::Running, 7, 7, Phase::Starting),
    ];
    for (state, local, console, expected) in cases {
        assert_eq!(
            state.phase(local, console),
            expected,
            "{state:?}, {local}, {console}"
        );
    }
}

#[test]
fn different_active_console_does_not_confirm_a_host() {
    let status = AppStatus {
        service: Some(ServiceStatus {
            connected: false,
            phase: ServiceObservation::Running.phase(7, 8),
            autostart: false,
        }),
        ..AppStatus::default()
    };

    let view = HostView::of(&status, false);
    assert_eq!(view.runtime, "elsewhere");
    assert_eq!(view.server, ServerState::Connecting);
    assert_eq!(view.code, None);
    assert_eq!(view.pairing, None);
    assert!(view.controllers.is_empty());
}

#[test]
fn service_view_uses_phase_only_without_a_pipe() {
    use ServicePhase::*;

    let mut status = AppStatus {
        host: HostStatus {
            server: ServerState::Connected,
            code: Some(123),
            pairing: Some("456789".to_owned()),
            lock_on_end: Some(true),
            ..HostStatus::default()
        },
        ..AppStatus::default()
    };
    for (phase, runtime) in [
        (Unknown, "unknown"),
        (Stopped, "stopped"),
        (Starting, "starting"),
        (Elsewhere, "elsewhere"),
        (NoConsole, "no-console"),
    ] {
        for connected in [true, false] {
            status.service = Some(ServiceStatus {
                connected,
                phase,
                autostart: true,
            });
            // Keep the Linux display probe outside this synthetic fixture.
            let view = HostView::of(&status, false);
            if connected {
                assert_eq!(view.runtime, "running");
                assert_eq!(view.code.as_deref(), Some("000123"));
                assert_eq!(view.pairing.as_deref(), Some("456789"));
                assert_eq!(view.lock_on_end, Some(true));
            } else {
                assert_eq!(view.runtime, runtime);
                assert_eq!(view.server, ServerState::Connecting);
                assert_eq!(view.code, None);
                assert_eq!(view.pairing, None);
                assert_eq!(view.lock_on_end, None);
            }
        }
    }
    status.service = None;
    assert_eq!(HostView::of(&status, false).runtime, "running");
}
