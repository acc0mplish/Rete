//! Five-layer decision engine (PRD-1 section 6, PRD-3 sections 9-10, E-08).
//!
//! The five layers are compile inclusion (1), local runtime enable (2),
//! policy (3), product entitlement for `ui.branding` only (4) and peer
//! capability (5). Platform permission, dependency closure, busy state,
//! session mode, transient errors and audit availability are judgment inputs
//! rather than layers; they surface as their own reason codes.
//!
//! The engine is pure: policy actions, product-token verdicts and capability
//! results arrive as already-verified input types. Signature checks, bundle
//! parsing and token verification stay outside the core (M1 and M4).
//!
//! Display priority and the audit representative reason are separate
//! selections (PRD-1 section 6). The decision carries the display-priority
//! reason while [`Evaluation::audit_reason`] carries the policy > entitlement >
//! other representative for audit records.
//!
//! Audit availability fails closed only for the E-08 risky module set
//! ([`RISKY_MODULES`]). Non-risky modules, including `ui.branding`, ignore an
//! unavailable audit log and keep their policy and entitlement outcome.

use std::fmt;

use crate::constraints::{Constraints, Timestamp};
use crate::identity::{OrgId, SessionId};
use crate::manifest::catalog;
use crate::manifest::{GrantId, ModuleId, ReadOnlyKind, Role};
use crate::reason::{ReasonCode, audit_representative_reason, select_display_reason};

/// Risky module set frozen by E-08 and PRD-3 section 9.
///
/// Audit availability fails closed only for these five modules, and policy TTL
/// staleness blocks only their unconstrained allow outcome.
pub const RISKY_MODULES: [&str; 5] = [
    "terminal",
    "files.manager",
    "net.port-forward",
    "automation.mcp",
    "media.mic",
];

/// Returns `true` when `module` is in the frozen risky module set.
pub fn is_risky(module: &str) -> bool {
    RISKY_MODULES.contains(&module)
}

/// Returns `true` when `module` is in the frozen risky module set.
pub fn is_risky_module(module: &ModuleId) -> bool {
    is_risky(module.as_str())
}

/// Returns the frozen `read_only` semantics table entry for `module`.
///
/// The table has ten modules: `terminal`, `media.mic`, `clipboard.files`,
/// `files.manager`, `clipboard.text-image`, `app.remote`, `display.virtual`,
/// `display.extension`, `media.camera` and `session.view-only`. A module
/// outside the table rejects a `read_only` policy action as invalid input.
pub fn read_only_semantics(module: &ModuleId) -> Option<ReadOnlyKind> {
    catalog::read_only_semantics(module.as_str())
}

/// Peer public-key hash (32 bytes) bound into approval requests.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct PeerKeyHash([u8; 32]);

impl PeerKeyHash {
    /// Creates a peer key hash from its raw bytes.
    pub const fn from_bytes(bytes: [u8; 32]) -> Self {
        Self(bytes)
    }

    /// Returns an all-zero peer key hash for tests and local-only inputs.
    pub const fn zero() -> Self {
        Self([0; 32])
    }

    /// Returns the raw bytes.
    pub const fn as_bytes(&self) -> &[u8; 32] {
        &self.0
    }
}

/// Subject key a judgment is returned for (PRD-1 section 6).
///
/// The tuple is `(module, role, peer_key_hash, session_id)`.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct SubjectKey {
    /// Module being judged.
    pub module: ModuleId,
    /// Role under which the module is judged.
    pub role: Role,
    /// Peer key hash bound to the judgment.
    pub peer_key_hash: PeerKeyHash,
    /// Session identifier bound to the judgment.
    pub session_id: SessionId,
}

impl SubjectKey {
    /// Creates a subject key from its four frozen components.
    pub fn new(
        module: impl Into<ModuleId>,
        role: Role,
        peer_key_hash: PeerKeyHash,
        session_id: SessionId,
    ) -> Self {
        Self {
            module: module.into(),
            role,
            peer_key_hash,
            session_id,
        }
    }
}

/// Canonical parameter-map hash (32 bytes) bound into approval requests.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct ParamsHash([u8; 32]);

impl ParamsHash {
    /// Creates a parameter hash from its raw bytes.
    pub const fn from_bytes(bytes: [u8; 32]) -> Self {
        Self(bytes)
    }

    /// Returns an all-zero parameter hash for tests and parameterless inputs.
    pub const fn zero() -> Self {
        Self([0; 32])
    }

    /// Returns the raw bytes.
    pub const fn as_bytes(&self) -> &[u8; 32] {
        &self.0
    }
}

/// Approver identity bound to a pending approval request.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Approver {
    /// Host user approves on the host.
    HostUser,
    /// Organization administrator approves remotely.
    OrgAdmin {
        /// Organization the administrator belongs to.
        org_id: OrgId,
    },
    /// Device owner approves on the device.
    DeviceOwner,
}

/// Pending approval request (PRD-1 section 6).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ApprovalRequest {
    /// Who must approve.
    pub approver: Approver,
    /// Module the request is for.
    pub module: ModuleId,
    /// Peer key hash bound to the request.
    pub peer: PeerKeyHash,
    /// Parameter-map hash bound to the request.
    pub params_hash: ParamsHash,
    /// Approval expiry instant.
    pub expires_at: Timestamp,
}

