//! M0-16: `ModuleStandalone` standalone-session negotiation state machine
//! (PRD-2 section 8 "standalone module session negotiation", PRD-1 section 7
//! `session_modes`).
//!
//! M0 owns the state machine and synthetic tests; the declared modules
//! (`files.manager`, `net.port-forward`) arrive in M5. The frozen order is:
//!
//! ```text
//! ControllerIntro(mode=Terminal | ModuleStandalone)
//!   -> HostVerdict: coarse accept/refuse only (no detailed reason, no capabilities)
//!   -> [refuse] session ends; pairing storage follows the rejection boundary
//!   -> [accept] Confirm
//!   -> Host CapabilityUpdate generation 0 (blind negotiation, before Pending creation)
//!   -> detailed judgment + approval (Pending possible)  // session up, module not open yet
//!   -> [Deny] end with detailed reason; pairing is stored (module-only refusal)
//!   -> [Allow] shell start (Terminal) / declared module envelope Open
//!              (ModuleStandalone, after host advertisement)
//! ```
//!
//! Coarse rejection has exactly three causes for `ModuleStandalone`: version
//! incompatibility, pairing required, and standalone mode itself unsupported
//! (all declared modules compiled out or unsupported on the host platform).
//! Policy, product/entitlement and approval decisions happen only in the
//! post-Confirm detailed stage. There is no automatic fallback to Desktop.

use std::collections::{BTreeMap, BTreeSet};

use airhand_proto::advertisement::{
    AdvertiseRole, AdvertisedItem, Advertisement, AdvertisementError, AdvertisementTracker,
    CapabilitySender, CapabilityUpdate, UpdateError, UpdateOutcome, decode_host_advertisement,
};
use airhand_proto::handshake::{ControllerIntro, HostVerdict, Pattern, Refusal, SessionMode};

/// Declared standalone module names from PRD-1 section 7 (`session_modes`).
pub const DECLARED_STANDALONE_MODULES: [&str; 2] = ["files.manager", "net.port-forward"];
/// `files.manager` extension id (PRD-2 appendix C).
pub const FILES_MANAGER_EXTENSION: u16 = 1003;
/// `net.port-forward` extension id (PRD-2 appendix C).
pub const PORT_FORWARD_EXTENSION: u16 = 1006;
/// Maximum simultaneous intermediate states across the whole host.
pub const HOST_INTERMEDIATE_LIMIT: usize = 4;
/// Maximum simultaneous intermediate states for one peer.
pub const PEER_INTERMEDIATE_LIMIT: usize = 2;
/// Controller wait for the host's generation-0 advertisement after Confirm.
pub const HOST_ADVERTISEMENT_TIMEOUT_MS: u64 = 10_000;
/// Standalone intermediate state timeout, counted from intermediate entry.
pub const STANDALONE_INTERMEDIATE_TIMEOUT_MS: u64 = 60_000;
/// Wire reason code for `peer_unsupported`.
pub const REASON_PEER_UNSUPPORTED: u8 = 8;

/// One declared `ModuleStandalone` module and its compile/platform state on
/// both sides.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DeclaredStandaloneModule {
    /// Module identifier (`files.manager`, `net.port-forward`).
    pub module: &'static str,
    /// Protocol extension id (PRD-2 appendix C).
    pub extension_id: u16,
    /// Compiled into the host artifact.
    pub host_included: bool,
    /// Host platform is supported by the module declaration.
    pub host_platform_supported: bool,
    /// Compiled into the controller artifact.
    pub controller_included: bool,
    /// Controller platform is supported by the module declaration.
    pub controller_platform_supported: bool,
}

impl DeclaredStandaloneModule {
    /// Host coarse availability: compiled in and platform supported.
    pub const fn host_available(&self) -> bool {
        self.host_included && self.host_platform_supported
    }

    /// Controller availability: compiled in and platform supported.
    pub const fn controller_available(&self) -> bool {
        self.controller_included && self.controller_platform_supported
    }
}

/// Builds the synthetic capability advertisement for the available declared
/// modules of `role`. M0 uses wire range 1..=1 with empty action bitsets;
/// M5 replaces this helper with the manifest-driven M0-13 generator.
pub fn advertised_standalone_modules(
    role: AdvertiseRole,
    declared: &[DeclaredStandaloneModule],
) -> Advertisement {
    let mut items: Vec<AdvertisedItem> = declared
        .iter()
        .filter(|module| match role {
            AdvertiseRole::Host => module.host_available(),
            AdvertiseRole::Controller => module.controller_available(),
        })
        .map(|module| AdvertisedItem {
            extension_id: module.extension_id,
            wire_min: 1,
            wire_max: 1,
            roles: role.bits(),
            actions_host: 0,
            actions_controller: 0,
        })
        .collect();
    items.sort_by_key(|item| item.extension_id);
    items.dedup_by_key(|item| item.extension_id);
    Advertisement { items }
}

/// Coarse refusal kinds that may be carried in the verdict stage.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum CoarseRefusal {
    /// No shared SESSION generation.
    Incompatible,
    /// Identity is not paired and the host requires pairing.
    PairingRequired,
    /// No declared standalone module is available on the host.
    ModuleStandaloneUnavailable,
}

impl CoarseRefusal {
    /// Wire verdict refusal value.
    pub const fn refusal(self) -> Refusal {
        match self {
            CoarseRefusal::Incompatible => Refusal::Incompatible,
            CoarseRefusal::PairingRequired => Refusal::PairingRequired,
            CoarseRefusal::ModuleStandaloneUnavailable => Refusal::ModuleStandaloneUnavailable,
        }
    }

    /// Whether a pairing created by this attempt is stored at this stage.
    pub const fn stores_pairing(self) -> bool {
        match self {
            CoarseRefusal::Incompatible | CoarseRefusal::PairingRequired => false,
            CoarseRefusal::ModuleStandaloneUnavailable => true,
        }
    }

    /// Automatic fallback (for example to Desktop) is never allowed.
    pub const fn allows_fallback(self) -> bool {
        false
    }
}

/// Host coarse standalone decision before detailed judgment.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum HostCoarseDecision {
    /// Coarse accept: session may proceed to Confirm and detailed judgment.
    Accept,
    /// Coarse refusal: session ends at the verdict stage.
    Refuse(CoarseRefusal),
}

impl HostCoarseDecision {
    /// Overall coarse verdict including version and pairing checks.
    pub fn verdict(self, host_version: u16, selected_session_version: Option<u16>) -> HostVerdict {
        match self {
            HostCoarseDecision::Accept => HostVerdict {
                version: host_version,
                refused: None,
                selected_session_version,
                // Blind negotiation: coarse accept never carries capabilities.
                capabilities: None,
            },
            HostCoarseDecision::Refuse(cause) => HostVerdict {
                version: host_version,
                refused: Some(cause.refusal()),
                selected_session_version: None,
                capabilities: None,
            },
        }
    }
}

