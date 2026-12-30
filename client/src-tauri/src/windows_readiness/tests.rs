use super::*;
use std::cell::Cell;
use std::io::{Read, Seek};

const SAMPLED_AT: u64 = 1_800_000_000_000;

fn args<'a>(values: &'a [&str]) -> impl Iterator<Item = OsString> + 'a {
    values.iter().copied().map(OsString::from)
}

fn never_start() -> ExitCode {
    panic!("readiness command fell through to the standard entry point")
}

#[test]
fn emits_synthetic_windows_readiness() {
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    let mut fixture = tempfile::tempfile().unwrap();
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    let mut fixture = std::io::Cursor::new(Vec::<u8>::new());
    let exit = dispatch(
        args(&[FLAG, "pc1", "1"]),
        || Some(("system", "running")),
        || Ok(SAMPLED_AT),
        &mut fixture,
        never_start,
    );
    assert_eq!(exit, ExitCode::SUCCESS);
    fixture.rewind().unwrap();
    let mut line = String::new();
    fixture.read_to_string(&mut line).unwrap();
    let json = line.strip_suffix('\n').unwrap();
    assert!(!json.contains(['\r', '\n']));
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(json).unwrap(),
        serde_json::json!({
            "schemaVersion": 1,
            "id": "pc1",
            "generation": 1,
            "os": "windows",
            "profile": "full",
            "version": env!("CARGO_PKG_VERSION"),
            "sampledAt": SAMPLED_AT,
            "checks": {
                "install": "system",
                "service": "running",
                "tray": "unknown",
                "session": "unknown",
            },
        }),
    );
    println!("SYNTHETIC {json}");
}

#[test]
fn reports_allowed_pairs_including_denied_and_inapplicable_service() {
    for (install, service) in [
        ("system", "stopped"),
        ("system", "unknown"),
        ("user", "not-applicable"),
        ("unknown", "unknown"),
    ] {
        let mut output = Vec::new();
        let id = "A_-9".repeat(16);
        assert_eq!(
            dispatch(
                args(&[FLAG, &id, "9007199254740991"]),
                || Some((install, service)),
                || Ok(SAMPLED_AT),
                &mut output,
                never_start,
            ),
            ExitCode::SUCCESS,
        );
        let value: serde_json::Value = serde_json::from_slice(&output).unwrap();
        assert_eq!(value["id"], serde_json::json!(id));
        assert_eq!(value["generation"], MAX_GENERATION);
        assert_eq!(value["checks"]["install"], install);
        assert_eq!(value["checks"]["service"], service);
    }
}

include!("timing_tests.rs");

#[test]
fn unsupported_or_disallowed_probes_fail_without_output() {
    for readiness in [
        None,
        Some(("system", "not-applicable")),
        Some(("user", "running")),
        Some(("unknown", "stopped")),
    ] {
        let now = Cell::new(SAMPLED_AT);
        let mut sampled = None;
        let mut output = Vec::new();
        assert_eq!(
            dispatch(
                args(&[FLAG, "pc1", "1"]),
                || {
                    now.set(now.get() + 46_000);
                    readiness
                },
                || {
                    sampled = Some(now.get());
                    Ok(now.get())
                },
                &mut output,
                never_start,
            ),
            ExitCode::FAILURE,
        );
        assert_eq!(sampled, Some(SAMPLED_AT));
        assert_eq!(now.get(), SAMPLED_AT + 46_000);
        assert!(output.is_empty());
    }
}

#[test]
fn invalid_requests_fail_without_probing_or_launching() {
    let long_id = "a".repeat(65);
    for values in [
        vec![FLAG],
        vec![FLAG, "pc1"],
        vec![FLAG, "pc1", "1", "extra"],
        vec![FLAG, "", "1"],
        vec![FLAG, &long_id, "1"],
        vec![FLAG, "pc.1", "1"],
        vec![FLAG, "pc1", ""],
        vec![FLAG, "pc1", "0"],
        vec![FLAG, "pc1", "01"],
        vec![FLAG, "pc1", "+1"],
        vec![FLAG, "pc1", "1e0"],
        vec![FLAG, "pc1", "9007199254740992"],
        vec![FLAG, "pc1", "18446744073709551616"],
        vec!["--print-windows-readiness=pc1", "1"],
    ] {
        let mut output = Vec::new();
        assert_eq!(
            dispatch(
                args(&values),
                || panic!("invalid input invoked the probe"),
                || panic!("invalid input sampled the clock"),
                &mut output,
                never_start,
            ),
            ExitCode::FAILURE,
        );
        assert!(output.is_empty());
    }
}

#[test]
fn unrelated_commands_keep_the_standard_entry_point() {
    for values in [
        vec![],
        vec!["--print-desktop-build"],
        vec!["--print-feature-status", "pc1", "1"],
        vec!["--watch-feature-status", "pc1", "1"],
        vec!["--print-windows-readiness-extra", "pc1", "1"],
        vec!["other", FLAG, "pc1", "1"],
    ] {
        let mut output = Vec::new();
        let mut calls = 0;
        assert_eq!(
            dispatch(
                args(&values),
                || panic!("unrelated command invoked the probe"),
                || panic!("unrelated command sampled the clock"),
                &mut output,
                || {
                    calls += 1;
                    ExitCode::SUCCESS
                },
            ),
            ExitCode::SUCCESS,
        );
        assert_eq!(calls, 1);
        assert!(output.is_empty());
    }
}
