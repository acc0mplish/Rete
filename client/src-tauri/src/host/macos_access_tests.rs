use std::cell::Cell;

use serde_json::json;

use super::{fixture, input_preflight, sample};

#[test]
fn mac_access_preflight_matrix() {
    let expected_input = [false, true, true, true];
    let checks: Vec<_> = fixture::cases()
        .enumerate()
        .map(|(index, [screen, accessibility, post_event])| {
            let result = fixture::preflight(screen, accessibility, post_event);
            assert_eq!(result.screen, index >= 4);
            assert_eq!(result.input, expected_input[index % 4]);
            json!({ "screen": result.screen, "input": result.input })
        })
        .collect();

    export_fixture("RETE_MAC_ACCESS_EXPORT", &checks);
}

fn export_fixture(variable: &str, checks: &impl serde::Serialize) {
    if let Some(path) = std::env::var_os(variable) {
        let output = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(path)
            .expect("create new synthetic fixture");
        serde_json::to_writer(output, checks).expect("write synthetic fixture");
    }
}

#[test]
fn mac_host_readiness_native_output() {
    use super::readiness::PermissionStatus::{Denied, Granted, RestartRequired, Unknown};

    let cases = fixture::readiness_cases();
    let expected = [
        (Granted, Granted),
        (Denied, RestartRequired),
        (Unknown, RestartRequired),
        (Granted, Granted),
        (Granted, Unknown),
        (Unknown, Granted),
        (Granted, Granted),
    ];
    assert_eq!(cases.len(), expected.len());
    for ((_, diagnosis), statuses) in cases.iter().zip(expected) {
        assert_eq!((diagnosis.screen, diagnosis.input), statuses);
    }
    export_fixture("RETE_MAC_HOST_READINESS_EXPORT", &cases);
}

#[test]
fn mac_access_preflight_rechecks_both_permissions_without_reusing_grants() {
    let screen = Cell::new(true);
    let accessibility = Cell::new(true);
    let post_event = Cell::new(false);
    let read = || {
        sample(
            || screen.get(),
            || input_preflight(|| accessibility.get(), || post_event.get()),
        )
    };
    let result = read();
    assert!(result.screen && result.input);
    screen.set(false);
    let result = read();
    assert!(!result.screen && result.input);
    accessibility.set(false);
    let result = read();
    assert!(!result.screen && !result.input);
    post_event.set(true);
    let result = read();
    assert!(!result.screen && result.input);

    assert!(input_preflight(
        || true,
        || panic!("trusted process must skip fallback")
    ));
}
