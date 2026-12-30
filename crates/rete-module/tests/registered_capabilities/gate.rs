use rete_module::assembly::{
    AssemblyRequest, PermissionInput, ProfileSeed, RuntimeToggle, assemble,
};
use rete_module::constraints::Constraints;
use rete_module::decision::{Decision, PolicyAction, Snapshot, SnapshotExceptionKind, evaluate};
use rete_module::manifest::{ModuleManifest, Platform, Role, SessionMode};
use rete_module::optional::{advertise_state, runtime_toggle_mapping};
use rete_module::reason::ReasonCode;

#[derive(Clone, Copy, Debug)]
pub(super) enum Scenario {
    Default,
    ConfigOff,
    RuntimeOff,
    PolicyDeny,
}

impl Scenario {
    pub const ALL: [Self; 4] = [
        Self::Default,
        Self::ConfigOff,
        Self::RuntimeOff,
        Self::PolicyDeny,
    ];

    pub fn inputs(self, module: &str) -> (bool, bool) {
        let Some(mapping) = runtime_toggle_mapping(module) else {
            return (true, false);
        };
        let config_enabled = mapping.enabled_from(&|key| match self {
            Self::ConfigOff
                if matches!(
                    key,
                    "play_remote_sound" | "privacy_mode" | "remote_terminal"
                ) =>
            {
                Some(false)
            }
            _ => None,
        });
        // remote_terminal is a local policy control (PRD-3 section 15.1).
        let terminal_policy = module == "terminal" && !config_enabled;
        let runtime_enabled =
            (config_enabled || terminal_policy) && !matches!(self, Self::RuntimeOff);
        (
            runtime_enabled,
            terminal_policy || matches!(self, Self::PolicyDeny),
        )
    }

    pub fn expected_denial(self, module: &str) -> Option<ReasonCode> {
        match (self, module) {
            (Self::RuntimeOff, _) | (Self::ConfigOff, "media.audio" | "display.privacy") => {
                Some(ReasonCode::DisabledLocal)
            }
            (Self::PolicyDeny, _) | (Self::ConfigOff, "terminal") => Some(ReasonCode::PolicyDenied),
            _ => None,
        }
    }
}

fn allows_mode(manifest: &ModuleManifest, mode: SessionMode) -> bool {
    if manifest.id.as_str() == "terminal" && mode == SessionMode::Desktop {
        return false;
    }
    if !manifest
        .roles
        .iter()
        .any(|role| matches!(role, Role::Host | Role::Controller))
    {
        return true;
    }
    if manifest.session_modes.is_empty() {
        return mode == SessionMode::Desktop;
    }
    manifest.session_modes.contains(&mode)
}

pub(super) fn request<'a>(
    manifest: &'a ModuleManifest,
    role: Role,
    platform: Platform,
    included: bool,
    (enabled, policy_denied): (bool, bool),
) -> AssemblyRequest<'a> {
    let mut request = AssemblyRequest::new(manifest);
    request.subject.role = role;
    request.permissions = PermissionInput::all_granted(platform);
    if !included {
        request.profile_seed = ProfileSeed::Excluded;
    }
    if !enabled {
        request.runtime_toggle = RuntimeToggle::Disabled;
    }
    if policy_denied {
        request.local_policy = PolicyAction::Deny;
    }
    request
}

pub(super) fn assert_decision(
    request: &AssemblyRequest<'_>,
    denial: Option<ReasonCode>,
    context: &str,
) -> Decision {
    let result = evaluate(&assemble(request)).unwrap_or_else(|error| panic!("{context}: {error}"));
    let expected = match denial {
        Some(reason) => Decision::deny(reason),
        None => {
            let mut constraints = Constraints::unconstrained();
            if let Some(protocol) = &request.manifest.protocol {
                if protocol.max_subsessions != 0 {
                    constraints = constraints.with_subsession_limit(protocol.max_subsessions);
                }
            }
            Decision::allow(constraints)
        }
    };
    assert_eq!(result.decision, expected, "{context}");
    assert_eq!(result.display_reason, denial, "{context}");
    result.decision
}

fn assert_snapshot_continuity(module: &str, allowed: Decision, context: &str) {
    let snapshot = Snapshot::capture(module, allowed, 10);
    for (kind, reason) in [
        (
            SnapshotExceptionKind::LocalRuntimeDisabled,
            ReasonCode::DisabledLocal,
        ),
        (
            SnapshotExceptionKind::PolicyImmediateDeny,
            ReasonCode::PolicyDenied,
        ),
    ] {
        let outcome = snapshot
            .evaluate_exception(kind)
            .unwrap_or_else(|error| panic!("{context}: {error}"));
        assert_eq!(outcome.decision, Decision::deny(reason), "{context}");
        assert_eq!(outcome.audit_reason, reason, "{context}");
        assert!(
            outcome.terminate_subsession && outcome.core_session_continues,
            "{context}"
        );
    }
}

pub(super) fn check_gate(
    module: &ModuleManifest,
    role: Role,
    platform: Platform,
    seeded: bool,
    included: bool,
    cell: &str,
) -> bool {
    let id = module.id.as_str();
    let mode = SessionMode::ALL
        .into_iter()
        .find(|&mode| allows_mode(module, mode))
        .expect("registered module has an admitted mode");
    let mut snapshotted = false;
    for scenario in Scenario::ALL {
        let inputs = scenario.inputs(id);
        let context = format!("{cell}/{platform:?}/{role:?}/{id}/{scenario:?}");
        let expected_disabled = scenario.expected_denial(id);
        assert_eq!(
            advertise_state(seeded, inputs.0, inputs.1).active(),
            included && expected_disabled.is_none(),
            "{context}"
        );
        let mut request = request(module, role, platform, seeded, inputs);
        request.session.admission.requested_mode = mode;
        // Isolate compile exclusion from runtime/policy reason precedence.
        if !included && !matches!(scenario, Scenario::Default) {
            continue;
        }
        let denial = if included {
            expected_disabled
        } else {
            Some(ReasonCode::NotIncluded)
        };
        let decision = assert_decision(&request, denial, &context);
        if included && matches!(scenario, Scenario::Default) {
            if role != Role::Local {
                assert_snapshot_continuity(id, decision, &context);
                snapshotted = true;
            }
            for mode in SessionMode::ALL {
                request.session.admission.requested_mode = mode;
                let denial =
                    (!allows_mode(module, mode)).then_some(ReasonCode::SessionModeForbidden);
                assert_decision(&request, denial, &format!("{context}/{mode:?}"));
            }
        }
    }
    snapshotted
}
