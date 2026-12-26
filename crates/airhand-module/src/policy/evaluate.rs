//! Policy layer evaluation for M1 deny application, stale retention and
//! immediate kill directives.
//!
//! This implements the frozen E-05 bundle semantics execution rules on top of
//! the M0-07 five-layer decision engine:
//!
//! * each audience contributes at most its last verified bundle;
//! * policy tags expand through the frozen tag table;
//! * action composition is `deny > approval_required > read_only/time_limited
//!   > allow`, read-only is OR and time limits take the minimum positive value;
//! * fixed settings are deduplicated; conflicting values or lock reasons force
//!   the owning module to `deny` and apply no value;
//! * peer allowlists intersect across bundles (omitted/empty means
//!   unrestricted), and an unregistered controller cannot satisfy a non-empty
//!   list;
//! * each candidate bundle is evaluated for expiry freshness on its own, so a
//!   stale candidate does not erase another candidate's fresh input, while a
//!   stale candidate's deny/constraints remain and a revocation list stale for
//!   more than 72 hours turns risky-module unconstrained allow into denial;
//! * during a running module session, only deny from newly received policy
//!   applies immediately; constraints and allow wait for the next module
//!   session.
//!
//! M3 owns break-glass, full policy distribution and the broader composition
//! surface; this module implements only the frozen E-05 M1 fixture execution
//! rules needed by issue #32.

use std::collections::BTreeMap;
use std::fmt;

use crate::constraints::{Constraints, Timestamp};
use crate::decision::{
    Approver, AudiencePolicy, AuditAvailability, Decision, DecisionError, DecisionInput,
    EntitlementState, Evaluation, PolicyAction, PolicyInput, StalePolicyState, evaluate, is_risky,
};
use crate::identity::DeviceId;
use crate::manifest::{ModuleId, ReadOnlyKind};
use crate::reason::ReasonCode;

use super::bundle::{
    BundleAction, FixedSetting, PolicyBundle, fixed_setting_owners, tag_modules,
};
use super::verify::{BundleFreshness, RevocationInput};

/// Host local policy action in fixture and store evaluations.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum LocalPolicyAction {
    /// Local policy allows the module.
    Allow,
    /// Local policy denies the module.
    Deny,
}

impl LocalPolicyAction {
    /// Decodes the fixture `local_action` byte (`0=allow, 1=deny`).
    pub const fn from_u8(value: u8) -> Option<Self> {
        match value {
            0 => Some(Self::Allow),
            1 => Some(Self::Deny),
            _ => None,
        }
    }
}

/// Evaluation phase for the target module.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub enum EvaluationPhase {
    /// Next module session: every accepted bundle applies in full.
    #[default]
    NextSession,
    /// Running module session: only deny from newly received bundles applies.
    DuringSession,
}

/// Inputs for one module policy evaluation.
#[derive(Clone, Copy, Debug)]
pub struct PolicyEvaluationRequest<'a> {
    /// Evaluation instant (Unix seconds).
    pub now: u64,
    /// Local device identifier, used for local device-key revocation.
    pub device_id: DeviceId,
    /// Target module identifier.
    pub module: &'a str,
    /// Evaluation phase.
    pub phase: EvaluationPhase,
    /// Host local policy action.
    pub local_policy: LocalPolicyAction,
    /// Controller peer device ID; `None` means an unregistered controller.
    pub peer_id: Option<DeviceId>,
    /// Revocation state.
    pub revocation: &'a RevocationInput,
    /// Audit log availability input.
    pub audit: AuditAvailability,
    /// Product entitlement input (used for `ui.branding` only).
    pub entitlement: EntitlementState,
}

/// Composed policy verdict before audit/entitlement/display-reason handling.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum PolicyVerdict {
    /// Policy denies the module with `policy_denied`.
    Deny {
        /// Reason code.
        reason: ReasonCode,
    },
    /// Policy requires approval, retaining constraints.
    Pending {
        /// Constraints retained for the approval-time snapshot.
        constraints: Constraints,
    },
    /// Policy allows the module under the composed constraints.
    Allow {
        /// Composed policy constraints.
        constraints: Constraints,
    },
}