/// Five-layer judgment result (PRD-1 section 6).
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Decision {
    /// The module is refused with a closed-set reason code.
    Deny {
        /// Reason code selected for display.
        reason: ReasonCode,
    },
    /// Start is forbidden until approval completes.
    ///
    /// The composed constraints are retained here for the approval-time
    /// snapshot (PRD-1 section 6).
    Pending {
        /// Approval request the module is waiting on.
        approval: ApprovalRequest,
        /// Constraints composed so far; merge and host/controller merge keep
        /// them together with the pending state.
        constraints: Constraints,
    },
    /// The module may start under the injected constraints.
    Allow {
        /// Constraints the module must follow (P3).
        constraints: Constraints,
    },
}

impl Decision {
    /// Creates a `Deny` decision.
    pub const fn deny(reason: ReasonCode) -> Self {
        Self::Deny { reason }
    }

    /// Creates an `Allow` decision.
    pub const fn allow(constraints: Constraints) -> Self {
        Self::Allow { constraints }
    }

    /// Creates a `Pending` decision with unconstrained pending constraints.
    pub const fn pending(approval: ApprovalRequest) -> Self {
        Self::pending_with_constraints(approval, Constraints::unconstrained())
    }

    /// Creates a `Pending` decision carrying the constraints composed so far.
    pub const fn pending_with_constraints(
        approval: ApprovalRequest,
        constraints: Constraints,
    ) -> Self {
        Self::Pending {
            approval,
            constraints,
        }
    }

    /// Returns the `Deny` reason, if this is a denial.
    pub const fn deny_reason(&self) -> Option<ReasonCode> {
        match self {
            Decision::Deny { reason } => Some(*reason),
            _ => None,
        }
    }

    /// Returns `true` for `Deny`.
    pub const fn is_deny(&self) -> bool {
        matches!(self, Decision::Deny { .. })
    }

    /// Returns `true` for `Pending`.
    pub const fn is_pending(&self) -> bool {
        matches!(self, Decision::Pending { .. })
    }

    /// Returns `true` for `Allow`.
    pub const fn is_allow(&self) -> bool {
        matches!(self, Decision::Allow { .. })
    }

    /// Returns the constraints for an `Allow` decision.
    pub const fn constraints(&self) -> Option<Constraints> {
        match self {
            Decision::Allow { constraints } => Some(*constraints),
            _ => None,
        }
    }

    /// Returns the constraints retained for an approval-time snapshot.
    pub const fn pending_constraints(&self) -> Option<Constraints> {
        match self {
            Decision::Pending { constraints, .. } => Some(*constraints),
            _ => None,
        }
    }

    /// Merges two decisions using the frozen algebra.
    ///
    /// Deny wins over Pending and Allow; when both sides deny, the display
    /// priority reason is chosen. Pending propagates over Allow; pending
    /// constraints merge with Allow constraints through
    /// [`Constraints::merge`]. When both sides are pending the earlier expiry
    /// wins and both sides' constraints merge.
    pub fn merge(&self, other: &Self) -> Self {
        merge_decisions(self, other)
    }
}

fn select_earlier_approval(left: &ApprovalRequest, right: &ApprovalRequest) -> ApprovalRequest {
    if right.expires_at < left.expires_at {
        right.clone()
    } else {
        left.clone()
    }
}

/// Merges two decisions with the frozen algebra.
///
/// `Deny` > `Pending` > `Allow`. `Allow` constraints merge with
/// [`Constraints::merge`]. Pending requests propagate; two pending requests
/// keep the earlier `expires_at` (ties keep `left`). Pending decisions also
/// merge their retained constraints with the other side's constraints.
pub fn merge_decisions(left: &Decision, right: &Decision) -> Decision {
    match (left, right) {
        (Decision::Deny { reason: left }, Decision::Deny { reason: right }) => {
            let reason = select_display_reason(&[*left, *right]).unwrap_or(*left);
            Decision::Deny { reason }
        }
        (Decision::Deny { reason }, _) | (_, Decision::Deny { reason }) => {
            Decision::Deny { reason: *reason }
        }
        (
            Decision::Pending {
                approval: left,
                constraints: left_constraints,
            },
            Decision::Pending {
                approval: right,
                constraints: right_constraints,
            },
        ) => Decision::pending_with_constraints(
            select_earlier_approval(left, right),
            left_constraints.merge(*right_constraints),
        ),
        (
            Decision::Pending {
                approval,
                constraints: pending_constraints,
            },
            Decision::Allow {
                constraints: allow_constraints,
            },
        )
        | (
            Decision::Allow {
                constraints: allow_constraints,
            },
            Decision::Pending {
                approval,
                constraints: pending_constraints,
            },
        ) => Decision::pending_with_constraints(
            approval.clone(),
            pending_constraints.merge(*allow_constraints),
        ),
        (Decision::Allow { constraints: left }, Decision::Allow { constraints: right }) => {
            Decision::Allow {
                constraints: left.merge(*right),
            }
        }
    }
}

/// Product token verdict for `ui.branding` (PRD-3 section 10).
///
/// The engine receives only the three-state verdict; token parsing and
/// signature verification belong to M4.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum EntitlementState {
    /// Token is valid for this organization or device and not expired.
    Valid,
    /// Token is absent or its target or signature does not match.
    Absent,
    /// Token was valid but its expiry instant has passed.
    Expired,
}

