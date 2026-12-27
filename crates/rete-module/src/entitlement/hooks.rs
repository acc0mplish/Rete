//! `OnEntitlementExpire` lifecycle hook dispatch for the M4 product checker.
//!
//! PRD-1 assigns `lifecycle_hooks` `OnEntitlementExpire` to the M4 product
//! checker. This module maps an offline entitlement verdict and the
//! `lifecycle_hooks` declared by module manifests to hook invocations.
//!
//! Dispatch is pure and side-effect free:
//!
//! * only an [`EntitlementVerdict::Expired`] verdict emits
//!   [`LifecycleHook::OnEntitlementExpire`] invocations; valid and absent
//!   verdicts emit none;
//! * every module manifest declaring the hook receives exactly one invocation,
//!   in manifest order;
//! * the returned [`EntitlementEffect`] is the frozen M4 side effect: a
//!   rejected entitlement only selects the default theme and never cuts the
//!   session, the connection or other modules.
//!
//! The current seed `ui.branding` manifest declares no lifecycle hooks, so
//! dispatching over the frozen seed manifests emits no invocations until a
//! manifest declares `OnEntitlementExpire` (M4 runtime wiring, decision D7).
//! Callers own transition detection and must invoke this mapping when the
//! verdict becomes expired; a plain verdict does not carry the previous
//! state.

use crate::decision::{EntitlementEffect, entitlement_effect};
use crate::manifest::{LifecycleHook, ModuleId, ModuleManifest};

use super::token::EntitlementVerdict;

/// One lifecycle hook invocation emitted by the product checker.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct HookInvocation {
    /// Module whose manifest declared the hook.
    pub module: ModuleId,
    /// Hook to invoke.
    pub hook: LifecycleHook,
}

/// Result of mapping an entitlement verdict to lifecycle hook invocations.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct EntitlementHookDispatch {
    /// Invocations in manifest declaration order.
    pub invocations: Vec<HookInvocation>,
    /// Frozen `ui.branding` side effects; never cuts sessions or connections.
    pub effect: EntitlementEffect,
}

impl EntitlementHookDispatch {
    /// Returns `true` when no module declared `OnEntitlementExpire`.
    pub fn is_empty(&self) -> bool {
        self.invocations.is_empty()
    }
}

/// Maps an entitlement verdict and module manifests to hook invocations.
///
/// An expired verdict invokes `OnEntitlementExpire` once for every manifest
/// whose `lifecycle_hooks` contains it. Valid and absent verdicts emit no
/// invocations. The returned effect always has `cuts_session`,
/// `cuts_connection` and `cuts_other_modules` set to `false` (PRD-3 section
/// 10, `decision::entitlement_effect`).
pub fn dispatch_entitlement_expire(
    verdict: &EntitlementVerdict,
    manifests: &[ModuleManifest],
) -> EntitlementHookDispatch {
    let effect = entitlement_effect(verdict.state());
    let mut invocations = Vec::new();
    if matches!(verdict, EntitlementVerdict::Expired(_)) {
        for manifest in manifests {
            if manifest
                .lifecycle_hooks
                .contains(&LifecycleHook::OnEntitlementExpire)
            {
                invocations.push(HookInvocation {
                    module: manifest.id.clone(),
                    hook: LifecycleHook::OnEntitlementExpire,
                });
            }
        }
    }
    EntitlementHookDispatch {
        invocations,
        effect,
    }
}