impl PolicyVerdict {
    /// Returns the composed constraints when the verdict is allow or pending.
    pub const fn constraints(&self) -> Option<Constraints> {
        match self {
            PolicyVerdict::Deny { .. } => None,
            PolicyVerdict::Pending { constraints } | PolicyVerdict::Allow { constraints } => {
                Some(*constraints)
            }
        }
    }
}

/// Full evaluation of one module under the policy layer.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PolicyModuleEvaluation {
    /// Five-layer decision engine evaluation, including audit fail-closed,
    /// entitlement and display/audit reason selection.
    pub evaluation: Evaluation,
    /// Effective composed policy verdict before the other layers.
    pub verdict: PolicyVerdict,
    /// Non-conflicting fixed settings applied for this module.
    pub applied_fixed_settings: BTreeMap<String, String>,
}

/// Policy evaluation error.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum PolicyError {
    /// The underlying M0-07 decision engine rejected the assembled input.
    Decision(DecisionError),
}

impl fmt::Display for PolicyError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            PolicyError::Decision(error) => write!(f, "decision evaluation failed: {error}"),
        }
    }
}

impl std::error::Error for PolicyError {}

/// Immediate deny/kill directive for a running module subsession.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PolicyKillDirective {
    /// Module whose running subsession must be terminated.
    pub module: ModuleId,
    /// Display/denial reason.
    pub reason: ReasonCode,
    /// Running subsession is terminated.
    pub terminate_subsession: bool,
    /// Audit record is required.
    pub audit_required: bool,
    /// Core session stays up; only the module subsession ends.
    pub core_session_continues: bool,
}

/// Integration port consumed by the M1 session path for immediate policy deny.
///
/// The pure core never kills processes or closes sessions. It produces
/// [`PolicyKillDirective`] values and hands them to an adapter that implements
/// this port; the session path terminates the running module subsession,
/// records the audit event and keeps the core session running.
pub trait ImmediateDenyEnforcer {
    /// Terminates the running module subsession described by `directive`.
    fn terminate_module_subsession(&mut self, directive: &PolicyKillDirective);
}

/// One candidate bundle participating in evaluation.
#[derive(Clone, Copy, Debug)]
pub(crate) struct PolicyCandidate<'a> {
    pub(crate) bundle: &'a PolicyBundle,
    pub(crate) received_now: bool,
}

#[derive(Clone, Copy, Debug, Default)]
struct RawAction {
    deny: bool,
    approval: bool,
    read_only: bool,
    time_limit_secs: Option<u32>,
}

impl RawAction {
    fn apply(&mut self, action: BundleAction, time_limit_secs: Option<u32>) {
        match action {
            BundleAction::Allow => {}
            BundleAction::Deny => self.deny = true,
            BundleAction::ApprovalRequired => self.approval = true,
            BundleAction::ReadOnly => self.read_only = true,
            BundleAction::TimeLimited => {
                if let Some(secs) = time_limit_secs.filter(|secs| *secs > 0) {
                    self.time_limit_secs = Some(match self.time_limit_secs {
                        Some(existing) => existing.min(secs),
                        None => secs,
                    });
                }
            }
        }
    }
}

fn bundle_actions_for_module(bundle: &PolicyBundle, module: &str, out: &mut RawAction) {
    if let Some(action) = bundle.module_actions().get(module) {
        out.apply(*action, bundle.time_limited_secs().get(module).copied());
    }
    for (tag, action) in bundle.policy_tags() {
        let applies = tag_modules(tag).is_some_and(|modules| modules.contains(&module));
        if applies {
            out.apply(*action, bundle.time_limited_secs().get(module).copied());
        }
    }
}

fn peer_denied(bundle: &PolicyBundle, module: &str, peer_id: Option<DeviceId>) -> bool {
    match bundle.peer_allowlists().get(module) {
        Some(list) if !list.is_empty() => {
            !peer_id.is_some_and(|peer| list.contains(peer.as_bytes()))
        }
        _ => false,
    }
}

fn setting_owned_by(key: &str, module: &str) -> bool {
    fixed_setting_owners(key)
        .iter()
        .any(|(owner, _)| *owner == module)
}