/// Side effects of a `ui.branding` entitlement verdict.
///
/// A failed entitlement only disables branded theming. It never cuts the
/// session, the connection or other modules.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct EntitlementEffect {
    /// The app falls back to the default theme.
    pub default_theme: bool,
    /// The session is terminated.
    pub cuts_session: bool,
    /// The connection is closed.
    pub cuts_connection: bool,
    /// Other modules are disabled or interrupted.
    pub cuts_other_modules: bool,
}

/// Returns the frozen side effects of a `ui.branding` entitlement verdict.
pub const fn entitlement_effect(state: EntitlementState) -> EntitlementEffect {
    let default_theme = match state {
        EntitlementState::Valid => false,
        EntitlementState::Absent | EntitlementState::Expired => true,
    };
    EntitlementEffect {
        default_theme,
        cuts_session: false,
        cuts_connection: false,
        cuts_other_modules: false,
    }
}

/// Availability of the local audit log as a decision input.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum AuditAvailability {
    /// Audit records can be written.
    Available,
    /// Audit storage is unavailable; risky modules fail closed.
    Unavailable,
}

/// Policy action for one module, already verified by the adapter layer.
///
/// The action composition table (PRD-3 section 9) is
/// `deny` > `approval_required` > `read_only`/`time_limited` > `allow`.
/// `time_limited` carries its absolute expiry instant; the adapter converts a
/// bundle's relative limit using the evaluation instant.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum PolicyAction {
    /// Allows the module with no restriction.
    Allow,
    /// Denies the module.
    Deny,
    /// Requires approval before start.
    ApprovalRequired {
        /// Approver identity for the pending request.
        approver: Approver,
        /// Approval expiry instant.
        expires_at: Timestamp,
    },
    /// Allows with the module's declared `read_only` semantics.
    ReadOnly,
    /// Allows until `expires_at`.
    TimeLimited {
        /// Absolute expiry instant of the time limit.
        expires_at: Timestamp,
    },
}

/// A policy tag action carried by an audience bundle.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TagPolicyAction {
    /// Tag name from the PRD-3 section 9 tag table (`shell`, `capture`, ...).
    pub tag: String,
    /// Action applied through the tag.
    pub action: PolicyAction,
}

/// Last verified policy bundle for one audience.
///
/// Bundles rejected by signature, version or audience checks are not placed
/// into this list. An omitted module entry or omitted/empty peer allowlist
/// means no restriction.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AudiencePolicy {
    /// Audience identifier carried by the bundle.
    pub audience: String,
    /// Module-level action; `None` when the bundle omits this module.
    pub action: Option<PolicyAction>,
    /// Tag-level actions in the bundle.
    pub tag_actions: Vec<TagPolicyAction>,
    /// Peer allowlist; empty means omitted or empty and therefore unrestricted.
    pub allowed_peers: Vec<PeerKeyHash>,
}

impl AudiencePolicy {
    /// Creates a bundle that omits the module and carries no tags.
    pub fn omitting(audience: impl Into<String>) -> Self {
        Self {
            audience: audience.into(),
            action: None,
            tag_actions: Vec::new(),
            allowed_peers: Vec::new(),
        }
    }

    /// Creates a bundle with a module action and no tags or allowlist.
    pub fn module_action(audience: impl Into<String>, action: PolicyAction) -> Self {
        Self {
            audience: audience.into(),
            action: Some(action),
            tag_actions: Vec::new(),
            allowed_peers: Vec::new(),
        }
    }
}

/// Policy bundle TTL and revocation-list freshness state (PRD-3 section 9).
///
/// Expired bundles are not applied as new policy, but the last verified
/// policy's deny and constraints stay in effect. After 72 hours, or when the
/// revocation list has not synced for 72 hours, an unconstrained allow for a
/// risky module becomes `policy_denied`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum StalePolicyState {
    /// Bundle is current (or no bundle expiry has been reached).
    Fresh,
    /// Last verified bundle expired within the 72-hour retention window.
    ExpiredWithinRetention,
    /// More than 72 hours after the last verified bundle expired.
    ExpiredBeyondRetention,
    /// Revocation list has not synced for more than 72 hours, regardless of
    /// bundle expiry.
    RevocationStale,
}

impl StalePolicyState {
    /// Returns `true` when staleness turns risky-module unconstrained allow
    /// into `policy_denied`.
    pub const fn blocks_risky_allow(self) -> bool {
        matches!(
            self,
            StalePolicyState::ExpiredBeyondRetention | StalePolicyState::RevocationStale
        )
    }
}

/// Policy layer input: audience bundles, host local policy and staleness.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PolicyInput {
    /// Last verified bundle for each audience that applies to this device.
    pub audiences: Vec<AudiencePolicy>,
    /// Host local policy action.
    pub local: PolicyAction,
    /// Bundle TTL and revocation-list freshness.
    pub stale: StalePolicyState,
}

impl Default for PolicyInput {
    fn default() -> Self {
        Self {
            audiences: Vec::new(),
            local: PolicyAction::Allow,
            stale: StalePolicyState::Fresh,
        }
    }
}

