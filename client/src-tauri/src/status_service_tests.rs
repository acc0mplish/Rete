use rete_link::ServerState;

use crate::status::{
    AppStatus, HostStatus, HostView, LockOnEndRule, ServiceObservation, ServicePhase, ServiceStatus,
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
            lock_on_end_rule: Some(LockOnEndRule::Conflict),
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
                assert_eq!(view.lock_on_end_rule, Some(LockOnEndRule::Conflict));
            } else {
                assert_eq!(view.runtime, runtime);
                assert_eq!(view.server, ServerState::Connecting);
                assert_eq!(view.code, None);
                assert_eq!(view.pairing, None);
                assert_eq!(view.lock_on_end, None);
                assert_eq!(view.lock_on_end_rule, None);
            }
        }
    }
    status.service = None;
    assert_eq!(HostView::of(&status, false).runtime, "running");
}

#[test]
fn lock_on_end_rule_json_preserves_the_actual_setting() {
    use serde_json::{json, to_value};

    let reason = "Synthetic policy reason";
    let mut status = AppStatus::default();
    status.host.lock_on_end = Some(false);
    for (rule, expected) in [
        (
            LockOnEndRule::Fixed {
                on: true,
                reason: reason.to_owned(),
            },
            json!({"kind": "fixed", "on": true, "reason": reason}),
        ),
        (LockOnEndRule::Conflict, json!({"kind": "conflict"})),
        (LockOnEndRule::Unavailable, json!({"kind": "unavailable"})),
    ] {
        status.host.lock_on_end_rule = Some(rule);
        let ipc = to_value(&status.host).unwrap();
        assert_eq!(ipc["lock_on_end_rule"], expected);
        assert_eq!(ipc["lock_on_end"], false);
        assert_eq!(
            serde_json::from_value::<HostStatus>(ipc).unwrap(),
            status.host
        );

        let view = HostView::of(&status, false);
        let ui = to_value(&view).unwrap();
        assert_eq!(ui["lockOnEndRule"], expected);
        assert_eq!(ui["lockOnEnd"], false);
        assert!(!format!("{status:?} {view:?}").contains(reason));
    }
}

#[test]
fn lock_on_end_rule_is_optional_for_old_payloads() {
    let host = HostStatus {
        lock_on_end: Some(true),
        ..HostStatus::default()
    };
    let legacy = serde_json::to_value(&host).unwrap();
    assert!(legacy.get("lock_on_end_rule").is_none());
    assert_eq!(serde_json::from_value::<HostStatus>(legacy).unwrap(), host);

    let status = AppStatus {
        host,
        ..AppStatus::default()
    };
    let ui = serde_json::to_value(HostView::of(&status, false)).unwrap();
    assert!(ui.get("lockOnEndRule").is_none());
    assert_eq!(ui["lockOnEnd"], true);
}

#[cfg(not(feature = "profile-agent"))]
#[test]
fn lock_on_end_rule_disables_tray_action_until_release() {
    let mut status = AppStatus::default();
    status.host.lock_on_end = Some(false);
    for rule in [
        LockOnEndRule::Fixed {
            on: true,
            reason: "Synthetic policy reason".to_owned(),
        },
        LockOnEndRule::Conflict,
        LockOnEndRule::Unavailable,
    ] {
        status.host.lock_on_end_rule = Some(rule);
        assert!(crate::tray::toggle_action(&status, "lock_on_end").is_none());
        assert_eq!(status.host.lock_on_end, Some(false));
    }
    status.host.lock_on_end_rule = None;
    assert!(matches!(
        crate::tray::toggle_action(&status, "lock_on_end"),
        Some(crate::Action::SetLockOnEnd { on: true })
    ));
}
