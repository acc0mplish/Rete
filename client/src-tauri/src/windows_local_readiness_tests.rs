use super::check_console;
use super::snapshot::{Sample, validate};
use crate::status::{self, ServicePhase};
use crate::{CONSOLE, host_state_response};
use serde_json::json;

const CONNECTED: Sample = Sample {
    install_service: Some(("system", "running")),
    tray_registered: true,
    sessions: Some((1, 1)),
    link: Some((true, ServicePhase::Unknown)),
};

#[test]
fn unsupported_or_other_window_does_not_sample() {
    for (supported, webview, window) in [
        (false, CONSOLE, CONSOLE),
        (true, "viewer", CONSOLE),
        (true, CONSOLE, "viewer"),
    ] {
        let result = host_state_response(
            None,
            Some(true),
            webview,
            || panic!("Windows readiness must not read the host view"),
            || panic!("Windows readiness must not check permissions"),
            || check_console(supported, webview, window, || panic!("sampled")),
        );
        assert_eq!(serde_json::to_value(result).unwrap(), json!(null));
    }
}

#[test]
fn authorized_console_returns_exact_wire_shape() {
    let result = host_state_response(
        Some(false),
        Some(true),
        CONSOLE,
        || panic!("Windows readiness must not read the host view"),
        || panic!("Windows readiness must not check permissions"),
        || check_console(true, CONSOLE, CONSOLE, || Some(validate(CONNECTED, CONNECTED))),
    );
    assert_eq!(
        serde_json::to_value(result).unwrap(),
        json!({
            "install": "system",
            "service": "running",
            "tray": "running",
            "console": "current",
            "agent": "connected"
        })
    );
}

#[test]
fn install_scope_controls_service_and_agent_applicability() {
    for (install_service, install, service) in [
        (Some(("user", "not-applicable")), "user", "not-applicable"),
        (Some(("unknown", "unknown")), "unknown", "unknown"),
        (None, "unknown", "unknown"),
    ] {
        let sample = Sample {
            install_service,
            link: None,
            ..CONNECTED
        };
        let result = validate(sample, sample);
        assert_eq!(
            (result.install, result.service, result.agent),
            (install, service, service)
        );
    }
    let user = Sample {
        install_service: Some(("user", "not-applicable")),
        ..CONNECTED
    };
    let result = validate(CONNECTED, user);
    assert_eq!(
        (result.install, result.service, result.agent),
        ("unknown", "unknown", "unknown")
    );
}

#[test]
fn only_registered_tray_and_stable_current_console_allow_connected() {
    let absent = Sample {
        tray_registered: false,
        ..CONNECTED
    };
    for (before, after) in [(CONNECTED, absent), (absent, absent)] {
        let result = validate(before, after);
        assert_eq!((result.tray, result.agent), ("unknown", "unknown"));
    }

    let elsewhere = Sample {
        sessions: Some((1, 2)),
        ..CONNECTED
    };
    let result = validate(elsewhere, elsewhere);
    assert_eq!((result.console, result.agent), ("different", "unknown"));

    for sessions in [None, Some((0, 0)), Some((1, u32::MAX))] {
        let sample = Sample {
            sessions,
            ..CONNECTED
        };
        let result = validate(sample, sample);
        assert_eq!((result.console, result.agent), ("unknown", "unknown"));
    }

    let switched = Sample {
        sessions: Some((1, 3)),
        ..elsewhere
    };
    let result = validate(elsewhere, switched);
    assert_eq!((result.console, result.agent), ("unknown", "unknown"));
}

#[test]
fn reconciles_service_and_observed_link_without_inferring_disconnect() {
    let stopped = Sample {
        install_service: Some(("system", "stopped")),
        link: Some((false, ServicePhase::Stopped)),
        ..CONNECTED
    };
    let result = validate(stopped, stopped);
    assert_eq!((result.service, result.agent), ("stopped", "disconnected"));

    let waiting = Sample {
        link: Some((false, ServicePhase::Starting)),
        ..CONNECTED
    };
    assert_eq!(validate(waiting, waiting).agent, "disconnected");

    let no_evidence = Sample {
        link: Some((false, ServicePhase::Unknown)),
        ..CONNECTED
    };
    let conflicting = Sample {
        link: CONNECTED.link,
        ..stopped
    };
    let no_link = Sample {
        link: None,
        ..stopped
    };
    for sample in [no_evidence, conflicting, no_link] {
        assert_eq!(validate(sample, sample).agent, "unknown");
    }

    assert_eq!(validate(CONNECTED, waiting).agent, "unknown");
    let transitional = Sample {
        install_service: Some(("system", "unknown")),
        ..CONNECTED
    };
    for after in [stopped, transitional] {
        let result = validate(CONNECTED, after);
        assert_eq!(
            (result.install, result.service, result.agent),
            ("system", "unknown", "unknown")
        );
    }
}

#[test]
fn conflicting_diagnostic_flags_return_null_without_reading() {
    let result = host_state_response(
        Some(true),
        Some(true),
        CONSOLE,
        || panic!("ambiguous request read the host view"),
        || panic!("ambiguous request checked permissions"),
        || panic!("ambiguous request sampled Windows readiness"),
    );
    assert_eq!(serde_json::to_value(result).unwrap(), json!(null));
}

#[test]
fn host_state_default_and_false_preserve_host_view_json() {
    let hub = status::new_hub();
    let view = status::HostView::of(&hub.borrow(), true);
    let expected = serde_json::to_value(&view).unwrap();
    for permission_check in [None, Some(false)] {
        for windows_readiness in [None, Some(false)] {
            let result = host_state_response(
                permission_check,
                windows_readiness,
                CONSOLE,
                || view.clone(),
                || panic!("ordinary host state must not check permissions"),
                || panic!("ordinary host state must not sample Windows readiness"),
            );
            assert_eq!(serde_json::to_value(result).unwrap(), expected);
        }
    }
}