/// Whether a dependency condition includes the dependency in this judgment.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum DependencyCondition {
    /// `build_when` and `runtime_when` both hold, so the dependency applies.
    Active,
    /// `build_when` is false: the dependency is excluded and never reports
    /// `dependency_unavailable`.
    ExcludedByBuildCondition,
    /// `runtime_when` is false: the dependency is not initiated and the module
    /// stays allowed.
    ExcludedByRuntimeCondition,
}

/// Judged dependency module input.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DependencyInput {
    /// Dependency module identifier.
    pub module: ModuleId,
    /// Whether this dependency is part of the active closure.
    pub condition: DependencyCondition,
    /// Dependency decision from the same engine.
    pub decision: Decision,
}

impl DependencyInput {
    /// Creates an active dependency with its own judged decision.
    pub fn active(module: impl Into<ModuleId>, decision: Decision) -> Self {
        Self {
            module: module.into(),
            condition: DependencyCondition::Active,
            decision,
        }
    }

    /// Creates an active dependency that is off or absent.
    ///
    /// The engine maps `not_included` and `disabled_local` dependency denials
    /// to `dependency_unavailable` per PRD-1 section 7.
    pub fn unavailable(module: impl Into<ModuleId>) -> Self {
        Self::active(module, Decision::deny(ReasonCode::DisabledLocal))
    }

    /// Creates a dependency excluded by its build condition.
    pub fn excluded_by_build(module: impl Into<ModuleId>) -> Self {
        Self {
            module: module.into(),
            condition: DependencyCondition::ExcludedByBuildCondition,
            decision: Decision::allow(Constraints::unconstrained()),
        }
    }

    /// Creates a dependency excluded by its runtime condition.
    pub fn excluded_by_runtime(module: impl Into<ModuleId>) -> Self {
        Self {
            module: module.into(),
            condition: DependencyCondition::ExcludedByRuntimeCondition,
            decision: Decision::allow(Constraints::unconstrained()),
        }
    }
}

/// Non-layer judgment inputs that produce their own reason codes.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct InputConditions {
    /// OS, driver and permission availability (`platform_unavailable`).
    pub platform_available: bool,
    /// Exclusive module occupancy conflict (`module_busy`).
    pub module_busy: bool,
    /// Session mode gate (`session_mode_forbidden`).
    pub session_mode_forbidden: bool,
    /// Transient error or parameter-limit failure (`temporarily_unavailable`).
    pub temporarily_unavailable: bool,
    /// Dependency closure inputs, including excluded conditions.
    pub dependencies: Vec<DependencyInput>,
}

impl Default for InputConditions {
    fn default() -> Self {
        Self {
            platform_available: true,
            module_busy: false,
            session_mode_forbidden: false,
            temporarily_unavailable: false,
            dependencies: Vec::new(),
        }
    }
}

/// Complete input for one module decision.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DecisionInput {
    /// Module being judged.
    pub module: ModuleId,
    /// Role under which the module is judged; part of the subject key.
    pub role: Role,
    /// Session identifier bound into the subject key.
    pub session_id: SessionId,
    /// Peer key hash bound into approval requests and the subject key.
    pub peer: PeerKeyHash,
    /// Parameter-map hash bound into approval requests.
    pub params_hash: ParamsHash,
    /// Layer 1: module is compiled into this artifact.
    pub included: bool,
    /// Layer 2: module is enabled in local runtime settings.
    pub runtime_enabled: bool,
    /// Layer 3: audience bundles, local policy and TTL staleness.
    pub policy: PolicyInput,
    /// Layer 4: product token verdict (checked for `ui.branding` only).
    pub entitlement: EntitlementState,
    /// Layer 5: peer supports the module and version intersection is non-empty.
    pub peer_supported: bool,
    /// Non-layer input conditions.
    pub conditions: InputConditions,
    /// Audit log availability input.
    pub audit: AuditAvailability,
    /// Base constraints from the manifest, such as `max_subsessions`.
    pub base_constraints: Constraints,
}

impl DecisionInput {
    /// Creates an input where every layer allows and all inputs are healthy.
    pub fn allow(module: impl Into<ModuleId>) -> Self {
        Self {
            module: module.into(),
            role: Role::Host,
            session_id: SessionId::from_bytes([0; 16]),
            peer: PeerKeyHash::zero(),
            params_hash: ParamsHash::zero(),
            included: true,
            runtime_enabled: true,
            policy: PolicyInput::default(),
            entitlement: EntitlementState::Valid,
            peer_supported: true,
            conditions: InputConditions::default(),
            audit: AuditAvailability::Available,
            base_constraints: Constraints::unconstrained(),
        }
    }
}

/// Result of one layer.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum LayerStatus {
    /// Layer allowed; policy carries its constraints, other layers are
    /// unconstrained.
    Allow {
        /// Constraints contributed by this layer.
        constraints: Constraints,
    },
    /// Policy layer requires approval and carries constraints composed so far.
    Pending {
        /// Approval request produced by the policy layer.
        approval: ApprovalRequest,
        /// Policy constraints retained for the approval-time snapshot.
        constraints: Constraints,
    },
    /// Layer denied with a reason code.
    Deny {
        /// Reason code produced by this layer.
        reason: ReasonCode,
    },
}