/// Host-side coarse verdict for a `ModuleStandalone` request.
///
/// Version compatibility and pairing admission come first. The standalone
/// criterion accepts when at least one declared module is compiled into the
/// host build and supported on the host platform; only when all declared
/// modules are unavailable does it refuse with
/// `ModuleStandaloneUnavailable`. Policy, entitlement and runtime toggles are
/// intentionally absent from this input.
pub fn host_standalone_coarse(
    version_compatible: bool,
    pairing_satisfied: bool,
    declared: &[DeclaredStandaloneModule],
) -> HostCoarseDecision {
    if !version_compatible {
        return HostCoarseDecision::Refuse(CoarseRefusal::Incompatible);
    }
    if !pairing_satisfied {
        return HostCoarseDecision::Refuse(CoarseRefusal::PairingRequired);
    }
    if !declared
        .iter()
        .any(DeclaredStandaloneModule::host_available)
    {
        return HostCoarseDecision::Refuse(CoarseRefusal::ModuleStandaloneUnavailable);
    }
    HostCoarseDecision::Accept
}

/// Detailed refusal causes reachable after Confirm.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum DetailedRefusal {
    /// Module is not compiled into this artifact.
    NotIncluded,
    /// Module is disabled by the local runtime toggle.
    DisabledLocal,
    /// A dependency module is disabled or absent.
    DependencyUnavailable,
    /// Denied by policy.
    PolicyDenied,
    /// Host approval denied, expired or timed out.
    ApprovalDenied,
    /// Product entitlement token absent or mismatch.
    EntitlementRequired,
    /// Product entitlement token expired.
    EntitlementExpired,
    /// Peer does not support the module (for example one side compiled out).
    PeerUnsupported,
    /// OS, driver or permission unavailable.
    PlatformUnavailable,
    /// Exclusive module is busy.
    ModuleBusy,
    /// Forbidden in the current session mode.
    SessionModeForbidden,
    /// Audit is unavailable.
    AuditUnavailable,
    /// Temporary error.
    TemporarilyUnavailable,
}

impl DetailedRefusal {
    /// All detailed reasons in wire-value order (reserved `quota_exceeded` 12
    /// has no producer and is excluded).
    pub const ALL: [DetailedRefusal; 13] = [
        DetailedRefusal::NotIncluded,
        DetailedRefusal::DisabledLocal,
        DetailedRefusal::DependencyUnavailable,
        DetailedRefusal::PolicyDenied,
        DetailedRefusal::ApprovalDenied,
        DetailedRefusal::EntitlementRequired,
        DetailedRefusal::EntitlementExpired,
        DetailedRefusal::PeerUnsupported,
        DetailedRefusal::PlatformUnavailable,
        DetailedRefusal::ModuleBusy,
        DetailedRefusal::SessionModeForbidden,
        DetailedRefusal::AuditUnavailable,
        DetailedRefusal::TemporarilyUnavailable,
    ];

    /// Reason code wire value (PRD-2 appendix G).
    pub const fn reason_code(self) -> u8 {
        match self {
            DetailedRefusal::NotIncluded => 1,
            DetailedRefusal::DisabledLocal => 2,
            DetailedRefusal::DependencyUnavailable => 3,
            DetailedRefusal::PolicyDenied => 4,
            DetailedRefusal::ApprovalDenied => 5,
            DetailedRefusal::EntitlementRequired => 6,
            DetailedRefusal::EntitlementExpired => 7,
            DetailedRefusal::PeerUnsupported => REASON_PEER_UNSUPPORTED,
            DetailedRefusal::PlatformUnavailable => 9,
            DetailedRefusal::ModuleBusy => 10,
            DetailedRefusal::SessionModeForbidden => 11,
            DetailedRefusal::AuditUnavailable => 13,
            DetailedRefusal::TemporarilyUnavailable => 14,
        }
    }

    /// Lowercase name from PRD-1 section 6.
    pub const fn name(self) -> &'static str {
        match self {
            DetailedRefusal::NotIncluded => "not_included",
            DetailedRefusal::DisabledLocal => "disabled_local",
            DetailedRefusal::DependencyUnavailable => "dependency_unavailable",
            DetailedRefusal::PolicyDenied => "policy_denied",
            DetailedRefusal::ApprovalDenied => "approval_denied",
            DetailedRefusal::EntitlementRequired => "entitlement_required",
            DetailedRefusal::EntitlementExpired => "entitlement_expired",
            DetailedRefusal::PeerUnsupported => "peer_unsupported",
            DetailedRefusal::PlatformUnavailable => "platform_unavailable",
            DetailedRefusal::ModuleBusy => "module_busy",
            DetailedRefusal::SessionModeForbidden => "session_mode_forbidden",
            DetailedRefusal::AuditUnavailable => "audit_unavailable",
            DetailedRefusal::TemporarilyUnavailable => "temporarily_unavailable",
        }
    }

    /// Detailed refusals happen after Confirm, when pairing is stored.
    pub const fn pairing_behavior(self) -> PairingBehavior {
        PairingBehavior::Store
    }

    /// Automatic fallback is never allowed.
    pub const fn allows_fallback(self) -> bool {
        false
    }
}

/// Stage at which a refusal is decided.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum VerdictStage {
    /// Coarse verdict stage (before Confirm).
    Coarse,
    /// Detailed stage after Confirm.
    Detailed,
}

/// Pairing persistence rule for a refusal kind.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum PairingBehavior {
    /// Do not store a pairing.
    NeverStore,
    /// Store the pairing for an identity-confirmed peer.
    Store,
    /// Keep an already stored pairing; otherwise do not store.
    RetainIfAlreadyStored,
}

/// Complete coarse/detailed boundary for a `ModuleStandalone` request.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum StandaloneBoundary {
    VersionIncompatible,
    PairingRequired,
    StandaloneModeUnsupported,
    NotIncluded,
    DisabledLocal,
    DependencyUnavailable,
    PolicyDenied,
    ApprovalDenied,
    EntitlementRequired,
    EntitlementExpired,
    PeerUnsupported,
    PlatformUnavailable,
    ModuleBusy,
    SessionModeForbidden,
    TemporarilyUnavailable,
    AuditUnavailable,
}

impl StandaloneBoundary {
    /// All boundary causes.
    pub const ALL: [StandaloneBoundary; 16] = [
        StandaloneBoundary::VersionIncompatible,
        StandaloneBoundary::PairingRequired,
        StandaloneBoundary::StandaloneModeUnsupported,
        StandaloneBoundary::NotIncluded,
        StandaloneBoundary::DisabledLocal,
        StandaloneBoundary::DependencyUnavailable,
        StandaloneBoundary::PolicyDenied,
        StandaloneBoundary::ApprovalDenied,
        StandaloneBoundary::EntitlementRequired,
        StandaloneBoundary::EntitlementExpired,
        StandaloneBoundary::PeerUnsupported,
        StandaloneBoundary::PlatformUnavailable,
        StandaloneBoundary::ModuleBusy,
        StandaloneBoundary::SessionModeForbidden,
        StandaloneBoundary::TemporarilyUnavailable,
        StandaloneBoundary::AuditUnavailable,
    ];

    /// Verdict or post-Confirm stage of this cause.
    pub const fn stage(self) -> VerdictStage {
        match self {
            StandaloneBoundary::VersionIncompatible
            | StandaloneBoundary::PairingRequired
            | StandaloneBoundary::StandaloneModeUnsupported => VerdictStage::Coarse,
            _ => VerdictStage::Detailed,
        }
    }