fn default_approval_expires_at(now: u64) -> Timestamp {
    // The bundle format carries no approval expiry (remote approval is M3).
    // A short placeholder keeps Pending representable for the E-08 audit
    // priority cell without changing denial semantics.
    now.saturating_add(300)
}

/// Records one candidate's fixed setting for `module` and detects conflicts
/// across all candidate bundles, including bundles received during a running
/// session.
///
/// `active_now` says whether the value may be applied in the current
/// evaluation. Values from a bundle received during a running session are
/// tracked for conflict detection but kept out of `fixed_seen`, so a
/// non-conflicting value waits for the next module session while a conflict
/// still forces `deny` immediately (E-05 rule 3 + rule 4).
fn observe_fixed_setting(
    key: &str,
    setting: &FixedSetting,
    active_now: bool,
    fixed_seen: &mut BTreeMap<String, FixedSetting>,
    received_seen: &mut BTreeMap<String, FixedSetting>,
    fixed_conflicts: &mut Vec<String>,
) {
    let conflicts_with_existing = fixed_seen
        .get(key)
        .is_some_and(|existing| existing != setting)
        || received_seen
            .get(key)
            .is_some_and(|existing| existing != setting);
    if conflicts_with_existing {
        if !fixed_conflicts.iter().any(|conflict| conflict == key) {
            fixed_conflicts.push(key.to_owned());
        }
        return;
    }
    if active_now {
        fixed_seen
            .entry(key.to_owned())
            .or_insert_with(|| setting.clone());
    } else {
        received_seen
            .entry(key.to_owned())
            .or_insert_with(|| setting.clone());
    }
}

