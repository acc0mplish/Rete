//! Session mode gate and enforcement interface (PRD-2 section 8 matrix, N7).
//!
//! The gate is pure judgment. The M1 session path must call
//! [`SessionModeEnforcement::admit`] before opening a session and
//! [`SessionModeEnforcement::check_module`] before opening a module
//! subsession. Actual session path execution is M1; M0 freezes the judgment
//! interface and its tests.

use crate::manifest::{ModuleId, SessionMode};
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

/// Per-module mode gate input.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ModuleModeInput<'a> {
    /// Module requesting to open.
    pub module: &'a ModuleId,
    /// Manifest `session_modes` declaration. An empty list means Desktop only
    /// for gated modules.
    pub declared_modes: &'a [SessionMode],
    /// Effective session mode after admission and any view-only downgrade.
    pub effective_mode: SessionMode,
    /// Optional policy narrowing. Policy can only remove modes from the
    /// declared set; it can never open an undeclared mode.
    pub policy_narrowing: Option<&'a [SessionMode]>,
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
        if !declared_allows(input.module, input.declared_modes, input.effective_mode) {
            return ModuleModeDecision::Deny {
                reason: ReasonCode::SessionModeForbidden,
            };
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

/// Checks a manifest declaration and the N7 Desktop terminal ban.
fn declared_allows(module: &ModuleId, declared: &[SessionMode], mode: SessionMode) -> bool {
    // N7: a terminal subsession inside a Desktop session is always forbidden,
    // even if a declaration or policy were to include Desktop.
    if module.as_str() == "terminal" && mode == SessionMode::Desktop {
        return false;
    }
    if mode == SessionMode::ModuleStandalone {
        return declared.contains(&SessionMode::ModuleStandalone);
    }
    if declared.is_empty() {
        return mode == SessionMode::Desktop;
    }
    declared.contains(&mode)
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