    /// Coarse refusal mapping, only for the three coarse causes.
    pub const fn coarse_refusal(self) -> Option<CoarseRefusal> {
        match self {
            StandaloneBoundary::VersionIncompatible => Some(CoarseRefusal::Incompatible),
            StandaloneBoundary::PairingRequired => Some(CoarseRefusal::PairingRequired),
            StandaloneBoundary::StandaloneModeUnsupported => {
                Some(CoarseRefusal::ModuleStandaloneUnavailable)
            }
            _ => None,
        }
    }

    /// Detailed refusal mapping, only for post-Confirm causes.
    pub const fn detailed_refusal(self) -> Option<DetailedRefusal> {
        match self {
            StandaloneBoundary::NotIncluded => Some(DetailedRefusal::NotIncluded),
            StandaloneBoundary::DisabledLocal => Some(DetailedRefusal::DisabledLocal),
            StandaloneBoundary::DependencyUnavailable => {
                Some(DetailedRefusal::DependencyUnavailable)
            }
            StandaloneBoundary::PolicyDenied => Some(DetailedRefusal::PolicyDenied),
            StandaloneBoundary::ApprovalDenied => Some(DetailedRefusal::ApprovalDenied),
            StandaloneBoundary::EntitlementRequired => Some(DetailedRefusal::EntitlementRequired),
            StandaloneBoundary::EntitlementExpired => Some(DetailedRefusal::EntitlementExpired),
            StandaloneBoundary::PeerUnsupported => Some(DetailedRefusal::PeerUnsupported),
            StandaloneBoundary::PlatformUnavailable => Some(DetailedRefusal::PlatformUnavailable),
            StandaloneBoundary::ModuleBusy => Some(DetailedRefusal::ModuleBusy),
            StandaloneBoundary::SessionModeForbidden => Some(DetailedRefusal::SessionModeForbidden),
            StandaloneBoundary::TemporarilyUnavailable => {
                Some(DetailedRefusal::TemporarilyUnavailable)
            }
            StandaloneBoundary::AuditUnavailable => Some(DetailedRefusal::AuditUnavailable),
            StandaloneBoundary::VersionIncompatible
            | StandaloneBoundary::PairingRequired
            | StandaloneBoundary::StandaloneModeUnsupported => None,
        }
    }

    /// Pairing persistence at this boundary.
    pub const fn pairing_behavior(self) -> PairingBehavior {
        match self {
            StandaloneBoundary::VersionIncompatible | StandaloneBoundary::PairingRequired => {
                PairingBehavior::NeverStore
            }
            StandaloneBoundary::StandaloneModeUnsupported => PairingBehavior::Store,
            _ => PairingBehavior::Store,
        }
    }

    /// Automatic fallback is never allowed.
    pub const fn allows_fallback(self) -> bool {
        false
    }
}

/// Full rejection boundary rows from PRD-2 section 8 including the other
/// session modes' verdict-stage refusals and rate/pairing errors that share
/// the pairing-storage table.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum BoundaryCause {
    VersionMismatch,
    PairingRequired,
    StandaloneUnavailable,
    ApplicationUnavailable,
    ExtensionUnavailable,
    TerminalUnavailable,
    ViewOnlyLocked,
    DeviceActionRequiresPaired,
    PairingCodeFailedOrCancelled,
    RateLimited,
    PolicyDenied,
    EntitlementDenied,
    ApprovalDenied,
    ModulePeerUnsupported,
    ConfirmNotReceived,
}

impl BoundaryCause {
    /// All rows in the frozen pairing-storage table.
    pub const ALL: [BoundaryCause; 15] = [
        BoundaryCause::VersionMismatch,
        BoundaryCause::PairingRequired,
        BoundaryCause::StandaloneUnavailable,
        BoundaryCause::ApplicationUnavailable,
        BoundaryCause::ExtensionUnavailable,
        BoundaryCause::TerminalUnavailable,
        BoundaryCause::ViewOnlyLocked,
        BoundaryCause::DeviceActionRequiresPaired,
        BoundaryCause::PairingCodeFailedOrCancelled,
        BoundaryCause::RateLimited,
        BoundaryCause::PolicyDenied,
        BoundaryCause::EntitlementDenied,
        BoundaryCause::ApprovalDenied,
        BoundaryCause::ModulePeerUnsupported,
        BoundaryCause::ConfirmNotReceived,
    ];

    /// Pairing persistence rule for this refusal.
    pub const fn pairing_behavior(self) -> PairingBehavior {
        match self {
            BoundaryCause::VersionMismatch
            | BoundaryCause::PairingRequired
            | BoundaryCause::DeviceActionRequiresPaired
            | BoundaryCause::PairingCodeFailedOrCancelled
            | BoundaryCause::RateLimited => PairingBehavior::NeverStore,
            BoundaryCause::StandaloneUnavailable
            | BoundaryCause::ApplicationUnavailable
            | BoundaryCause::ExtensionUnavailable
            | BoundaryCause::TerminalUnavailable
            | BoundaryCause::ViewOnlyLocked
            | BoundaryCause::PolicyDenied
            | BoundaryCause::EntitlementDenied
            | BoundaryCause::ApprovalDenied
            | BoundaryCause::ModulePeerUnsupported => PairingBehavior::Store,
            BoundaryCause::ConfirmNotReceived => PairingBehavior::RetainIfAlreadyStored,
        }
    }

    /// Automatic fallback is never allowed.
    pub const fn allows_fallback(self) -> bool {
        false
    }
}

/// A session that ends because Confirm never arrived keeps a pairing stored
/// at coarse accept; otherwise it stores nothing.
pub const fn pairing_after_confirm_timeout(stored_at_coarse_accept: bool) -> bool {
    stored_at_coarse_accept
}

/// Product entitlement outcome from the detailed judgment stage.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EntitlementDecision {
    /// No entitlement requirement or valid token.
    Allowed,
    /// Product token absent or mismatch.
    Required,
    /// Product token expired.
    Expired,
}

/// Approval outcome from the detailed judgment stage.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ApprovalDecision {
    /// No approval is needed.
    NotRequired,
    /// Open creates a Pending approval request.
    Required,
    /// Approval was already granted.
    Approved,
    /// Approval was denied.
    Denied,
}

/// Pure detailed-stage judgment input for one module open.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct DetailedJudgment {
    /// Peer supports the module (for example both builds include it).
    pub peer_supports_module: bool,
    /// Local runtime toggle is enabled.
    pub runtime_enabled: bool,
    /// Local policy allows the module in the standalone mode.
    pub policy_allowed: bool,
    /// Product entitlement verdict.
    pub entitlement: EntitlementDecision,
    /// Approval requirement/verdict.
    pub approval: ApprovalDecision,
}

impl Default for DetailedJudgment {
    fn default() -> Self {
        Self {
            peer_supports_module: true,
            runtime_enabled: true,
            policy_allowed: true,
            entitlement: EntitlementDecision::Allowed,
            approval: ApprovalDecision::NotRequired,
        }
    }
}