pub(crate) fn evaluate_policy_module(
    candidates: &[PolicyCandidate<'_>],
    request: &PolicyEvaluationRequest<'_>,
) -> Result<PolicyModuleEvaluation, PolicyError> {
    let device_revoked = request.revocation.device_revoked(&request.device_id);
    let risky = is_risky(request.module);

    let mut any_deny = false;
    let mut any_approval = false;
    let mut any_read_only = false;
    let mut min_time_limit: Option<u32> = None;
    let mut fixed_seen: BTreeMap<String, FixedSetting> = BTreeMap::new();
    let mut received_fixed_seen: BTreeMap<String, FixedSetting> = BTreeMap::new();
    let mut fixed_conflicts: Vec<String> = Vec::new();

    if !device_revoked {
        for candidate in candidates {
            let bundle = candidate.bundle;
            if request.revocation.issuer_revoked(bundle.issuer()) {
                // Fresh list revocation beats stale retention; a recorded
                // entry on a stale list also keeps applying.
                continue;
            }

            let received_during_session =
                request.phase == EvaluationPhase::DuringSession && candidate.received_now;

            if received_during_session {
                let mut raw = RawAction::default();
                bundle_actions_for_module(bundle, request.module, &mut raw);
                let peer_denied = peer_denied(bundle, request.module, request.peer_id);
                if raw.deny || peer_denied {
                    any_deny = true;
                }
                // Fixed-setting conflicts force deny immediately, but a
                // non-conflicting value waits for the next module session.
                for (key, setting) in bundle.fixed_settings() {
                    if !setting_owned_by(key, request.module) {
                        continue;
                    }
                    observe_fixed_setting(
                        key,
                        setting,
                        false,
                        &mut fixed_seen,
                        &mut received_fixed_seen,
                        &mut fixed_conflicts,
                    );
                }
                // Constraints, approval and allow from a bundle received
                // during the running session wait for the next module session.
                continue;
            }

            let mut raw = RawAction::default();
            bundle_actions_for_module(bundle, request.module, &mut raw);
            let peer_denied = peer_denied(bundle, request.module, request.peer_id);

            let freshness = BundleFreshness::classify(request.now, bundle.expires());
            if freshness == BundleFreshness::ExpiredBeyondRetention
                && risky
                && !raw.deny
                && !peer_denied
                && !raw.approval
                && !raw.read_only
                && raw.time_limit_secs.is_none()
            {
                // E-08 stale row: risky module allow beyond 72h becomes deny;
                // deny and constraints stay in effect.
                raw.deny = true;
            }

            if raw.deny || peer_denied {
                any_deny = true;
            }
            if raw.approval {
                any_approval = true;
            }
            if raw.read_only {
                any_read_only = true;
            }
            if let Some(secs) = raw.time_limit_secs {
                min_time_limit = Some(match min_time_limit {
                    Some(existing) => existing.min(secs),
                    None => secs,
                });
            }

            for (key, setting) in bundle.fixed_settings() {
                if !setting_owned_by(key, request.module) {
                    continue;
                }
                observe_fixed_setting(
                    key,
                    setting,
                    true,
                    &mut fixed_seen,
                    &mut received_fixed_seen,
                    &mut fixed_conflicts,
                );
            }
        }
    }

    if request.local_policy == LocalPolicyAction::Deny {
        any_deny = true;
    }
    let server_module = crate::manifest::catalog::module_spec(request.module)
        .is_some_and(|spec| spec.kind == crate::manifest::ModuleKind::Server);
    if device_revoked && server_module {
        any_deny = true;
    }
    if !fixed_conflicts.is_empty() {
        any_deny = true;
    }

    let mut applied_fixed_settings = BTreeMap::new();
    for (key, setting) in &fixed_seen {
        if !fixed_conflicts.contains(key) {
            applied_fixed_settings.insert(key.clone(), setting.value.clone());
        }
    }

    let expires_at = min_time_limit.map(|secs| request.now.saturating_add(u64::from(secs)));
    let constraints = Constraints {
        read_only: any_read_only,
        expires_at,
        subsession_limit: Constraints::UNBOUNDED_SUBSESSION_LIMIT,
    };

    let revocation_stale = request.revocation.is_stale(request.now);
    let verdict = if any_deny {
        PolicyVerdict::Deny {
            reason: ReasonCode::PolicyDenied,
        }
    } else if any_approval {
        PolicyVerdict::Pending { constraints }
    } else if revocation_stale && risky && !constraints.has_policy_limit() {
        PolicyVerdict::Deny {
            reason: ReasonCode::PolicyDenied,
        }
    } else {
        PolicyVerdict::Allow { constraints }
    };

    let mut input = DecisionInput::allow(request.module);
    input.audit = request.audit;
    input.entitlement = request.entitlement;
    let mut audiences = Vec::new();
    if any_read_only {
        audiences.push(AudiencePolicy::module_action(
            "__policy__",
            PolicyAction::ReadOnly,
        ));
    }
    if let Some(absolute) = expires_at {
        audiences.push(AudiencePolicy::module_action(
            "__policy__",
            PolicyAction::TimeLimited {
                expires_at: absolute,
            },
        ));
    }
    let local = match &verdict {
        PolicyVerdict::Deny { .. } => PolicyAction::Deny,
        PolicyVerdict::Pending { .. } => PolicyAction::ApprovalRequired {
            approver: Approver::HostUser,
            expires_at: default_approval_expires_at(request.now),
        },
        PolicyVerdict::Allow { .. } => PolicyAction::Allow,
    };
    input.policy = PolicyInput {
        audiences,
        local,
        stale: if revocation_stale {
            StalePolicyState::RevocationStale
        } else {
            StalePolicyState::Fresh
        },
    };
    let evaluation = evaluate(&input).map_err(PolicyError::Decision)?;

    Ok(PolicyModuleEvaluation {
        evaluation,
        verdict,
        applied_fixed_settings,
    })
}

pub(crate) fn kill_directive_from_evaluation(
    module: &str,
    evaluation: &Evaluation,
) -> Option<PolicyKillDirective> {
    match &evaluation.decision {
        Decision::Deny { reason } => Some(PolicyKillDirective {
            module: ModuleId::new(module),
            reason: *reason,
            terminate_subsession: true,
            audit_required: true,
            core_session_continues: true,
        }),
        _ => None,
    }
}

/// Returns the read-only kind declaration a bundle requires for `module`, if
/// any. Used by tests and adapters inspecting a bundle's constraint shape.
pub fn bundle_read_only_kind(bundle: &PolicyBundle, module: &str) -> Option<ReadOnlyKind> {
    bundle
        .read_only_kinds()
        .get(module)
        .copied()
        .and_then(ReadOnlyKind::from_u8)
}
