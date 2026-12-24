//! Session mode gate and enforcement interface (PRD-2 section 8 matrix, N7).
//!
//! The gate is pure judgment. The M1 session path must call
//! [`SessionModeEnforcement::admit`] before opening a session and
//! [`SessionModeEnforcement::check_module`] before opening a module
//! subsession. Actual session path execution is M1; M0 freezes the judgment
//! interface and its tests.

use crate::manifest::{ModuleId, ModuleKind, ModuleManifest, Role, SessionMode};
use crate::reason::ReasonCode;

/// Host support for session modes that are not universally available.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct ModeSupport {
    /// Remote terminal feature is enabled on this host.
    pub terminal: bool,
    /// Application (single window) capture is supported on this host.
    pub application: bool,
    /// Extension display capture is supported on this host.
    pub extension: bool,
    /// Host permits device-action sessions (pairing and policy are checked
    /// separately by the handshake and host policy).
    pub device_action: bool,
}

impl ModeSupport {
    /// Returns support for every mode.
    pub const fn all() -> Self {
        Self {
            terminal: true,
            application: true,
            extension: true,
            device_action: true,
        }
    }
}

impl Default for ModeSupport {
    fn default() -> Self {
        Self::all()
    }
}

/// Handshake-time session admission request.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct SessionAdmissionInput {
    /// Mode requested by the controller.
    pub requested_mode: SessionMode,
    /// Host local view-only lock.
    pub host_view_only: bool,
    /// Which host modes are available.
    pub support: ModeSupport,
}

impl SessionAdmissionInput {
    /// Returns an unlocked Desktop request with all modes supported.
    pub const fn desktop() -> Self {
        Self {
            requested_mode: SessionMode::Desktop,
            host_view_only: false,
            support: ModeSupport::all(),
        }
    }
}

impl Default for SessionAdmissionInput {
    fn default() -> Self {
        Self::desktop()
    }
}

/// Why a session admission request was refused.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum SessionRefusal {
    /// Host view-only lock forbids this non-desktop mode.
    ViewOnlyLocked,
    /// Host terminal feature is disabled or locked.
    TerminalUnavailable,
    /// Host application capture is unsupported or locked.
    ApplicationUnavailable,
    /// Host extension capture is unsupported or locked.
    ExtensionUnavailable,
    /// Host device-action mode is disabled.
    DeviceActionUnavailable,
}

/// Result of session admission.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum SessionAdmission {
    /// Session may open in `effective_mode`. A locked Desktop request is
    /// downgraded to ViewOnly.
    Open {
        /// Mode the session must run in after downgrade.
        effective_mode: SessionMode,
        /// Original mode when the gate downgraded it; otherwise `None`.
        downgraded_from: Option<SessionMode>,
    },
    /// Session must not open.
    Refused(SessionRefusal),
}

impl SessionAdmission {
    /// Returns the effective mode when the session is admitted.
    pub const fn effective_mode(&self) -> Option<SessionMode> {
        match self {
            SessionAdmission::Open { effective_mode, .. } => Some(*effective_mode),
            SessionAdmission::Refused(_) => None,
        }
    }

    /// Returns `true` when the session may open.
    pub const fn is_open(&self) -> bool {
        matches!(self, SessionAdmission::Open { .. })
    }
}

/// Returns whether `manifest` is subject to the session mode gate.
///
/// PRD-1 section 7 limits the gate to Optional modules that declare a Host or
/// Controller role. Core, Shared, Platform and Server kinds and Local- or
/// Agent-only modules are not session-mode gated; their empty `session_modes`
/// list does not mean Desktop-only.
pub fn module_is_session_gated(manifest: &ModuleManifest) -> bool {
    manifest.kind == ModuleKind::Optional
        && (manifest.roles.contains(&Role::Host) || manifest.roles.contains(&Role::Controller))
}

/// Per-module mode gate input.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ModuleModeInput<'a> {
    /// Module requesting to open.
    pub module: &'a ModuleId,
    /// Manifest `session_modes` declaration. For gated modules an empty list
    /// means Desktop only.
    pub declared_modes: &'a [SessionMode],
    /// Whether the session mode gate applies to this module.
    pub gated: bool,
    /// Effective session mode after admission and any view-only downgrade.
    pub effective_mode: SessionMode,
    /// Optional policy narrowing. Policy can only remove modes from the
    /// declared set; it can never open an undeclared mode.
    pub policy_narrowing: Option<&'a [SessionMode]>,
}

impl<'a> ModuleModeInput<'a> {
    /// Builds module mode gate input from a manifest.
    pub fn from_manifest(
        manifest: &'a ModuleManifest,
        effective_mode: SessionMode,
        policy_narrowing: Option<&'a [SessionMode]>,
    ) -> Self {
        Self {
            module: &manifest.id,
            declared_modes: &manifest.session_modes,
            gated: module_is_session_gated(manifest),
            effective_mode,
            policy_narrowing,
        }
    }
}

/// Per-module session mode judgment.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum ModuleModeDecision {
    /// Module may open in the effective session mode.
    Allow,
    /// Module is forbidden in the effective session mode.
    Deny {
        /// Closed-set reason code, always `session_mode_forbidden`.
        reason: ReasonCode,
    },
}