impl DetailedJudgment {
    /// Evaluates detailed refusal causes in deterministic layer order. A
    /// `Required` approval is not a refusal; it creates Pending approval.
    pub fn evaluate(&self) -> Option<DetailedRefusal> {
        if !self.peer_supports_module {
            return Some(DetailedRefusal::PeerUnsupported);
        }
        if !self.runtime_enabled {
            return Some(DetailedRefusal::DisabledLocal);
        }
        if !self.policy_allowed {
            return Some(DetailedRefusal::PolicyDenied);
        }
        match self.entitlement {
            EntitlementDecision::Allowed => {}
            EntitlementDecision::Required => return Some(DetailedRefusal::EntitlementRequired),
            EntitlementDecision::Expired => return Some(DetailedRefusal::EntitlementExpired),
        }
        match self.approval {
            ApprovalDecision::Denied => Some(DetailedRefusal::ApprovalDenied),
            ApprovalDecision::NotRequired
            | ApprovalDecision::Required
            | ApprovalDecision::Approved => None,
        }
    }
}

/// Host-wide and per-peer intermediate-state admission limits.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct IntermediateStateLimits {
    entries: BTreeMap<[u8; 32], BTreeSet<u64>>,
    total: usize,
}

/// Why a session could not enter the intermediate state.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum IntermediateLimitError {
    /// Host-wide limit of four concurrent intermediate states reached.
    HostLimitReached,
    /// Per-peer limit of two concurrent intermediate states reached.
    PeerLimitReached,
}

impl IntermediateStateLimits {
    /// Creates an empty registry.
    pub fn new() -> Self {
        Self::default()
    }

    /// Admits a session into the intermediate state. Re-admitting the same
    /// peer/session pair is idempotent.
    pub fn try_enter(
        &mut self,
        peer: [u8; 32],
        session_id: u64,
    ) -> Result<(), IntermediateLimitError> {
        if self
            .entries
            .get(&peer)
            .is_some_and(|set| set.contains(&session_id))
        {
            return Ok(());
        }
        if self
            .entries
            .get(&peer)
            .is_some_and(|set| set.len() >= PEER_INTERMEDIATE_LIMIT)
        {
            return Err(IntermediateLimitError::PeerLimitReached);
        }
        if self.total >= HOST_INTERMEDIATE_LIMIT {
            return Err(IntermediateLimitError::HostLimitReached);
        }
        self.entries.entry(peer).or_default().insert(session_id);
        self.total += 1;
        Ok(())
    }

    /// Releases a session when it is allowed, denied or times out.
    pub fn leave(&mut self, peer: [u8; 32], session_id: u64) {
        let removed = self
            .entries
            .get_mut(&peer)
            .is_some_and(|set| set.remove(&session_id));
        if removed {
            self.total -= 1;
            if self.entries.get(&peer).is_some_and(BTreeSet::is_empty) {
                self.entries.remove(&peer);
            }
        }
    }

    /// Total intermediate states across the host.
    pub fn total(&self) -> usize {
        self.total
    }

    /// Intermediate states for one peer.
    pub fn peer_count(&self, peer: [u8; 32]) -> usize {
        self.entries.get(&peer).map_or(0, BTreeSet::len)
    }
}

/// Host-side phase of a standalone session.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum HostStandalonePhase {
    /// Before the controller's Confirm arrived.
    BeforeConfirm,
    /// Confirm arrived; the generation-0 advertisement has not been marked sent.
    AwaitingAdvertisement,
    /// Host advertisement sent; one declared module Open is allowed.
    Intermediate,
    /// The declared module Open created a Pending approval request.
    Pending,
    /// The module was allowed.
    Allowed,
    /// Session ended with a detailed refusal or timeout.
    Refused,
}

/// Why the host discarded a request in the standalone intermediate state.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum HostDiscardCause {
    /// Request arrived before Confirm.
    BeforeConfirm,
    /// Request arrived before the host's generation-0 advertisement was sent.
    BeforeAdvertisement,
    /// Request other than the single declared module Open before Allow.
    BeforeAllow,
    /// Open after the module was already allowed.
    AlreadyAllowed,
    /// Module is not allowed in `ModuleStandalone`.
    SessionModeForbidden,
    /// Session already refused or ended.
    SessionEnded,
    /// `Pattern::First` safety code has not been confirmed yet.
    SafetyCodeUnconfirmed,
}

/// Outcome of the host processing an Open request.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum HostOpenOutcome {
    /// Detailed judgment requires approval; a Pending request was created.
    Pending { extension_id: u16 },
    /// Detailed judgment allowed the module immediately.
    Allowed { extension_id: u16 },
    /// Detailed refusal, including `peer_unsupported` for a compiled-out module.
    Refused {
        extension_id: Option<u16>,
        reason: DetailedRefusal,
    },
    /// Request was discarded without changing session state.
    Discarded(HostDiscardCause),
}

/// Disposition of non-Open module traffic at the host.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum HostRequestDisposition {
    /// Traffic for the allowed module after Allow.
    Allowed,
    /// Traffic discarded at this phase.
    Discarded(HostDiscardCause),
}

/// Error returned by host session transitions.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum HostStandaloneError {
    /// Method called in a phase where it is not valid.
    InvalidPhase,
    /// Host-wide intermediate-state limit (4) reached.
    HostLimitReached,
    /// Per-peer intermediate-state limit (2) reached.
    PeerLimitReached,
    /// `Pattern::First` safety code has not been confirmed yet.
    SafetyCodeUnconfirmed,
}

impl From<IntermediateLimitError> for HostStandaloneError {
    fn from(error: IntermediateLimitError) -> Self {
        match error {
            IntermediateLimitError::HostLimitReached => HostStandaloneError::HostLimitReached,
            IntermediateLimitError::PeerLimitReached => HostStandaloneError::PeerLimitReached,
        }
    }
}

impl std::fmt::Display for HostStandaloneError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            HostStandaloneError::InvalidPhase => f.write_str("invalid standalone host phase"),
            HostStandaloneError::HostLimitReached => {
                f.write_str("host intermediate-state limit reached")
            }
            HostStandaloneError::PeerLimitReached => {
                f.write_str("peer intermediate-state limit reached")
            }
            HostStandaloneError::SafetyCodeUnconfirmed => {
                f.write_str("First safety code is not confirmed")
            }
        }
    }
}

impl std::error::Error for HostStandaloneError {}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct HostPendingOpen {
    extension_id: u16,
    created_at_ms: u64,
    origin_ms: u64,
}

/// Host-side `ModuleStandalone` negotiation state machine.
///
/// Intermediate-state entry happens at Confirm; the 60-second timeout counts
/// from that entry and is not extended when a later Open creates Pending.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HostStandaloneSession {
    peer: [u8; 32],
    session_id: u64,
    declared: Vec<DeclaredStandaloneModule>,
    host_advertisement: Advertisement,
    capabilities_bytes: Vec<u8>,
    sender: CapabilitySender,
    phase: HostStandalonePhase,
    intermediate_entered_at_ms: Option<u64>,
    advertisement_sent_at_ms: Option<u64>,
    holds_intermediate_slot: bool,
    pending: Option<HostPendingOpen>,
    allowed_extension: Option<u16>,
    refusal: Option<DetailedRefusal>,
}

