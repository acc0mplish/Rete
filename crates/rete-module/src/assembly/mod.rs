//! Decision input assembly adapter (PRD-1 sections 5-7, PRD-3 section 9,
//! E-08, P7).
//!
//! This module is pure: it turns the eleven judgment input kinds into the
//! [`DecisionInput`] accepted by [`crate::decision::evaluate`]. It performs no
//! IO, no cryptography and no platform side effects.
//!
//! The eleven input kinds are listed in [`INPUT_KINDS`]:
//! profile seed inclusion, runtime toggle, host local policy, platform
//! permission cells, session mode gate, dependency closure evaluation input,
//! capability advertisement result, verified policy result, entitlement
//! verdict, audit availability and identity input (M0-09).
//!
//! Pre-confirm pre-warm (P7) may only calculate these pure inputs through
//! [`assemble_prewarm`]. Capture, device access, approval requests, audit
//! writes and session path enforcement remain post-confirm and belong to the
//! M1 session path.

mod dependency;
mod session;

pub use dependency::{
    ClosureEdge, ClosureError, ClosureNode, DependencyClosure, build_dependency_closure,
};
pub use session::{
    ModeSupport, ModuleModeDecision, ModuleModeInput, PureSessionModeGate, SessionAdmission,
    SessionAdmissionInput, SessionGateInput, SessionModeEnforcement, SessionRefusal,
    module_is_session_gated,
};

use crate::constraints::Constraints;
use crate::decision::{
    AudiencePolicy, AuditAvailability, DecisionInput, DependencyInput, EntitlementState,
    InputConditions, ParamsHash, PeerKeyHash, PolicyAction, PolicyInput, StalePolicyState,
};
use crate::identity::{
    DeviceId, GroupMembership, OrgId, SessionId, VerifiedRegistration, group_membership,
};
use crate::manifest::{ModuleManifest, Permission, Platform, Role};

/// One of the eleven judgment input kinds assembled into a decision input.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum InputKind {
    /// Layer 1 profile seed inclusion.
    ProfileSeed,
    /// Layer 2 runtime toggle.
    RuntimeToggle,
    /// Host local policy action.
    HostLocalPolicy,
    /// Platform permission cells.
    PlatformPermission,
    /// Session mode gate, including view-only downgrade and N7.
    SessionMode,
    /// Dependency closure evaluation input.
    DependencyClosure,
    /// Layer 5 capability advertisement result.
    CapabilityResult,
    /// Verified organization policy result.
    PolicyResult,
    /// Product entitlement verdict.
    EntitlementResult,
    /// Local audit availability.
    AuditAvailability,
    /// Identity input from M0-09.
    Identity,
}

impl InputKind {
    /// Returns the stable lowercase name used by the assembly tests.
    pub const fn name(self) -> &'static str {
        match self {
            InputKind::ProfileSeed => "profile_seed",
            InputKind::RuntimeToggle => "runtime_toggle",
            InputKind::HostLocalPolicy => "host_local_policy",
            InputKind::PlatformPermission => "platform_permission",
            InputKind::SessionMode => "session_mode",
            InputKind::DependencyClosure => "dependency_closure",
            InputKind::CapabilityResult => "capability_result",
            InputKind::PolicyResult => "policy_result",
            InputKind::EntitlementResult => "entitlement_result",
            InputKind::AuditAvailability => "audit_availability",
            InputKind::Identity => "identity",
        }
    }
}

/// The complete denominator of eleven judgment input kinds.
pub const INPUT_KINDS: [InputKind; 11] = [
    InputKind::ProfileSeed,
    InputKind::RuntimeToggle,
    InputKind::HostLocalPolicy,
    InputKind::PlatformPermission,
    InputKind::SessionMode,
    InputKind::DependencyClosure,
    InputKind::CapabilityResult,
    InputKind::PolicyResult,
    InputKind::EntitlementResult,
    InputKind::AuditAvailability,
    InputKind::Identity,
];

/// Layer 1: profile seed inclusion.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum ProfileSeed {
    /// Module is compiled into the artifact.
    Included,
    /// Module is excluded from the artifact.
    Excluded,
}

impl ProfileSeed {
    /// Returns whether the module is included in the compiled artifact.
    pub const fn included(self) -> bool {
        matches!(self, ProfileSeed::Included)
    }
}

/// Layer 2: local runtime toggle.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum RuntimeToggle {
    /// User enabled the module locally.
    Enabled,
    /// User disabled the module locally.
    Disabled,
}

impl RuntimeToggle {
    /// Returns whether the module is enabled locally.
    pub const fn enabled(self) -> bool {
        matches!(self, RuntimeToggle::Enabled)
    }
}