impl ModuleModeDecision {
    /// Returns `true` for [`ModuleModeDecision::Allow`].
    pub const fn is_allowed(self) -> bool {
        matches!(self, ModuleModeDecision::Allow)
    }
}

/// Enforcement interface consumed by the M1 session path.
///
/// M0 provides the pure [`PureSessionModeGate`] implementation and tests.
/// The M1 session path remains responsible for refusing the handshake,
/// downgrading Desktop to ViewOnly, terminating running subsessions and
/// recording audit for enforcement events.
pub trait SessionModeEnforcement {
    /// Decides whether a session may open and in which effective mode.
    fn admit(&self, input: &SessionAdmissionInput) -> SessionAdmission;

    /// Decides whether a module may open in the effective session mode.
    fn check_module(&self, input: &ModuleModeInput<'_>) -> ModuleModeDecision;
}

/// Pure session mode gate: view-only downgrade, N7 Desktop terminal ban,
/// declared-mode check and policy narrowing.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub struct PureSessionModeGate;

impl SessionModeEnforcement for PureSessionModeGate {
    fn admit(&self, input: &SessionAdmissionInput) -> SessionAdmission {
        let mode = input.requested_mode;
        if input.host_view_only {
            return match mode {
                SessionMode::Desktop => SessionAdmission::Open {
                    effective_mode: SessionMode::ViewOnly,
                    downgraded_from: Some(SessionMode::Desktop),
                },
                SessionMode::ViewOnly => SessionAdmission::Open {
                    effective_mode: SessionMode::ViewOnly,
                    downgraded_from: None,
                },
                SessionMode::Terminal => {
                    SessionAdmission::Refused(SessionRefusal::TerminalUnavailable)
                }
                SessionMode::Application => {
                    SessionAdmission::Refused(SessionRefusal::ApplicationUnavailable)
                }
                SessionMode::Extension => {
                    SessionAdmission::Refused(SessionRefusal::ExtensionUnavailable)
                }
                SessionMode::DeviceAction | SessionMode::ModuleStandalone => {
                    SessionAdmission::Refused(SessionRefusal::ViewOnlyLocked)
                }
            };
        }
        let refusal = match mode {
            SessionMode::Terminal if !input.support.terminal => {
                Some(SessionRefusal::TerminalUnavailable)
            }
            SessionMode::Application if !input.support.application => {
                Some(SessionRefusal::ApplicationUnavailable)
            }
            SessionMode::Extension if !input.support.extension => {
                Some(SessionRefusal::ExtensionUnavailable)
            }
            SessionMode::DeviceAction if !input.support.device_action => {
                Some(SessionRefusal::DeviceActionUnavailable)
            }
            _ => None,
        };
        match refusal {
            Some(refusal) => SessionAdmission::Refused(refusal),
            None => SessionAdmission::Open {
                effective_mode: mode,
                downgraded_from: None,
            },
        }
    }

    fn check_module(&self, input: &ModuleModeInput<'_>) -> ModuleModeDecision {
        if !declared_allows(input) {
            return ModuleModeDecision::Deny {
                reason: ReasonCode::SessionModeForbidden,
            };
        }
        // The session mode gate does not apply to non-gated modules, so
        // declared-mode policy narrowing does not apply to them either.
        if !input.gated {
            return ModuleModeDecision::Allow;
        }
        if let Some(narrowed) = input.policy_narrowing
            && !narrowed.contains(&input.effective_mode)
        {
            return ModuleModeDecision::Deny {
                reason: ReasonCode::SessionModeForbidden,
            };
        }
        ModuleModeDecision::Allow
    }
}

/// Checks the N7 Desktop terminal ban and the gated declared-mode rule.
fn declared_allows(input: &ModuleModeInput<'_>) -> bool {
    // N7: a terminal subsession inside a Desktop session is always forbidden,
    // even if a declaration or policy were to include Desktop.
    if input.module.as_str() == "terminal" && input.effective_mode == SessionMode::Desktop {
        return false;
    }
    // PRD-1 section 7: only Optional modules with Host or Controller roles
    // are session-mode gated. Non-gated modules allow every mode.
    if !input.gated {
        return true;
    }
    if input.effective_mode == SessionMode::ModuleStandalone {
        return input
            .declared_modes
            .contains(&SessionMode::ModuleStandalone);
    }
    if input.declared_modes.is_empty() {
        return input.effective_mode == SessionMode::Desktop;
    }
    input.declared_modes.contains(&input.effective_mode)
}

/// Session mode gate inputs carried by the assembly request.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SessionGateInput<'a> {
    /// Handshake admission request.
    pub admission: SessionAdmissionInput,
    /// Optional per-module policy narrowing of allowed modes.
    pub policy_narrowing: Option<&'a [SessionMode]>,
}

impl<'a> Default for SessionGateInput<'a> {
    fn default() -> Self {
        Self {
            admission: SessionAdmissionInput::desktop(),
            policy_narrowing: None,
        }
    }
}
