use super::*;

fn scope(generation: u64, sequence: u64) -> PermissionCheckScope<'static> {
    PermissionCheckScope {
        id: "mac-fixture",
        generation,
        sequence,
    }
}

fn evidence(
    scope: PermissionCheckScope<'static>,
    operation: PermissionOperation,
    ordinal: u64,
    outcome: OperationOutcome,
) -> OperationEvidence<'static> {
    OperationEvidence {
        scope,
        operation,
        ordinal,
        outcome,
    }
}

#[test]
fn mac_host_readiness_ignores_stale_scope_and_uses_operation_start_order() {
    use OperationOutcome::{Denied, RestartRequired, Succeeded};
    use PermissionOperation::{Input, Screen};

    let current = scope(2, 4);
    let mut observations = [
        evidence(current, Screen, 2, Denied),
        evidence(current, Screen, 1, Succeeded),
        evidence(current, Input, 1, RestartRequired),
        evidence(scope(2, 3), Input, 9, Succeeded),
        evidence(scope(1, 4), Screen, 9, Succeeded),
        evidence(scope(2, 5), Input, 9, Succeeded),
        evidence(
            PermissionCheckScope {
                id: "other",
                ..current
            },
            Screen,
            9,
            Succeeded,
        ),
    ];
    let preflight = Permissions {
        screen: true,
        input: true,
    };
    for _ in 0..2 {
        let result = diagnose(current, preflight, &observations);
        assert_eq!(result.screen, PermissionStatus::Denied);
        assert_eq!(result.input, PermissionStatus::RestartRequired);
        observations.reverse();
    }
}

#[test]
fn mac_host_readiness_fails_closed_on_conflicting_latest_results() {
    use OperationOutcome::{Denied, Succeeded};
    use PermissionOperation::{Input, Screen};

    let current = scope(2, 4);
    let observations = [
        evidence(current, Screen, 2, Denied),
        evidence(current, Screen, 2, Succeeded),
        evidence(current, Input, 1, Denied),
        evidence(current, Input, 1, Succeeded),
        evidence(current, Input, 2, Succeeded),
        evidence(current, Input, 2, Succeeded),
    ];
    let result = diagnose(
        current,
        Permissions {
            screen: true,
            input: true,
        },
        &observations,
    );
    assert_eq!(result.screen, PermissionStatus::Unknown);
    assert_eq!(result.input, PermissionStatus::Granted);
}

#[test]
fn mac_host_readiness_never_upgrades_negative_preflight_after_success() {
    let current = scope(2, 4);
    let observations = [
        evidence(
            current,
            PermissionOperation::Screen,
            1,
            OperationOutcome::Succeeded,
        ),
        evidence(
            current,
            PermissionOperation::Input,
            0,
            OperationOutcome::Denied,
        ),
    ];
    let result = diagnose(
        current,
        Permissions {
            screen: false,
            input: true,
        },
        &observations,
    );
    assert_eq!(result.screen, PermissionStatus::Unknown);
    assert_eq!(result.input, PermissionStatus::Granted);
}