impl LayerStatus {
    /// Returns an unconstrained allow status.
    pub const fn allow() -> Self {
        Self::Allow {
            constraints: Constraints::unconstrained(),
        }
    }
}

/// Per-layer results recorded for audit.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LayerResults {
    /// Layer 1: compile inclusion.
    pub compile: LayerStatus,
    /// Layer 2: local runtime enable.
    pub runtime: LayerStatus,
    /// Layer 3: policy.
    pub policy: LayerStatus,
    /// Layer 4: product entitlement.
    pub entitlement: LayerStatus,
    /// Layer 5: peer capability.
    pub capability: LayerStatus,
}

/// Source of a non-layer input failure.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum InputSource {
    /// OS, driver or permission is unavailable.
    Platform,
    /// Dependency module input.
    Dependency(ModuleId),
    /// Exclusive module occupancy conflict.
    ModuleBusy,
    /// Session mode gate.
    SessionMode,
    /// Transient error.
    Transient,
    /// Audit log availability.
    Audit,
}

/// One non-layer input failure.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct InputFailure {
    /// Which input produced the failure.
    pub source: InputSource,
    /// Reason code for the failure.
    pub reason: ReasonCode,
}

/// Successful evaluation result.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Evaluation {
    /// Subject key `(module, role, peer_key_hash, session_id)` the judgment
    /// is returned for.
    pub subject: SubjectKey,
    /// Final decision. A `Deny` carries the display-priority reason.
    pub decision: Decision,
    /// Composed constraints retained while `Pending`, for the approval-time
    /// snapshot (PRD-1 section 6). `None` for allow and deny.
    pub pending_constraints: Option<Constraints>,
    /// Display-priority reason for a denial; `None` for allow or pending.
    pub display_reason: Option<ReasonCode>,
    /// Audit representative reason for a denial; `None` for allow or pending.
    pub audit_reason: Option<ReasonCode>,
    /// Per-layer results for the audit record.
    pub layers: LayerResults,
    /// Input failures, including audit fail-closed and dependency failures.
    pub input_failures: Vec<InputFailure>,
}

impl Evaluation {
    /// Returns every denial reason in layer and input order.
    ///
    /// Audit records keep all layer results; this helper lists them for the
    /// representative selection and tests.
    pub fn denial_reasons(&self) -> Vec<ReasonCode> {
        let mut reasons = Vec::new();
        for status in [
            &self.layers.compile,
            &self.layers.runtime,
            &self.layers.policy,
            &self.layers.entitlement,
            &self.layers.capability,
        ] {
            if let LayerStatus::Deny { reason } = status {
                reasons.push(*reason);
            }
        }
        reasons.extend(self.input_failures.iter().map(|failure| failure.reason));
        reasons
    }
}

/// Invalid judgment input that the engine refuses before producing a decision.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum DecisionError {
    /// A `read_only` policy action was supplied for a module without a
    /// `read_only_semantics` table entry.
    ReadOnlySemanticsUnsupported {
        /// Module that received the action.
        module: ModuleId,
    },
    /// A snapshot exception was evaluated for a snapshot where it cannot
    /// occur.
    SnapshotExceptionNotApplicable {
        /// Module of the snapshot.
        module: ModuleId,
        /// Exception that does not apply.
        kind: SnapshotExceptionKind,
    },
}

impl fmt::Display for DecisionError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            DecisionError::ReadOnlySemanticsUnsupported { module } => {
                write!(f, "read_only action is unsupported for module {module}")
            }
            DecisionError::SnapshotExceptionNotApplicable { module, kind } => {
                write!(
                    f,
                    "snapshot exception {kind:?} is not applicable to module {module}"
                )
            }
        }
    }
}

impl std::error::Error for DecisionError {}

/// Exception that ends an already started module subsession (PRD-1 section 6).
///
/// This list is exhaustive. Entitlement token expiry is intentionally not an
/// exception: it only returns the app to the default theme.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum SnapshotExceptionKind {
    /// Policy immediate deny.
    PolicyImmediateDeny,
    /// A `time_limited` constraint reached its expiry.
    TimeLimitedExpired,
    /// A pending approval expired.
    ApprovalExpired,
    /// The user disabled a module at runtime.
    LocalRuntimeDisabled,
    /// Bundle TTL staleness turned a risky module allow into a denial.
    PolicyTtlExpired,
}

impl SnapshotExceptionKind {
    /// All five snapshot exceptions.
    pub const ALL: [SnapshotExceptionKind; 5] = [
        SnapshotExceptionKind::PolicyImmediateDeny,
        SnapshotExceptionKind::TimeLimitedExpired,
        SnapshotExceptionKind::ApprovalExpired,
        SnapshotExceptionKind::LocalRuntimeDisabled,
        SnapshotExceptionKind::PolicyTtlExpired,
    ];

    /// Returns the denial reason for this exception.
    ///
    /// `time_limited` has no dedicated reason code; its expiry is a
    /// policy-imposed end of allow, so it uses `policy_denied`.
    pub const fn reason(self) -> ReasonCode {
        match self {
            SnapshotExceptionKind::PolicyImmediateDeny
            | SnapshotExceptionKind::TimeLimitedExpired
            | SnapshotExceptionKind::PolicyTtlExpired => ReasonCode::PolicyDenied,
            SnapshotExceptionKind::ApprovalExpired => ReasonCode::ApprovalDenied,
            SnapshotExceptionKind::LocalRuntimeDisabled => ReasonCode::DisabledLocal,
        }
    }
}