impl HostStandaloneSession {
    /// Creates a host standalone session for `peer`/`session_id` with the
    /// handshake `pattern`, declared modules and host capability
    /// advertisement (normally [`advertised_standalone_modules`] for `Host`).
    pub fn new(
        peer: [u8; 32],
        session_id: u64,
        pattern: Pattern,
        declared: Vec<DeclaredStandaloneModule>,
        host_advertisement: Advertisement,
    ) -> Result<Self, AdvertisementError> {
        let capabilities_bytes = host_advertisement.encode()?;
        Ok(Self {
            peer,
            session_id,
            declared,
            host_advertisement,
            capabilities_bytes,
            sender: CapabilitySender::new(AdvertiseRole::Host, pattern),
            phase: HostStandalonePhase::BeforeConfirm,
            intermediate_entered_at_ms: None,
            advertisement_sent_at_ms: None,
            holds_intermediate_slot: false,
            pending: None,
            allowed_extension: None,
            refusal: None,
        })
    }

    /// Convenience constructor building the host advertisement from the
    /// declared modules.
    pub fn synthetic(
        peer: [u8; 32],
        session_id: u64,
        pattern: Pattern,
        declared: Vec<DeclaredStandaloneModule>,
    ) -> Result<Self, AdvertisementError> {
        let host_advertisement = advertised_standalone_modules(AdvertiseRole::Host, &declared);
        Self::new(peer, session_id, pattern, declared, host_advertisement)
    }

    /// Peer public key used for the per-peer intermediate-state cap.
    pub const fn peer(&self) -> [u8; 32] {
        self.peer
    }

    /// Session id used for host-wide intermediate-state admission.
    pub const fn session_id(&self) -> u64 {
        self.session_id
    }

    /// Whether this session currently holds an intermediate-state slot.
    pub const fn holds_intermediate_slot(&self) -> bool {
        self.holds_intermediate_slot
    }

    /// Marks the `Pattern::First` safety code as confirmed for this session.
    pub fn confirm_safety_code(&mut self) {
        self.sender.confirm_safety_code();
    }

    /// Whether the `Pattern::First` safety-code gate is still closed.
    pub const fn safety_gate_closed(&self) -> bool {
        self.sender.safety_gate_closed()
    }

    /// Whether this side may use a peer capability advertisement as a
    /// decision basis (always true for Known/Pairing, gated in First).
    pub const fn may_use_peer_advertisement(&self) -> bool {
        self.sender.may_use_peer_advertisement()
    }

    /// Whether this side may send module data (always true for Known/Pairing,
    /// gated in First).
    pub const fn may_send_module_data(&self) -> bool {
        self.sender.may_send_module_data()
    }

    /// Current host phase.
    pub const fn phase(&self) -> HostStandalonePhase {
        self.phase
    }

    /// Declared modules supplied to this session.
    pub fn declared_modules(&self) -> &[DeclaredStandaloneModule] {
        &self.declared
    }

    /// Host advertisement sent after Confirm.
    pub const fn host_advertisement(&self) -> &Advertisement {
        &self.host_advertisement
    }

    /// Intermediate-state entry instant (Confirm time).
    pub const fn intermediate_entered_at_ms(&self) -> Option<u64> {
        self.intermediate_entered_at_ms
    }

    /// When the generation-0 host advertisement was marked sent.
    pub const fn advertisement_sent_at_ms(&self) -> Option<u64> {
        self.advertisement_sent_at_ms
    }

    /// Pending creation instant, if a Pending request exists or existed.
    pub const fn pending_created_at_ms(&self) -> Option<u64> {
        match self.pending {
            Some(pending) => Some(pending.created_at_ms),
            None => None,
        }
    }

    /// Timeout origin for the 60-second standalone intermediate timeout.
    pub const fn pending_origin_ms(&self) -> Option<u64> {
        match self.pending {
            Some(pending) => Some(pending.origin_ms),
            None => None,
        }
    }

    /// Extension id of the allowed module.
    pub const fn allowed_extension(&self) -> Option<u16> {
        self.allowed_extension
    }

    /// Detailed refusal recorded at session end, if any.
    pub const fn refusal(&self) -> Option<DetailedRefusal> {
        self.refusal
    }

    /// Whether this session currently occupies an intermediate-state slot.
    pub const fn is_intermediate(&self) -> bool {
        matches!(
            self.phase,
            HostStandalonePhase::AwaitingAdvertisement
                | HostStandalonePhase::Intermediate
                | HostStandalonePhase::Pending
        )
    }

    /// Automatic fallback (for example to Desktop) is never selected.
    pub const fn fallback_mode(&self) -> Option<SessionMode> {
        None
    }

    /// Coarse verdict for this host's declared modules.
    pub fn coarse_decision(
        &self,
        version_compatible: bool,
        pairing_satisfied: bool,
    ) -> HostCoarseDecision {
        host_standalone_coarse(version_compatible, pairing_satisfied, &self.declared)
    }

    /// Controller's Confirm arrived. Enters intermediate state and returns the
    /// generation-0 `CapabilityUpdate` that must be sent before Pending
    /// creation.
    pub fn confirm(
        &mut self,
        limits: &mut IntermediateStateLimits,
        now_ms: u64,
    ) -> Result<CapabilityUpdate, HostStandaloneError> {
        if self.phase != HostStandalonePhase::BeforeConfirm {
            return Err(HostStandaloneError::InvalidPhase);
        }
        if !self.sender.may_send_capability_update() {
            return Err(HostStandaloneError::SafetyCodeUnconfirmed);
        }
        limits.try_enter(self.peer, self.session_id)?;
        self.holds_intermediate_slot = true;
        self.phase = HostStandalonePhase::AwaitingAdvertisement;
        self.intermediate_entered_at_ms = Some(now_ms);
        Ok(CapabilityUpdate {
            capability_generation: 0,
            capabilities: self.capabilities_bytes.clone(),
        })
    }

    /// Marks the generation-0 advertisement as sent; only now may a declared
    /// module Open arrive.
    pub fn mark_initial_advertisement_sent(
        &mut self,
        now_ms: u64,
    ) -> Result<(), HostStandaloneError> {
        if self.phase != HostStandalonePhase::AwaitingAdvertisement {
            return Err(HostStandaloneError::InvalidPhase);
        }
        self.advertisement_sent_at_ms = Some(now_ms);
        self.phase = HostStandalonePhase::Intermediate;
        Ok(())
    }

    /// Next capability update after the generation-0 advertisement (first
    /// update generation is 1).
    pub fn next_capability_update(
        &mut self,
        capabilities: Vec<u8>,
    ) -> Result<CapabilityUpdate, UpdateError> {
        self.sender.next_update(capabilities)
    }