/// Layer 5: peer capability advertisement result.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum CapabilityResult {
    /// Peer advertises the module and a non-empty safe version intersection.
    Supported,
    /// Peer does not support the module, the version intersection is empty or
    /// the security floor is not met.
    Unsupported,
}

impl CapabilityResult {
    /// Returns whether the peer supports the module.
    pub const fn peer_supported(self) -> bool {
        matches!(self, CapabilityResult::Supported)
    }
}

/// Verified organization policy result (M1 verifier output shape).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PolicyResultInput {
    /// Last verified bundle for each audience that applies to this device.
    pub audiences: Vec<AudiencePolicy>,
    /// Bundle TTL and revocation-list freshness state.
    pub stale: StalePolicyState,
}

impl Default for PolicyResultInput {
    fn default() -> Self {
        Self {
            audiences: Vec::new(),
            stale: StalePolicyState::Fresh,
        }
    }
}

/// Identity input from M0-09.
///
/// Only a [`VerifiedRegistration`] can establish an organization binding.
/// An unregistered device applies local policy only (PRD-3 section 9); a
/// registered device also applies verified audience bundles.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum IdentityInput<'a> {
    /// Device is not registered to an organization.
    Unregistered,
    /// Device has a verified organization registration proof.
    Registered {
        /// Verified registration proof produced by M0-09.
        registration: &'a VerifiedRegistration,
    },
}

impl<'a> IdentityInput<'a> {
    /// Returns whether the device is organization-registered.
    pub const fn is_registered(self) -> bool {
        matches!(self, IdentityInput::Registered { .. })
    }

    /// Returns the verified registration when present.
    pub const fn registration(self) -> Option<&'a VerifiedRegistration> {
        match self {
            IdentityInput::Unregistered => None,
            IdentityInput::Registered { registration } => Some(registration),
        }
    }

    /// Returns the registered organization identifier, if any.
    pub const fn org_id(self) -> Option<&'a OrgId> {
        match self.registration() {
            Some(registration) => Some(registration.org_id()),
            None => None,
        }
    }

    /// Returns the registered device identifier, if any.
    pub const fn device_id(self) -> Option<&'a DeviceId> {
        match self.registration() {
            Some(registration) => Some(registration.device_id()),
            None => None,
        }
    }

    /// Returns the organization-guaranteed group membership, if registered.
    pub fn group_membership(self) -> Option<GroupMembership<'a>> {
        self.registration().map(group_membership)
    }
}

/// Platform permission input for the current platform.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PermissionInput<'a> {
    /// Platform the judgment runs on.
    pub platform: Platform,
    /// OS permissions granted on this platform.
    pub granted: &'a [Permission],
}

impl<'a> PermissionInput<'a> {
    /// Creates a permission input from granted OS permissions.
    pub const fn new(platform: Platform, granted: &'a [Permission]) -> Self {
        Self { platform, granted }
    }

    /// Creates a permission input where every permission is granted.
    pub fn all_granted(platform: Platform) -> Self {
        Self {
            platform,
            granted: &Permission::ALL,
        }
    }

    /// Returns whether `permission` is granted.
    pub fn is_granted(&self, permission: Permission) -> bool {
        self.granted.contains(&permission)
    }
}

/// Subject components carried into the decision input.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct SubjectInput {
    /// Role under which the module is judged.
    pub role: Role,
    /// Session identifier bound into the subject key.
    pub session_id: SessionId,
    /// Peer key hash bound into the subject key and approvals.
    pub peer: PeerKeyHash,
    /// Parameter-map hash bound into approval requests.
    pub params_hash: ParamsHash,
}

impl Default for SubjectInput {
    fn default() -> Self {
        Self {
            role: Role::Host,
            session_id: SessionId::from_bytes([0; 16]),
            peer: PeerKeyHash::zero(),
            params_hash: ParamsHash::zero(),
        }
    }
}

/// Complete assembly request for one module decision.
#[derive(Clone, Debug)]
pub struct AssemblyRequest<'a> {
    /// Module manifest being judged.
    pub manifest: &'a ModuleManifest,
    /// Role, session, peer and parameter subject components.
    pub subject: SubjectInput,
    /// Layer 1 profile seed inclusion.
    pub profile_seed: ProfileSeed,
    /// Layer 2 local runtime toggle.
    pub runtime_toggle: RuntimeToggle,
    /// Host local policy action.
    pub local_policy: PolicyAction,
    /// Platform permission cells.
    pub permissions: PermissionInput<'a>,
    /// Session mode gate input.
    pub session: SessionGateInput<'a>,
    /// Dependency closure evaluation inputs.
    pub dependencies: Vec<DependencyInput>,
    /// Layer 5 capability advertisement result.
    pub capability: CapabilityResult,
    /// Verified organization policy result.
    pub policy: PolicyResultInput,
    /// Layer 4 product entitlement verdict.
    pub entitlement: EntitlementState,
    /// Local audit availability.
    pub audit: AuditAvailability,
    /// Identity input from M0-09.
    pub identity: IdentityInput<'a>,
    /// Caller-supplied base constraints; merged with the manifest cap.
    pub base_constraints: Constraints,
}

