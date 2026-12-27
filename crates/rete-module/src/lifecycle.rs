//! M1 lifecycle hook dispatch (PRD-1 section 7 consumer table).
//!
//! PRD-1 assigns the M1 consumers of `lifecycle_hooks` to the module manager
//! and the policy engine: `OnEnable` and `OnDisable` for module runtime
//! enable/disable transitions, and `OnPolicyDeny` for policy denial. The M4
//! product checker owns `OnEntitlementExpire` separately in
//! [`crate::entitlement::hooks`].
//!
//! Dispatch is pure and side-effect free:
//!
//! * an event targets one module and maps to exactly one hook
//!   ([`LifecycleEventKind::hook`]);
//! * an invocation is emitted only when the targeted module's manifest
//!   declares that hook, and at most one invocation is emitted per event;
//! * other modules, including manifests that declare only unrelated hooks
//!   (such as `OnEntitlementExpire`), receive no invocation;
//! * the returned [`LifecycleEffect`] records the frozen no-cut guarantees:
//!   dispatching never cuts the core session, the connection or other
//!   modules. A local disable or policy denial may end only the affected
//!   module's active subsession, matching the existing snapshot-exception
//!   contract.
//!
//! Callers own transition detection and must invoke this mapping once per
//! state change. The M2-03 seed declarations cover the modules with real host
//! consumers (`terminal`, `session.view-only` and `display.privacy` declare
//! `OnEnable`/`OnDisable`/`OnPolicyDeny`; `usb.dock` and `system.power`
//! declare `OnEnable`/`OnDisable`). `ui.branding` declares only the M4
//! `OnEntitlementExpire` hook, which the M4 product checker dispatches.

use crate::manifest::{LifecycleHook, ModuleId, ModuleManifest};

/// Lifecycle event kind handled by the M1 module manager and policy engine.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum LifecycleEventKind {
    /// A module became enabled at runtime.
    Enable,
    /// A module was disabled at runtime.
    Disable,
    /// A module was denied by policy.
    PolicyDeny,
}

impl LifecycleEventKind {
    /// Returns the manifest hook that this event invokes.
    pub const fn hook(self) -> LifecycleHook {
        match self {
            LifecycleEventKind::Enable => LifecycleHook::OnEnable,
            LifecycleEventKind::Disable => LifecycleHook::OnDisable,
            LifecycleEventKind::PolicyDeny => LifecycleHook::OnPolicyDeny,
        }
    }
}

/// One M1 lifecycle event for a single module.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct LifecycleEvent {
    /// Module the event applies to.
    pub module: ModuleId,
    /// Event kind.
    pub kind: LifecycleEventKind,
}

impl LifecycleEvent {
    /// Creates a lifecycle event for `module`.
    pub fn new(module: impl Into<ModuleId>, kind: LifecycleEventKind) -> Self {
        Self {
            module: module.into(),
            kind,
        }
    }

    /// Creates a runtime enable event.
    pub fn enable(module: impl Into<ModuleId>) -> Self {
        Self::new(module, LifecycleEventKind::Enable)
    }

    /// Creates a runtime disable event.
    pub fn disable(module: impl Into<ModuleId>) -> Self {
        Self::new(module, LifecycleEventKind::Disable)
    }

    /// Creates a policy deny event.
    pub fn policy_deny(module: impl Into<ModuleId>) -> Self {
        Self::new(module, LifecycleEventKind::PolicyDeny)
    }
}

/// One lifecycle hook invocation emitted for an event.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct LifecycleHookInvocation {
    /// Module whose manifest declared the hook.
    pub module: ModuleId,
    /// Hook to invoke.
    pub hook: LifecycleHook,
}

/// Frozen side effects and no-cut guarantees of an M1 lifecycle event.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct LifecycleEffect {
    /// The affected module's active subsession may be terminated by the
    /// originating runtime disable or immediate policy deny.
    pub terminates_module_subsession: bool,
    /// The core session stays up.
    pub core_session_continues: bool,
    /// The connection stays up.
    pub connection_continues: bool,
    /// Other modules are untouched.
    pub other_modules_untouched: bool,
}

/// Returns the frozen side effects of `kind`.
///
/// Hook dispatch itself never cuts the core session, the connection or other
/// modules. Only the affected module's subsession follows the existing
/// snapshot-exception termination rule on runtime disable and immediate
/// policy deny.
pub const fn lifecycle_effect(kind: LifecycleEventKind) -> LifecycleEffect {
    let terminates_module_subsession = match kind {
        LifecycleEventKind::Enable => false,
        LifecycleEventKind::Disable | LifecycleEventKind::PolicyDeny => true,
    };
    LifecycleEffect {
        terminates_module_subsession,
        core_session_continues: true,
        connection_continues: true,
        other_modules_untouched: true,
    }
}

/// Result of mapping an M1 lifecycle event to hook invocations.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LifecycleHookDispatch {
    /// Invocations in manifest order; empty when the module does not declare
    /// the hook.
    pub invocations: Vec<LifecycleHookInvocation>,
    /// Frozen side effects and no-cut guarantees of the event.
    pub effect: LifecycleEffect,
}

impl LifecycleHookDispatch {
    /// Returns `true` when the targeted module declared no matching hook.
    pub fn is_empty(&self) -> bool {
        self.invocations.is_empty()
    }
}

/// Maps one M1 lifecycle event and module manifests to hook invocations.
///
/// Only a manifest whose module id equals `event.module` and whose
/// `lifecycle_hooks` contains `event.kind.hook()` receives an invocation. At
/// most one invocation is emitted for the event, even when manifests repeat
/// the same module id or hook. The effect always keeps the core session, the
/// connection and other modules intact.
pub fn dispatch_lifecycle_event(
    event: &LifecycleEvent,
    manifests: &[ModuleManifest],
) -> LifecycleHookDispatch {
    let hook = event.kind.hook();
    let mut invocations = Vec::new();
    for manifest in manifests {
        if manifest.id == event.module && manifest.lifecycle_hooks.contains(&hook) {
            invocations.push(LifecycleHookInvocation {
                module: manifest.id.clone(),
                hook,
            });
            break;
        }
    }
    LifecycleHookDispatch {
        invocations,
        effect: lifecycle_effect(event.kind),
    }
}