    /// Processes the single declared module envelope Open allowed in the
    /// intermediate state.
    pub fn open_declared_module(
        &mut self,
        limits: &mut IntermediateStateLimits,
        extension_id: u16,
        judgment: DetailedJudgment,
        now_ms: u64,
    ) -> HostOpenOutcome {
        if let Some(outcome) = self.expire_if_due(limits, now_ms) {
            return outcome;
        }
        match self.phase {
            HostStandalonePhase::BeforeConfirm => {
                HostOpenOutcome::Discarded(HostDiscardCause::BeforeConfirm)
            }
            HostStandalonePhase::AwaitingAdvertisement => {
                HostOpenOutcome::Discarded(HostDiscardCause::BeforeAdvertisement)
            }
            HostStandalonePhase::Intermediate => {
                if !self.sender.may_use_peer_advertisement() {
                    return HostOpenOutcome::Discarded(HostDiscardCause::SafetyCodeUnconfirmed);
                }
                let Some(module) = self
                    .declared
                    .iter()
                    .find(|module| module.extension_id == extension_id)
                    .cloned()
                else {
                    return self.refuse(
                        limits,
                        Some(extension_id),
                        DetailedRefusal::PeerUnsupported,
                    );
                };
                if !module.host_available() {
                    return self.refuse(
                        limits,
                        Some(extension_id),
                        DetailedRefusal::PeerUnsupported,
                    );
                }
                if let Some(reason) = judgment.evaluate() {
                    return self.refuse(limits, Some(extension_id), reason);
                }
                if judgment.approval == ApprovalDecision::Required {
                    if self.advertisement_sent_at_ms.is_none() {
                        return HostOpenOutcome::Discarded(HostDiscardCause::BeforeAdvertisement);
                    }
                    let origin_ms = self.intermediate_entered_at_ms.unwrap_or(now_ms);
                    self.pending = Some(HostPendingOpen {
                        extension_id,
                        created_at_ms: now_ms,
                        origin_ms,
                    });
                    self.phase = HostStandalonePhase::Pending;
                    HostOpenOutcome::Pending { extension_id }
                } else {
                    self.allowed_extension = Some(extension_id);
                    self.phase = HostStandalonePhase::Allowed;
                    self.release_slot(limits);
                    HostOpenOutcome::Allowed { extension_id }
                }
            }
            HostStandalonePhase::Pending => {
                HostOpenOutcome::Discarded(HostDiscardCause::BeforeAllow)
            }
            HostStandalonePhase::Allowed => {
                HostOpenOutcome::Discarded(HostDiscardCause::AlreadyAllowed)
            }
            HostStandalonePhase::Refused => {
                HostOpenOutcome::Discarded(HostDiscardCause::SessionEnded)
            }
        }
    }

    /// Resolves a Pending Open with approval.
    pub fn approve_pending(
        &mut self,
        limits: &mut IntermediateStateLimits,
        now_ms: u64,
    ) -> Result<HostOpenOutcome, HostStandaloneError> {
        if let Some(outcome) = self.expire_if_due(limits, now_ms) {
            return Ok(outcome);
        }
        if self.phase != HostStandalonePhase::Pending {
            return Err(HostStandaloneError::InvalidPhase);
        }
        let pending = self
            .pending
            .take()
            .ok_or(HostStandaloneError::InvalidPhase)?;
        self.allowed_extension = Some(pending.extension_id);
        self.phase = HostStandalonePhase::Allowed;
        self.release_slot(limits);
        Ok(HostOpenOutcome::Allowed {
            extension_id: pending.extension_id,
        })
    }

    /// Resolves a Pending Open with denial.
    pub fn deny_pending(
        &mut self,
        limits: &mut IntermediateStateLimits,
        now_ms: u64,
    ) -> Result<HostOpenOutcome, HostStandaloneError> {
        if let Some(outcome) = self.expire_if_due(limits, now_ms) {
            return Ok(outcome);
        }
        if self.phase != HostStandalonePhase::Pending {
            return Err(HostStandaloneError::InvalidPhase);
        }
        let pending = self
            .pending
            .take()
            .ok_or(HostStandaloneError::InvalidPhase)?;
        Ok(self.refuse(
            limits,
            Some(pending.extension_id),
            DetailedRefusal::ApprovalDenied,
        ))
    }

    /// Advances timers at `now_ms`.
    pub fn advance(
        &mut self,
        limits: &mut IntermediateStateLimits,
        now_ms: u64,
    ) -> Option<HostOpenOutcome> {
        self.expire_if_due(limits, now_ms)
    }

    /// Disposition of non-Open module traffic at the host.
    pub fn on_module_request(&self, extension_id: u16) -> HostRequestDisposition {
        match self.phase {
            HostStandalonePhase::BeforeConfirm => {
                HostRequestDisposition::Discarded(HostDiscardCause::BeforeConfirm)
            }
            HostStandalonePhase::AwaitingAdvertisement => {
                HostRequestDisposition::Discarded(HostDiscardCause::BeforeAdvertisement)
            }
            HostStandalonePhase::Intermediate | HostStandalonePhase::Pending => {
                HostRequestDisposition::Discarded(HostDiscardCause::BeforeAllow)
            }
            HostStandalonePhase::Allowed if !self.sender.may_send_module_data() => {
                HostRequestDisposition::Discarded(HostDiscardCause::SafetyCodeUnconfirmed)
            }
            HostStandalonePhase::Allowed if self.allowed_extension == Some(extension_id) => {
                HostRequestDisposition::Allowed
            }
            HostStandalonePhase::Allowed => {
                HostRequestDisposition::Discarded(HostDiscardCause::SessionModeForbidden)
            }
            HostStandalonePhase::Refused => {
                HostRequestDisposition::Discarded(HostDiscardCause::SessionEnded)
            }
        }
    }

    /// Timeout deadline counted from intermediate-state entry.
    pub const fn intermediate_deadline_ms(&self) -> Option<u64> {
        match self.intermediate_entered_at_ms {
            Some(entered) => Some(entered.saturating_add(STANDALONE_INTERMEDIATE_TIMEOUT_MS)),
            None => None,
        }
    }

    fn expire_if_due(
        &mut self,
        limits: &mut IntermediateStateLimits,
        now_ms: u64,
    ) -> Option<HostOpenOutcome> {
        if !self.is_intermediate() {
            return None;
        }
        let deadline = self.intermediate_deadline_ms()?;
        if now_ms < deadline {
            return None;
        }
        let extension_id = self
            .pending
            .map(|pending| pending.extension_id)
            .or(self.allowed_extension);
        self.pending = None;
        self.phase = HostStandalonePhase::Refused;
        self.refusal = Some(DetailedRefusal::ApprovalDenied);
        self.release_slot(limits);
        Some(HostOpenOutcome::Refused {
            extension_id,
            reason: DetailedRefusal::ApprovalDenied,
        })
    }

    fn refuse(
        &mut self,
        limits: &mut IntermediateStateLimits,
        extension_id: Option<u16>,
        reason: DetailedRefusal,
    ) -> HostOpenOutcome {
        self.pending = None;
        self.phase = HostStandalonePhase::Refused;
        self.refusal = Some(reason);
        self.release_slot(limits);
        HostOpenOutcome::Refused {
            extension_id,
            reason,
        }
    }

    fn release_slot(&mut self, limits: &mut IntermediateStateLimits) {
        if self.holds_intermediate_slot {
            limits.leave(self.peer, self.session_id);
            self.holds_intermediate_slot = false;
        }
    }
}

/// Controller-side phase of a standalone session.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ControllerStandalonePhase {
    /// Before the host verdict was processed.
    BeforeVerdict,
    /// Confirm was sent; waiting for the host's generation-0 advertisement.
    AwaitingHostAdvertisement,
    /// Generation-0 advertisement received; the single Open may be sent.
    AdvertisementReceived,
    /// The declared module Open was sent and awaits Allow/Refuse.
    Opening,
    /// The module was allowed.
    ModuleAllowed,
    /// Coarse refusal at the verdict stage.
    Refused(CoarseRefusal),
    /// Detailed refusal after Confirm.
    Terminated(DetailedRefusal),
}

