use super::readiness::{
    OperationEvidence, OperationOutcome, PermissionCheckScope, PermissionOperation,
    PermissionReadiness, diagnose,
};
use super::{input_preflight, sample};
use crate::host::macos::Permissions;

pub(super) fn preflight(screen: bool, accessibility: bool, post_event: bool) -> Permissions {
    sample(
        || screen,
        || input_preflight(|| accessibility, || post_event),
    )
}

pub(super) fn cases() -> impl Iterator<Item = [bool; 3]> {
    (0..8).map(|bits| [bits & 4 != 0, bits & 2 != 0, bits & 1 != 0])
}

pub(super) fn readiness_cases() -> Vec<(&'static str, PermissionReadiness<'static>)> {
    use OperationOutcome::{Denied, RestartRequired, Succeeded};
    use PermissionOperation::{Input, Screen};

    let scope = |generation, sequence| PermissionCheckScope {
        id: "mac-fixture",
        generation,
        sequence,
    };
    let check = |name: &'static str,
                 generation,
                 sequence,
                 screen,
                 input,
                 evidence: &[OperationEvidence<'_>]| {
        (
            name,
            diagnose(
                scope(generation, sequence),
                preflight(screen, input, false),
                evidence,
            ),
        )
    };
    let observe = |scope, operation, ordinal, outcome| OperationEvidence {
        scope,
        operation,
        ordinal,
        outcome,
    };
    let denied = scope(2, 2);
    let mismatch = scope(2, 3);
    let restored = scope(2, 4);
    vec![
        check("initial", 2, 1, true, true, &[]),
        check(
            "denied-restart",
            2,
            2,
            true,
            true,
            &[
                observe(denied, Screen, 2, Denied),
                observe(denied, Input, 2, RestartRequired),
                observe(denied, Screen, 1, Succeeded),
                observe(denied, Input, 1, Succeeded),
            ],
        ),
        check(
            "mismatch",
            2,
            3,
            false,
            true,
            &[
                observe(mismatch, Screen, 1, Succeeded),
                observe(mismatch, Input, 1, RestartRequired),
            ],
        ),
        check(
            "restored",
            2,
            4,
            true,
            true,
            &[
                observe(restored, Screen, 2, Succeeded),
                observe(restored, Screen, 1, Denied),
                observe(restored, Input, 2, Succeeded),
                observe(restored, Input, 1, RestartRequired),
                observe(mismatch, Input, 9, RestartRequired),
            ],
        ),
        check(
            "stale",
            2,
            5,
            true,
            false,
            &[
                observe(denied, Screen, 9, Denied),
                observe(restored, Input, 9, Succeeded),
            ],
        ),
        check(
            "replacement",
            3,
            1,
            false,
            true,
            &[
                observe(scope(2, 1), Screen, 9, Succeeded),
                observe(scope(2, 1), Input, 9, RestartRequired),
            ],
        ),
        check("replacement-restored", 3, 2, true, true, &[]),
    ]
}