/// Effect of a snapshot exception on a running module.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SnapshotExceptionOutcome {
    /// Exception that fired.
    pub kind: SnapshotExceptionKind,
    /// Denial decision for the module.
    pub decision: Decision,
    /// The module subsession is terminated.
    pub terminate_subsession: bool,
    /// An audit record is required.
    pub audit_required: bool,
    /// Reason recorded for the audit event.
    pub audit_reason: ReasonCode,
    /// The core session stays up; only the module subsession ends.
    pub core_session_continues: bool,
}

/// Decision snapshot frozen at session start.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Snapshot {
    /// Module the snapshot belongs to.
    pub module: ModuleId,
    /// Decision frozen when the module subsession started.
    pub decision: Decision,
    /// Evaluation instant of the snapshot.
    pub captured_at: Timestamp,
}

impl Snapshot {
    /// Freezes a decision at session start.
    pub fn capture(
        module: impl Into<ModuleId>,
        decision: Decision,
        captured_at: Timestamp,
    ) -> Self {
        Self {
            module: module.into(),
            decision,
            captured_at,
        }
    }

    /// Evaluates one of the five snapshot exceptions.
    ///
    /// Every exception terminates the module subsession, requires an audit
    /// record and leaves the core session running (PRD-1 section 6).
    pub fn evaluate_exception(
        &self,
        kind: SnapshotExceptionKind,
    ) -> Result<SnapshotExceptionOutcome, DecisionError> {
        if !self.exception_applies(kind) {
            return Err(DecisionError::SnapshotExceptionNotApplicable {
                module: self.module.clone(),
                kind,
            });
        }
        let reason = kind.reason();
        Ok(SnapshotExceptionOutcome {
            kind,
            decision: Decision::deny(reason),
            terminate_subsession: true,
            audit_required: true,
            audit_reason: reason,
            core_session_continues: true,
        })
    }

    fn exception_applies(&self, kind: SnapshotExceptionKind) -> bool {
        match kind {
            SnapshotExceptionKind::PolicyImmediateDeny
            | SnapshotExceptionKind::LocalRuntimeDisabled => true,
            SnapshotExceptionKind::TimeLimitedExpired => matches!(
                &self.decision,
                Decision::Allow { constraints } if constraints.expires_at.is_some()
            ),
            SnapshotExceptionKind::ApprovalExpired => {
                matches!(&self.decision, Decision::Pending { .. })
            }
            SnapshotExceptionKind::PolicyTtlExpired => {
                is_risky_module(&self.module)
                    && matches!(
                        &self.decision,
                        Decision::Allow { constraints } if !constraints.has_policy_limit()
                    )
            }
        }
    }

    /// Returns the earliest deadline-driven exception instant for this snapshot.
    ///
    /// `time_limited` constraints contribute their `expires_at` and pending
    /// approvals contribute the approval request expiry. M1 execution owners
    /// use this for timer scheduling; the pending-machine 60-second timeout is
    /// supplied separately as [`SnapshotSignals::approval_expired`].
    pub fn next_deadline(&self) -> Option<Timestamp> {
        match &self.decision {
            Decision::Allow { constraints } => constraints.expires_at,
            Decision::Pending { approval, .. } => Some(approval.expires_at),
            Decision::Deny { .. } => None,
        }
    }

    /// Returns the first snapshot exception triggered by live signals.
    ///
    /// The order follows PRD-1 section 6: policy immediate deny,
    /// `time_limited` expiry, approval expiry, local runtime disable, then
    /// policy TTL expiry. An exception is returned only when it applies to
    /// this snapshot; for example TTL expiry requires a risky module with an
    /// unconstrained allow decision.
    pub fn due_exception(&self, signals: SnapshotSignals) -> Option<SnapshotExceptionKind> {
        let triggered = [
            (
                signals.policy_immediate_deny,
                SnapshotExceptionKind::PolicyImmediateDeny,
            ),
            (
                matches!(
                    &self.decision,
                    Decision::Allow { constraints }
                        if constraints
                            .expires_at
                            .is_some_and(|expires_at| signals.now >= expires_at)
                ),
                SnapshotExceptionKind::TimeLimitedExpired,
            ),
            (
                matches!(
                    &self.decision,
                    Decision::Pending { approval, .. }
                        if signals.approval_expired || signals.now >= approval.expires_at
                ),
                SnapshotExceptionKind::ApprovalExpired,
            ),
            (
                signals.local_runtime_disabled,
                SnapshotExceptionKind::LocalRuntimeDisabled,
            ),
            (
                signals.policy_stale.blocks_risky_allow(),
                SnapshotExceptionKind::PolicyTtlExpired,
            ),
        ];
        triggered
            .into_iter()
            .find(|(active, kind)| *active && self.exception_applies(*kind))
            .map(|(_, kind)| kind)
    }

    /// Evaluates the first exception triggered by live signals, if any.
    pub fn evaluate_due(
        &self,
        signals: SnapshotSignals,
    ) -> Option<Result<SnapshotExceptionOutcome, DecisionError>> {
        self.due_exception(signals)
            .map(|kind| self.evaluate_exception(kind))
    }
}