/// Outcome of processing the coarse verdict on the controller.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ControllerVerdictOutcome {
    /// Coarse accept: send Confirm and wait for the host advertisement.
    SendConfirm,
    /// Coarse refusal: terminate without fallback.
    Refused(CoarseRefusal),
    /// Verdict shape is invalid for a coarse standalone response.
    InvalidVerdict,
}

/// Outcome of applying a host `CapabilityUpdate`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ControllerAdvertisementOutcome {
    /// Initial generation-0 advertisement accepted.
    InitialApplied {
        /// Accepted generation (always 0).
        generation: u32,
        /// Decoded host advertisement.
        advertisement: Advertisement,
    },
    /// Later update applied to the generation tracker.
    UpdateApplied(UpdateOutcome),
    /// The first post-Confirm advertisement must be generation 0.
    InvalidInitialGeneration {
        /// Received generation.
        received: u32,
    },
    /// Advertisement invalid/over budget: all modules are `peer_unsupported`.
    InvalidAdvertisement(AdvertisementError),
    /// Ten seconds elapsed after Confirm without an advertisement.
    TimedOut,
    /// `Pattern::First` safety code has not been confirmed yet.
    SafetyCodeUnconfirmed,
    /// Update arrived in a phase where none is expected, or was a duplicate.
    Unexpected,
}

/// Controller timer tick result.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ControllerTick {
    /// Not waiting for the host advertisement.
    Idle,
    /// Still inside the ten-second advertisement window.
    Waiting,
    /// Advertisement window elapsed; session terminated with `peer_unsupported`.
    TimedOut,
}

/// Single declared module Open request produced by the controller.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct OpenRequest {
    /// Module extension id to open.
    pub extension_id: u16,
}

/// Why the controller may not send a module Open now.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ControllerOpenError {
    /// Host advertisement has not arrived yet.
    BeforeHostAdvertisement,
    /// Ten-second advertisement timeout elapsed.
    TimedOut,
    /// The single intermediate-state Open was already sent.
    AlreadyOpenRequested,
    /// Extension id is not a declared standalone module.
    ModuleNotDeclared,
    /// Module is not compiled/platform supported in the controller build.
    ModuleNotIncluded,
    /// Session already refused or terminated.
    Terminated,
    /// The host Open outcome arrived outside the Opening phase.
    NotOpening,
    /// `Pattern::First` safety code has not been confirmed yet.
    SafetyCodeUnconfirmed,
}

/// Result of the host response to the controller Open.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ControllerOpenOutcome {
    /// Host allowed the module.
    Accepted,
    /// Host refused the module with a detailed reason.
    Refused(DetailedRefusal),
}

/// Controller-side `ModuleStandalone` negotiation state machine.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ControllerStandaloneSession {
    own_advertisement: Advertisement,
    declared: Vec<DeclaredStandaloneModule>,
    sender: CapabilitySender,
    phase: ControllerStandalonePhase,
    confirmed_at_ms: Option<u64>,
    advertisement_deadline_ms: Option<u64>,
    host_advertisement: Option<Advertisement>,
    tracker: Option<AdvertisementTracker>,
    opened_extension: Option<u16>,
    terminal_reason: Option<DetailedRefusal>,
}

impl ControllerStandaloneSession {
    /// Creates a controller session for the handshake `pattern` with its own
    /// capability advertisement and declared modules.
    pub fn new(
        pattern: Pattern,
        own_advertisement: Advertisement,
        declared: Vec<DeclaredStandaloneModule>,
    ) -> Result<Self, AdvertisementError> {
        own_advertisement.encode()?;
        Ok(Self {
            own_advertisement,
            declared,
            sender: CapabilitySender::new(AdvertiseRole::Controller, pattern),
            phase: ControllerStandalonePhase::BeforeVerdict,
            confirmed_at_ms: None,
            advertisement_deadline_ms: None,
            host_advertisement: None,
            tracker: None,
            opened_extension: None,
            terminal_reason: None,
        })
    }

    /// Convenience constructor building the controller advertisement from the
    /// declared modules.
    pub fn synthetic(
        pattern: Pattern,
        declared: Vec<DeclaredStandaloneModule>,
    ) -> Result<Self, AdvertisementError> {
        let own_advertisement = advertised_standalone_modules(AdvertiseRole::Controller, &declared);
        Self::new(pattern, own_advertisement, declared)
    }

    /// Marks the `Pattern::First` safety code as confirmed for this session.
    pub fn confirm_safety_code(&mut self) {
        self.sender.confirm_safety_code();
    }

    /// Whether the `Pattern::First` safety-code gate is still closed.
    pub const fn safety_gate_closed(&self) -> bool {
        self.sender.safety_gate_closed()
    }

    /// Whether this side may use the host capability advertisement as a
    /// decision basis (always true for Known/Pairing, gated in First).
    pub const fn may_use_peer_advertisement(&self) -> bool {
        self.sender.may_use_peer_advertisement()
    }

    /// Whether this side may send module data (always true for Known/Pairing,
    /// gated in First).
    pub const fn may_send_module_data(&self) -> bool {
        self.sender.may_send_module_data()
    }

    /// Current controller phase.
    pub const fn phase(&self) -> ControllerStandalonePhase {
        self.phase
    }

    /// Own capability advertisement sent in the intro.
    pub const fn own_advertisement(&self) -> &Advertisement {
        &self.own_advertisement
    }

    /// Writes the standalone mode and controller capability advertisement
    /// into the handshake intro.
    pub fn apply_intro(&self, intro: &mut ControllerIntro) -> Result<(), AdvertisementError> {
        intro.mode = SessionMode::ModuleStandalone;
        intro.set_capability_advertisement(&self.own_advertisement)
    }

    /// Confirm send instant.
    pub const fn confirmed_at_ms(&self) -> Option<u64> {
        self.confirmed_at_ms
    }

    /// Deadline for the host's generation-0 advertisement.
    pub const fn advertisement_deadline_ms(&self) -> Option<u64> {
        self.advertisement_deadline_ms
    }

    /// Retained host advertisement.
    pub const fn host_advertisement(&self) -> Option<&Advertisement> {
        self.host_advertisement.as_ref()
    }

    /// Host advertisement generation tracked after updates.
    pub fn host_generation(&self) -> Option<u32> {
        self.tracker.as_ref().map(AdvertisementTracker::generation)
    }

    /// Extension id of the single Open sent in this standalone session.
    pub const fn opened_extension(&self) -> Option<u16> {
        self.opened_extension
    }

    /// Detailed terminal reason, if any.
    pub const fn terminal_reason(&self) -> Option<DetailedRefusal> {
        self.terminal_reason
    }

    /// Module traffic may start only after the host allowed the module and
    /// the First safety-code gate is open.
    pub const fn may_send_module_traffic(&self) -> bool {
        matches!(self.phase, ControllerStandalonePhase::ModuleAllowed)
            && self.sender.may_send_module_data()
    }

    /// Automatic fallback (for example to Desktop) is never selected.
    pub const fn fallback_mode(&self) -> Option<SessionMode> {
        None
    }

