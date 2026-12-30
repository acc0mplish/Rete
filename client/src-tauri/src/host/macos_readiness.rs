use serde::Serialize;

use super::Permissions;

#[cfg(test)]
#[path = "macos_readiness_tests.rs"]
mod tests;

/// The sequence identifies the preflight snapshot within the enrollment.
#[derive(Clone, Copy, PartialEq, Eq, Serialize)]
pub(crate) struct PermissionCheckScope<'a> {
    pub id: &'a str,
    pub generation: u64,
    pub sequence: u64,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum PermissionOperation {
    Screen,
    Input,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum OperationOutcome {
    Succeeded,
    Denied,
    RestartRequired,
}

pub(crate) struct OperationEvidence<'a> {
    pub scope: PermissionCheckScope<'a>,
    pub operation: PermissionOperation,
    /// Positive ordinal assigned at operation start within this check.
    pub ordinal: u64,
    pub outcome: OperationOutcome,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum PermissionStatus {
    Granted,
    Unknown,
    Denied,
    RestartRequired,
}

#[derive(Serialize)]
pub(crate) struct PermissionReadiness<'a> {
    pub scope: PermissionCheckScope<'a>,
    pub screen: PermissionStatus,
    pub input: PermissionStatus,
}

pub(crate) fn diagnose<'a>(
    scope: PermissionCheckScope<'a>,
    preflight: Permissions,
    evidence: &[OperationEvidence<'_>],
) -> PermissionReadiness<'a> {
    PermissionReadiness {
        scope,
        screen: status(
            scope,
            PermissionOperation::Screen,
            preflight.screen,
            evidence,
        ),
        input: status(scope, PermissionOperation::Input, preflight.input, evidence),
    }
}

fn status(
    scope: PermissionCheckScope<'_>,
    operation: PermissionOperation,
    preflight: bool,
    evidence: &[OperationEvidence<'_>],
) -> PermissionStatus {
    let mut matching = evidence
        .iter()
        .filter(|item| item.scope == scope && item.operation == operation && item.ordinal > 0);
    if let Some(latest) = matching.clone().max_by_key(|item| item.ordinal) {
        if matching.any(|item| item.ordinal == latest.ordinal && item.outcome != latest.outcome) {
            return PermissionStatus::Unknown;
        }
        match latest.outcome {
            OperationOutcome::Denied => return PermissionStatus::Denied,
            OperationOutcome::RestartRequired => return PermissionStatus::RestartRequired,
            OperationOutcome::Succeeded => {}
        }
    }
    if preflight {
        PermissionStatus::Granted
    } else {
        PermissionStatus::Unknown
    }
}