/// Live signals an M1 execution owner feeds to a captured [`Snapshot`].
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct SnapshotSignals {
    /// Current evaluation instant (Unix seconds).
    pub now: Timestamp,
    /// A verified policy evaluation now denies the module immediately.
    pub policy_immediate_deny: bool,
    /// The local runtime toggle for the module was switched off.
    pub local_runtime_disabled: bool,
    /// The approval lifecycle reports that the pending approval expired.
    pub approval_expired: bool,
    /// Current bundle TTL and revocation-list freshness state.
    pub policy_stale: StalePolicyState,
}

impl SnapshotSignals {
    /// Creates neutral signals at instant `now`.
    pub const fn at(now: Timestamp) -> Self {
        Self {
            now,
            policy_immediate_deny: false,
            local_runtime_disabled: false,
            approval_expired: false,
            policy_stale: StalePolicyState::Fresh,
        }
    }
}

/// Which side owns a module resource during host/controller merge.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum ModuleLocation {
    /// Host resource module; host denial is final.
    HostResource,
    /// Controller local module; controller decision is final.
    ControllerLocal,
}

/// Merges host and controller decisions for one module (PRD-1 section 6).
///
/// * For host resource modules, a host `Deny` is final and keeps the host
///   reason. Otherwise both sides merge with [`merge_decisions`], so a
///   controller denial still wins over a host allow or pending and constraints
///   merge across sides, including constraints retained on pending decisions.
/// * For controller local modules, the controller decision is final.
pub fn merge_host_controller(
    location: ModuleLocation,
    host: &Decision,
    controller: &Decision,
) -> Decision {
    match location {
        ModuleLocation::ControllerLocal => controller.clone(),
        ModuleLocation::HostResource => match host {
            Decision::Deny { reason } => Decision::Deny { reason: *reason },
            _ => merge_decisions(host, controller),
        },
    }
}

struct ComposedPolicy {
    deny: bool,
    approval: Option<(Approver, Timestamp)>,
    read_only: bool,
    expires_at: Option<Timestamp>,
}

impl ComposedPolicy {
    fn new() -> Self {
        Self {
            deny: false,
            approval: None,
            read_only: false,
            expires_at: None,
        }
    }

    fn apply(&mut self, action: PolicyAction, module: &ModuleId) -> Result<(), DecisionError> {
        match action {
            PolicyAction::Allow => {}
            PolicyAction::Deny => self.deny = true,
            PolicyAction::ApprovalRequired {
                approver,
                expires_at,
            } => match self.approval {
                Some((_, existing)) if existing <= expires_at => {}
                _ => self.approval = Some((approver, expires_at)),
            },
            PolicyAction::ReadOnly => {
                if read_only_semantics(module).is_none() {
                    return Err(DecisionError::ReadOnlySemanticsUnsupported {
                        module: module.clone(),
                    });
                }
                self.read_only = true;
            }
            PolicyAction::TimeLimited { expires_at } => {
                self.expires_at = Some(match self.expires_at {
                    Some(existing) => existing.min(expires_at),
                    None => expires_at,
                });
            }
        }
        Ok(())
    }

    fn into_constraints(self) -> Constraints {
        let mut constraints = Constraints::unconstrained();
        constraints.read_only = self.read_only;
        constraints.expires_at = self.expires_at;
        constraints
    }
}

fn compose_policy(input: &DecisionInput) -> Result<ComposedPolicy, DecisionError> {
    let mut composed = ComposedPolicy::new();
    let module_tags = catalog::policy_tags(input.module.as_str());
    for bundle in &input.policy.audiences {
        if let Some(action) = bundle.action {
            composed.apply(action, &input.module)?;
        }
        for tag_action in &bundle.tag_actions {
            if module_tags.contains(&tag_action.tag.as_str()) {
                composed.apply(tag_action.action, &input.module)?;
            }
        }
        if !bundle.allowed_peers.is_empty() && !bundle.allowed_peers.contains(&input.peer) {
            composed.deny = true;
        }
    }
    composed.apply(input.policy.local, &input.module)?;
    Ok(composed)
}

fn evaluate_policy_layer(input: &DecisionInput) -> Result<LayerStatus, DecisionError> {
    let composed = compose_policy(input)?;
    if composed.deny {
        return Ok(LayerStatus::Deny {
            reason: ReasonCode::PolicyDenied,
        });
    }
    if let Some((approver, expires_at)) = composed.approval {
        let constraints = composed.into_constraints();
        return Ok(LayerStatus::Pending {
            approval: ApprovalRequest {
                approver,
                module: input.module.clone(),
                peer: input.peer,
                params_hash: input.params_hash,
                expires_at,
            },
            constraints,
        });
    }
    let constraints = composed.into_constraints();
    if input.policy.stale.blocks_risky_allow()
        && is_risky_module(&input.module)
        && !constraints.has_policy_limit()
    {
        return Ok(LayerStatus::Deny {
            reason: ReasonCode::PolicyDenied,
        });
    }
    Ok(LayerStatus::Allow { constraints })
}