    /// Processes the host's coarse verdict.
    pub fn on_verdict(&mut self, verdict: &HostVerdict, now_ms: u64) -> ControllerVerdictOutcome {
        if self.phase != ControllerStandalonePhase::BeforeVerdict {
            return ControllerVerdictOutcome::InvalidVerdict;
        }
        if let Some(refusal) = verdict.refused {
            // A coarse refusal verdict carries neither a selected session
            // version nor capability advertisement.
            if verdict.capabilities.is_some() || verdict.selected_session_version.is_some() {
                return ControllerVerdictOutcome::InvalidVerdict;
            }
            let cause = match refusal {
                Refusal::Incompatible => CoarseRefusal::Incompatible,
                Refusal::PairingRequired => CoarseRefusal::PairingRequired,
                Refusal::ModuleStandaloneUnavailable => CoarseRefusal::ModuleStandaloneUnavailable,
                _ => return ControllerVerdictOutcome::InvalidVerdict,
            };
            self.phase = ControllerStandalonePhase::Refused(cause);
            return ControllerVerdictOutcome::Refused(cause);
        }
        // Blind negotiation: the coarse accept verdict carries no capability
        // advertisement; the host sends generation 0 after Confirm.
        if verdict.capabilities.is_some() {
            return ControllerVerdictOutcome::InvalidVerdict;
        }
        self.phase = ControllerStandalonePhase::AwaitingHostAdvertisement;
        self.confirmed_at_ms = Some(now_ms);
        self.advertisement_deadline_ms = Some(now_ms.saturating_add(HOST_ADVERTISEMENT_TIMEOUT_MS));
        ControllerVerdictOutcome::SendConfirm
    }

    /// Processes a host `CapabilityUpdate`.
    pub fn on_host_capability_update(
        &mut self,
        update: &CapabilityUpdate,
        now_ms: u64,
    ) -> ControllerAdvertisementOutcome {
        match self.phase {
            ControllerStandalonePhase::AwaitingHostAdvertisement => {
                if now_ms >= self.advertisement_deadline_ms.unwrap_or(u64::MAX) {
                    self.terminate(DetailedRefusal::PeerUnsupported);
                    return ControllerAdvertisementOutcome::TimedOut;
                }
                if !self.sender.may_use_peer_advertisement() {
                    return ControllerAdvertisementOutcome::SafetyCodeUnconfirmed;
                }
                if update.capability_generation != 0 {
                    self.terminate(DetailedRefusal::PeerUnsupported);
                    return ControllerAdvertisementOutcome::InvalidInitialGeneration {
                        received: update.capability_generation,
                    };
                }
                match decode_host_advertisement(&update.capabilities) {
                    Ok(advertisement) => {
                        self.tracker = Some(AdvertisementTracker::new(
                            AdvertiseRole::Host,
                            advertisement.clone(),
                        ));
                        self.host_advertisement = Some(advertisement.clone());
                        self.phase = ControllerStandalonePhase::AdvertisementReceived;
                        ControllerAdvertisementOutcome::InitialApplied {
                            generation: 0,
                            advertisement,
                        }
                    }
                    Err(error) => {
                        self.terminate(DetailedRefusal::PeerUnsupported);
                        ControllerAdvertisementOutcome::InvalidAdvertisement(error)
                    }
                }
            }
            ControllerStandalonePhase::AdvertisementReceived
            | ControllerStandalonePhase::Opening
            | ControllerStandalonePhase::ModuleAllowed => {
                if !self.sender.may_use_peer_advertisement() {
                    return ControllerAdvertisementOutcome::SafetyCodeUnconfirmed;
                }
                let Some(tracker) = self.tracker.as_mut() else {
                    return ControllerAdvertisementOutcome::Unexpected;
                };
                ControllerAdvertisementOutcome::UpdateApplied(tracker.apply_update(update))
            }
            _ => ControllerAdvertisementOutcome::Unexpected,
        }
    }

    /// Advances the ten-second post-Confirm advertisement timer.
    pub fn tick(&mut self, now_ms: u64) -> ControllerTick {
        match self.phase {
            ControllerStandalonePhase::AwaitingHostAdvertisement => {
                if now_ms >= self.advertisement_deadline_ms.unwrap_or(u64::MAX) {
                    self.terminate(DetailedRefusal::PeerUnsupported);
                    ControllerTick::TimedOut
                } else {
                    ControllerTick::Waiting
                }
            }
            _ => ControllerTick::Idle,
        }
    }

    /// Produces the single declared module Open allowed after the host
    /// advertisement and before Allow.
    pub fn open_declared_module(
        &mut self,
        extension_id: u16,
        now_ms: u64,
    ) -> Result<OpenRequest, ControllerOpenError> {
        if !self.sender.may_send_module_data() {
            return Err(ControllerOpenError::SafetyCodeUnconfirmed);
        }
        match self.phase {
            ControllerStandalonePhase::BeforeVerdict => {
                Err(ControllerOpenError::BeforeHostAdvertisement)
            }
            ControllerStandalonePhase::AwaitingHostAdvertisement => {
                if now_ms >= self.advertisement_deadline_ms.unwrap_or(u64::MAX) {
                    self.terminate(DetailedRefusal::PeerUnsupported);
                    Err(ControllerOpenError::TimedOut)
                } else {
                    Err(ControllerOpenError::BeforeHostAdvertisement)
                }
            }
            ControllerStandalonePhase::AdvertisementReceived => {
                let Some(module) = self
                    .declared
                    .iter()
                    .find(|module| module.extension_id == extension_id)
                else {
                    return Err(ControllerOpenError::ModuleNotDeclared);
                };
                if !module.controller_available() {
                    return Err(ControllerOpenError::ModuleNotIncluded);
                }
                self.opened_extension = Some(extension_id);
                self.phase = ControllerStandalonePhase::Opening;
                Ok(OpenRequest { extension_id })
            }
            ControllerStandalonePhase::Opening => Err(ControllerOpenError::AlreadyOpenRequested),
            ControllerStandalonePhase::ModuleAllowed => {
                Err(ControllerOpenError::AlreadyOpenRequested)
            }
            ControllerStandalonePhase::Refused(_) | ControllerStandalonePhase::Terminated(_) => {
                Err(ControllerOpenError::Terminated)
            }
        }
    }

    /// Applies the host's envelope Open outcome. Only valid while Opening;
    /// outcomes arriving in every other phase are ignored with an error and
    /// leave the phase unchanged.
    pub fn on_open_outcome(
        &mut self,
        outcome: ControllerOpenOutcome,
    ) -> Result<(), ControllerOpenError> {
        if self.phase != ControllerStandalonePhase::Opening {
            return Err(ControllerOpenError::NotOpening);
        }
        match outcome {
            ControllerOpenOutcome::Accepted => {
                self.phase = ControllerStandalonePhase::ModuleAllowed;
            }
            ControllerOpenOutcome::Refused(reason) => {
                self.terminate(reason);
            }
        }
        Ok(())
    }

    fn terminate(&mut self, reason: DetailedRefusal) {
        self.phase = ControllerStandalonePhase::Terminated(reason);
        self.terminal_reason = Some(reason);
    }
}