impl<'a> AssemblyRequest<'a> {
    /// Creates a healthy assembly request with every permission granted on
    /// Desktop, all layers allowing and an unregistered identity.
    pub fn new(manifest: &'a ModuleManifest) -> Self {
        Self {
            manifest,
            subject: SubjectInput::default(),
            profile_seed: ProfileSeed::Included,
            runtime_toggle: RuntimeToggle::Enabled,
            local_policy: PolicyAction::Allow,
            permissions: PermissionInput::all_granted(Platform::Macos),
            session: SessionGateInput::default(),
            dependencies: Vec::new(),
            capability: CapabilityResult::Supported,
            policy: PolicyResultInput::default(),
            entitlement: EntitlementState::Valid,
            audit: AuditAvailability::Available,
            identity: IdentityInput::Unregistered,
            base_constraints: Constraints::unconstrained(),
        }
    }
}

/// Returns whether every permission declared for `(role, platform)` is
/// granted.
///
/// Permission declarations whose platform or role does not match the current
/// platform/role cell are not applicable and do not block the module.
pub fn permissions_available(
    manifest: &ModuleManifest,
    role: Role,
    platform: Platform,
    granted: &[Permission],
) -> bool {
    manifest
        .permissions
        .iter()
        .filter(|grant| grant.platforms.contains(&platform) && grant.roles.contains(&role))
        .all(|grant| granted.contains(&grant.permission))
}

fn manifest_base_constraints(manifest: &ModuleManifest) -> Constraints {
    match &manifest.protocol {
        Some(protocol) if protocol.max_subsessions > 0 => {
            Constraints::unconstrained().with_subsession_limit(protocol.max_subsessions)
        }
        _ => Constraints::unconstrained(),
    }
}

/// Assembles a [`DecisionInput`] from the eleven pure input kinds.
///
/// This function is infallible and has no side effects. Session admission
/// refusal or a gated module outside its declared session mode is represented
/// as `session_mode_forbidden` so the decision engine returns
/// `Deny(session_mode_forbidden)`. Non-gated modules always allow the session
/// mode gate. An unregistered identity ignores verified organization audience
/// bundles and stale policy state, applying host local policy only.
pub fn assemble(request: &AssemblyRequest<'_>) -> DecisionInput {
    let manifest = request.manifest;
    let subject = request.subject;
    let platform_available = permissions_available(
        manifest,
        subject.role,
        request.permissions.platform,
        request.permissions.granted,
    );

    let gate = PureSessionModeGate;
    let session_mode_forbidden = match gate.admit(&request.session.admission) {
        SessionAdmission::Open { effective_mode, .. } => {
            let module_input = ModuleModeInput::from_manifest(
                manifest,
                effective_mode,
                request.session.policy_narrowing,
            );
            !gate.check_module(&module_input).is_allowed()
        }
        SessionAdmission::Refused(_) => true,
    };

    let (audiences, stale) = match request.identity {
        IdentityInput::Unregistered => (Vec::new(), StalePolicyState::Fresh),
        IdentityInput::Registered { .. } => {
            (request.policy.audiences.clone(), request.policy.stale)
        }
    };
    let policy = PolicyInput {
        audiences,
        local: request.local_policy,
        stale,
    };

    DecisionInput {
        module: manifest.id.clone(),
        role: subject.role,
        session_id: subject.session_id,
        peer: subject.peer,
        params_hash: subject.params_hash,
        included: request.profile_seed.included(),
        runtime_enabled: request.runtime_toggle.enabled(),
        policy,
        entitlement: request.entitlement,
        peer_supported: request.capability.peer_supported(),
        conditions: InputConditions {
            platform_available,
            module_busy: false,
            session_mode_forbidden,
            temporarily_unavailable: false,
            dependencies: request.dependencies.clone(),
        },
        audit: request.audit,
        base_constraints: request
            .base_constraints
            .merge(manifest_base_constraints(manifest)),
    }
}

/// Pre-confirm pre-warm entry point (P7).
///
/// Pre-warm permits pure calculation only: this function assembles decision
/// inputs and never starts capture, opens devices, creates encoder contexts,
/// sends approval requests or writes audit records. Actual session path
/// execution remains post-confirm and is assigned to M1.
pub fn assemble_prewarm(requests: &[AssemblyRequest<'_>]) -> Vec<DecisionInput> {
    requests.iter().map(assemble).collect()
}