fn evaluate_entitlement_layer(module: &ModuleId, state: EntitlementState) -> LayerStatus {
    if module.as_str() != GrantId::UI_BRANDING {
        return LayerStatus::allow();
    }
    match state {
        EntitlementState::Valid => LayerStatus::allow(),
        EntitlementState::Absent => LayerStatus::Deny {
            reason: ReasonCode::EntitlementRequired,
        },
        EntitlementState::Expired => LayerStatus::Deny {
            reason: ReasonCode::EntitlementExpired,
        },
    }
}

/// Evaluates the five layers, input conditions and audit availability.
///
/// All layers are evaluated so audit records all layer results and display
/// priority can choose among multiple failures. `read_only` on a module
/// outside the frozen mapping table returns
/// [`DecisionError::ReadOnlySemanticsUnsupported`].
pub fn evaluate(input: &DecisionInput) -> Result<Evaluation, DecisionError> {
    let compile = if input.included {
        LayerStatus::allow()
    } else {
        LayerStatus::Deny {
            reason: ReasonCode::NotIncluded,
        }
    };
    let runtime = if input.runtime_enabled {
        LayerStatus::allow()
    } else {
        LayerStatus::Deny {
            reason: ReasonCode::DisabledLocal,
        }
    };
    let policy = evaluate_policy_layer(input)?;
    let entitlement = evaluate_entitlement_layer(&input.module, input.entitlement);
    let capability = if input.peer_supported {
        LayerStatus::allow()
    } else {
        LayerStatus::Deny {
            reason: ReasonCode::PeerUnsupported,
        }
    };
    let layers = LayerResults {
        compile,
        runtime,
        policy,
        entitlement,
        capability,
    };
    let subject = SubjectKey {
        module: input.module.clone(),
        role: input.role,
        peer_key_hash: input.peer,
        session_id: input.session_id,
    };

    let mut constraints = input.base_constraints;
    match &layers.policy {
        LayerStatus::Allow {
            constraints: policy_constraints,
        }
        | LayerStatus::Pending {
            constraints: policy_constraints,
            ..
        } => {
            constraints = constraints.merge(*policy_constraints);
        }
        LayerStatus::Deny { .. } => {}
    }
    let mut pending = match &layers.policy {
        LayerStatus::Pending { approval, .. } => Some(approval.clone()),
        _ => None,
    };

    let mut input_failures = Vec::new();
    if !input.conditions.platform_available {
        input_failures.push(InputFailure {
            source: InputSource::Platform,
            reason: ReasonCode::PlatformUnavailable,
        });
    }
    for dependency in &input.conditions.dependencies {
        if dependency.condition != DependencyCondition::Active {
            continue;
        }
        match &dependency.decision {
            Decision::Allow { constraints: extra } => {
                constraints = constraints.merge(*extra);
            }
            Decision::Pending {
                approval,
                constraints: dependency_constraints,
            } => {
                constraints = constraints.merge(*dependency_constraints);
                pending = Some(match pending {
                    Some(existing) => select_earlier_approval(&existing, approval),
                    None => approval.clone(),
                });
            }
            Decision::Deny { reason } => {
                let mapped = match reason {
                    ReasonCode::NotIncluded | ReasonCode::DisabledLocal => {
                        ReasonCode::DependencyUnavailable
                    }
                    other => *other,
                };
                input_failures.push(InputFailure {
                    source: InputSource::Dependency(dependency.module.clone()),
                    reason: mapped,
                });
            }
        }
    }
    if input.conditions.module_busy {
        input_failures.push(InputFailure {
            source: InputSource::ModuleBusy,
            reason: ReasonCode::ModuleBusy,
        });
    }
    if input.conditions.session_mode_forbidden {
        input_failures.push(InputFailure {
            source: InputSource::SessionMode,
            reason: ReasonCode::SessionModeForbidden,
        });
    }
    if input.conditions.temporarily_unavailable {
        input_failures.push(InputFailure {
            source: InputSource::Transient,
            reason: ReasonCode::TemporarilyUnavailable,
        });
    }
    if input.audit == AuditAvailability::Unavailable && is_risky_module(&input.module) {
        input_failures.push(InputFailure {
            source: InputSource::Audit,
            reason: ReasonCode::AuditUnavailable,
        });
    }

    let mut reasons = Vec::new();
    for status in [
        &layers.compile,
        &layers.runtime,
        &layers.policy,
        &layers.entitlement,
        &layers.capability,
    ] {
        if let LayerStatus::Deny { reason } = status {
            reasons.push(*reason);
        }
    }
    reasons.extend(input_failures.iter().map(|failure| failure.reason));

    if let Some(reason) = select_display_reason(&reasons) {
        return Ok(Evaluation {
            subject,
            decision: Decision::deny(reason),
            pending_constraints: None,
            display_reason: Some(reason),
            audit_reason: audit_representative_reason(&reasons),
            layers,
            input_failures,
        });
    }
    if let Some(approval) = pending {
        return Ok(Evaluation {
            subject,
            decision: Decision::pending_with_constraints(approval, constraints),
            pending_constraints: Some(constraints),
            display_reason: None,
            audit_reason: None,
            layers,
            input_failures,
        });
    }
    Ok(Evaluation {
        subject,
        decision: Decision::allow(constraints),
        pending_constraints: None,
        display_reason: None,
        audit_reason: None,
        layers,
        input_failures,
    })
}
