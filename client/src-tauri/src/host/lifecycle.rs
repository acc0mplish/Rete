//! M1 lifecycle hook host consumer (PRD-1 section 7 consumer table).
//!
//! The pure mapping from M1 lifecycle events to manifest hook invocations
//! lives in `rete_module::lifecycle`. This module owns the host consumer:
//! it holds the manifests whose `lifecycle_hooks` are read and delivers the
//! resulting invocations to a sink.
//!
//! Production uses the frozen seed manifests and a logging sink. The M2-03
//! seed declarations cover the modules with real host consumers: `terminal`,
//! `session.view-only` and `display.privacy` declare `OnEnable`, `OnDisable`
//! and `OnPolicyDeny`; `usb.dock` and `system.power` declare `OnEnable` and
//! `OnDisable`. `ui.branding` declares only the M4 `OnEntitlementExpire` hook,
//! owned by `crate::entitlement::EntitlementDispatcher`. Real HOST dispatches
//! emit invocations for the seeded M1 modules. Tests inject fixture manifests
//! derived from the seed corpus and a recording sink; the production corpus
//! tests observe the seeded declarations directly.
//!
//! M1 host runtime toggle mapping (INVENTORY section 6 config-key owners):
//!
//! * `remote_terminal` -> `terminal` (`host::terminal::set_allowed`);
//! * `host_view_only` -> `session.view-only` (`DesktopGate::set_view_only`);
//! * `privacy_mode` -> `display.privacy` (`host::virtual_display::settings`);
//! * `usb_keyboard_mouse` -> `usb.dock` (`host::set_usb_keyboard_mouse`);
//! * `prevent_sleep` -> `system.power` (`host::set_prevent_sleep`);
//! * policy denial -> `OnPolicyDeny` (`host::m1::HostM1::apply_policy_decision`).
//!
//! Hook delivery is an observer of the transition: the host state change and
//! its enforcement signal happen first, and a panicking sink is caught and
//! logged so hook dispatch can never abort module enable/disable or policy
//! denial. Dispatch never cuts the core session, the connection or other
//! modules.
//!
//! Sink isolation relies on unwinding: `catch_unwind` can only catch a panic
//! when the binary is built with `panic = "unwind"`. Both release profiles
//! (the repository root and `client/src-tauri` manifests) therefore keep
//! `panic = "unwind"`; a release build with `panic = "abort"` would terminate
//! the whole process on the first sink panic. The unwinding guarantee is
//! locked by `release_profiles_keep_unwind_for_sink_panic_isolation` below.

use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::{Arc, LazyLock};

use rete_module::lifecycle::{
    LifecycleEvent, LifecycleEventKind, LifecycleHookDispatch, LifecycleHookInvocation,
    dispatch_lifecycle_event,
};
use rete_module::manifest::seeds::seed_manifests;
use rete_module::manifest::{ModuleId, ModuleManifest};
use tracing::{info, warn};

/// Receives lifecycle hook invocations emitted for host transitions.
pub(crate) trait LifecycleHookSink: Send + Sync {
    /// Handles one hook invocation.
    fn invoked(&self, invocation: &LifecycleHookInvocation);
}

struct LogSink;

impl LifecycleHookSink for LogSink {
    fn invoked(&self, invocation: &LifecycleHookInvocation) {
        info!(
            module = invocation.module.as_str(),
            hook = ?invocation.hook,
            "lifecycle hook invoke"
        );
    }
}

/// Host-side dispatcher for M1 lifecycle hooks.
pub(crate) struct LifecycleDispatcher {
    manifests: Vec<ModuleManifest>,
    sink: Arc<dyn LifecycleHookSink>,
}

impl LifecycleDispatcher {
    /// Creates a dispatcher reading `manifests` and delivering invocations to
    /// `sink`.
    pub(crate) fn new(manifests: Vec<ModuleManifest>, sink: Arc<dyn LifecycleHookSink>) -> Self {
        Self { manifests, sink }
    }

    /// Production dispatcher: frozen seed manifests and a logging sink.
    ///
    /// `test-no-terminal` builds omit the full seed table because its
    /// terminal manifest action strings must stay out of the excluded build,
    /// so the production dispatcher has no invocations in that test build.
    pub(crate) fn default_host() -> Self {
        #[cfg(feature = "test-no-terminal")]
        let manifests = Vec::new();
        #[cfg(not(feature = "test-no-terminal"))]
        let manifests = seed_manifests();
        Self::new(manifests, Arc::new(LogSink))
    }

    /// Dispatches one M1 event for `module` and returns the pure result.
    ///
    /// A sink panic is caught and logged; it never escapes into the host
    /// transition that triggered the hook.
    pub(crate) fn dispatch(&self, kind: LifecycleEventKind, module: &str) -> LifecycleHookDispatch {
        let event = LifecycleEvent::new(module, kind);
        let dispatch = dispatch_lifecycle_event(&event, &self.manifests);
        for invocation in &dispatch.invocations {
            if catch_unwind(AssertUnwindSafe(|| self.sink.invoked(invocation))).is_err() {
                warn!(
                    module = invocation.module.as_str(),
                    hook = ?invocation.hook,
                    "lifecycle hook sink panicked; continuing"
                );
            }
        }
        dispatch
    }

    /// Dispatches a runtime enable event.
    pub(crate) fn dispatch_enable(&self, module: &str) -> LifecycleHookDispatch {
        self.dispatch(LifecycleEventKind::Enable, module)
    }

    /// Dispatches a runtime disable event.
    pub(crate) fn dispatch_disable(&self, module: &str) -> LifecycleHookDispatch {
        self.dispatch(LifecycleEventKind::Disable, module)
    }

    /// Dispatches a policy deny event.
    pub(crate) fn dispatch_policy_deny(&self, module: &str) -> LifecycleHookDispatch {
        self.dispatch(LifecycleEventKind::PolicyDeny, module)
    }

    /// Dispatches the enable or disable hook when `enabled` differs from
    /// `previous`.
    pub(crate) fn dispatch_toggle(
        &self,
        module: &str,
        enabled: bool,
        previous: bool,
    ) -> Option<LifecycleHookDispatch> {
        if enabled == previous {
            return None;
        }
        Some(if enabled {
            self.dispatch_enable(module)
        } else {
            self.dispatch_disable(module)
        })
    }

    /// Dispatches hooks for a profile switch from `previous` to `next`.
    ///
    /// Modules dropped from the profile receive `OnDisable`; modules newly
    /// included receive `OnEnable`; modules present in both profiles receive
    /// no invocation. Sink panics are isolated by the same dispatch path as
    /// runtime toggles and policy denial. Returns the emitted invocations in
    /// deterministic module order (removed modules first, then added modules).
    pub(crate) fn dispatch_profile_switch(
        &self,
        previous: &[ModuleId],
        next: &[ModuleId],
    ) -> Vec<LifecycleHookInvocation> {
        use std::collections::BTreeSet;

        let previous_set: BTreeSet<&ModuleId> = previous.iter().collect();
        let next_set: BTreeSet<&ModuleId> = next.iter().collect();
        let mut emitted = Vec::new();
        for module in &previous_set {
            if !next_set.contains(*module) {
                emitted.extend(self.dispatch_disable(module.as_str()).invocations);
            }
        }
        for module in &next_set {
            if !previous_set.contains(*module) {
                emitted.extend(self.dispatch_enable(module.as_str()).invocations);
            }
        }
        emitted
    }
}

/// Process-wide production dispatcher shared by host modules.
pub(crate) fn host() -> Arc<LifecycleDispatcher> {
    static HOST: LazyLock<Arc<LifecycleDispatcher>> =
        LazyLock::new(|| Arc::new(LifecycleDispatcher::default_host()));
    HOST.clone()
}

#[cfg(test)]
pub(crate) use test_support::{RecordingSink, fixture_manifests};

#[cfg(test)]
mod test_support {
    use std::sync::Mutex;

    use rete_module::manifest::LifecycleHook;

    use super::*;

    /// Recording sink for host path tests.
    #[derive(Default)]
    pub(crate) struct RecordingSink {
        invocations: Mutex<Vec<LifecycleHookInvocation>>,
    }

    impl RecordingSink {
        /// Returns and clears all recorded invocations.
        pub(crate) fn take(&self) -> Vec<LifecycleHookInvocation> {
            std::mem::take(&mut self.invocations.lock().unwrap())
        }
    }

    impl LifecycleHookSink for RecordingSink {
        fn invoked(&self, invocation: &LifecycleHookInvocation) {
            self.invocations.lock().unwrap().push(invocation.clone());
        }
    }

    /// Builds fixture manifests from the frozen seed corpus, overriding
    /// `lifecycle_hooks` for each named module.
    pub(crate) fn fixture_manifests(entries: &[(&str, &[LifecycleHook])]) -> Vec<ModuleManifest> {
        let mut manifests = seed_manifests();
        for (module, hooks) in entries {
            let manifest = manifests
                .iter_mut()
                .find(|manifest| manifest.id.as_str() == *module)
                .unwrap_or_else(|| panic!("fixture module {module} is not in the seed corpus"));
            manifest.lifecycle_hooks = hooks.to_vec();
        }
        manifests
    }
}

#[cfg(test)]
mod tests {
    use rete_module::manifest::{LifecycleHook, ModuleId};

    use super::*;

    fn fixture_dispatcher(
        entries: &[(&str, &[LifecycleHook])],
    ) -> (Arc<LifecycleDispatcher>, Arc<RecordingSink>) {
        let sink = Arc::new(RecordingSink::default());
        let manifests = fixture_manifests(entries);
        (
            Arc::new(LifecycleDispatcher::new(manifests, sink.clone())),
            sink,
        )
    }

    #[test]
    fn fixture_dispatcher_invokes_declared_hooks_only() {
        let (dispatcher, sink) = fixture_dispatcher(&[
            (
                "terminal",
                &[
                    LifecycleHook::OnEnable,
                    LifecycleHook::OnDisable,
                    LifecycleHook::OnPolicyDeny,
                ],
            ),
            ("ui.branding", &[LifecycleHook::OnEntitlementExpire]),
        ]);

        assert_eq!(dispatcher.dispatch_enable("terminal").invocations.len(), 1);
        assert_eq!(dispatcher.dispatch_disable("terminal").invocations.len(), 1);
        assert_eq!(
            dispatcher
                .dispatch_policy_deny("terminal")
                .invocations
                .len(),
            1
        );
        assert!(
            dispatcher
                .dispatch_enable("ui.branding")
                .invocations
                .is_empty()
        );
        assert!(
            dispatcher
                .dispatch_policy_deny("media.mic")
                .invocations
                .is_empty()
        );
        assert_eq!(
            sink.take(),
            vec![
                LifecycleHookInvocation {
                    module: ModuleId::new("terminal"),
                    hook: LifecycleHook::OnEnable,
                },
                LifecycleHookInvocation {
                    module: ModuleId::new("terminal"),
                    hook: LifecycleHook::OnDisable,
                },
                LifecycleHookInvocation {
                    module: ModuleId::new("terminal"),
                    hook: LifecycleHook::OnPolicyDeny,
                },
            ]
        );
    }

    #[test]
    fn toggle_dispatches_only_on_transition() {
        let (dispatcher, sink) = fixture_dispatcher(&[(
            "session.view-only",
            &[LifecycleHook::OnEnable, LifecycleHook::OnDisable],
        )]);

        assert!(
            dispatcher
                .dispatch_toggle("session.view-only", true, true)
                .is_none()
        );
        assert!(
            dispatcher
                .dispatch_toggle("session.view-only", false, false)
                .is_none()
        );
        assert!(sink.take().is_empty());

        assert!(
            dispatcher
                .dispatch_toggle("session.view-only", true, false)
                .is_some()
        );
        assert!(
            dispatcher
                .dispatch_toggle("session.view-only", false, true)
                .is_some()
        );
        assert_eq!(
            sink.take(),
            vec![
                LifecycleHookInvocation {
                    module: ModuleId::new("session.view-only"),
                    hook: LifecycleHook::OnEnable,
                },
                LifecycleHookInvocation {
                    module: ModuleId::new("session.view-only"),
                    hook: LifecycleHook::OnDisable,
                },
            ]
        );
    }

    #[test]
    fn production_seed_dispatcher_emits_declared_hooks() {
        let dispatcher = LifecycleDispatcher::default_host();
        if cfg!(feature = "test-no-terminal") {
            // test-no-terminal omits the full seed table by design.
            assert!(
                dispatcher
                    .dispatch_enable("terminal")
                    .invocations
                    .is_empty()
            );
            return;
        }
        assert_eq!(
            dispatcher.dispatch_enable("terminal").invocations,
            vec![LifecycleHookInvocation {
                module: ModuleId::new("terminal"),
                hook: LifecycleHook::OnEnable,
            }]
        );
        assert_eq!(
            dispatcher.dispatch_disable("terminal").invocations,
            vec![LifecycleHookInvocation {
                module: ModuleId::new("terminal"),
                hook: LifecycleHook::OnDisable,
            }]
        );
        assert_eq!(
            dispatcher.dispatch_policy_deny("terminal").invocations,
            vec![LifecycleHookInvocation {
                module: ModuleId::new("terminal"),
                hook: LifecycleHook::OnPolicyDeny,
            }]
        );
        assert!(
            dispatcher
                .dispatch_enable("core.proto")
                .invocations
                .is_empty(),
            "undeclared modules emit no production invocation"
        );
    }

    #[test]
    fn production_seed_host_paths_emit_invocations_for_declared_modules() {
        if cfg!(feature = "test-no-terminal") {
            return;
        }
        for module in ["terminal", "session.view-only", "display.privacy"] {
            let sink = Arc::new(RecordingSink::default());
            let production = LifecycleDispatcher::new(seed_manifests(), sink.clone());
            assert_eq!(
                production
                    .dispatch_toggle(module, true, false)
                    .expect("toggle transition")
                    .invocations,
                vec![LifecycleHookInvocation {
                    module: ModuleId::new(module),
                    hook: LifecycleHook::OnEnable,
                }],
                "{module} enable"
            );
            assert_eq!(
                production
                    .dispatch_toggle(module, false, true)
                    .expect("toggle transition")
                    .invocations,
                vec![LifecycleHookInvocation {
                    module: ModuleId::new(module),
                    hook: LifecycleHook::OnDisable,
                }],
                "{module} disable"
            );
            assert_eq!(
                production.dispatch_policy_deny(module).invocations,
                vec![LifecycleHookInvocation {
                    module: ModuleId::new(module),
                    hook: LifecycleHook::OnPolicyDeny,
                }],
                "{module} policy deny"
            );
            assert_eq!(sink.take().len(), 3);
        }

        for module in ["usb.dock", "system.power"] {
            let production =
                LifecycleDispatcher::new(seed_manifests(), Arc::new(RecordingSink::default()));
            assert_eq!(
                production
                    .dispatch_toggle(module, true, false)
                    .expect("toggle transition")
                    .invocations
                    .len(),
                1,
                "{module} enable"
            );
            assert_eq!(
                production
                    .dispatch_toggle(module, false, true)
                    .expect("toggle transition")
                    .invocations
                    .len(),
                1,
                "{module} disable"
            );
            assert!(
                production
                    .dispatch_policy_deny(module)
                    .invocations
                    .is_empty(),
                "{module} has no policy deny declaration"
            );
        }
    }

    #[test]
    fn production_seed_profile_switch_dispatches_removed_and_added_modules() {
        if cfg!(feature = "test-no-terminal") {
            return;
        }
        use rete_module::manifest::Platform;
        use rete_module::profile::{Profile, Stage, compute_seed};

        let manifests = seed_manifests();
        let modules = |profile: Profile| -> Vec<ModuleId> {
            let units = compute_seed(&manifests, profile, &[Platform::Windows], Stage(1), None)
                .expect("profile seed");
            let mut ids: Vec<ModuleId> = units.into_iter().map(|unit| unit.module).collect();
            ids.sort();
            ids.dedup();
            ids
        };
        let full = modules(Profile::Full);
        let controller = modules(Profile::Controller);

        let sink = Arc::new(RecordingSink::default());
        let dispatcher = LifecycleDispatcher::new(seed_manifests(), sink.clone());

        let removed = dispatcher.dispatch_profile_switch(&full, &controller);
        assert_eq!(sink.take(), removed);
        for module in ["session.view-only", "usb.dock", "system.power"] {
            assert!(
                removed.contains(&LifecycleHookInvocation {
                    module: ModuleId::new(module),
                    hook: LifecycleHook::OnDisable,
                }),
                "{module} OnDisable on full -> controller"
            );
        }
        assert!(
            removed
                .iter()
                .all(|invocation| invocation.hook == LifecycleHook::OnDisable),
            "leaving modules only dispatch OnDisable"
        );
        assert!(
            !removed
                .iter()
                .any(|invocation| invocation.module.as_str() == "terminal"),
            "terminal stays in both profiles and is not dispatched"
        );

        let added = dispatcher.dispatch_profile_switch(&controller, &full);
        assert_eq!(sink.take(), added);
        for module in ["session.view-only", "usb.dock", "system.power"] {
            assert!(
                added.contains(&LifecycleHookInvocation {
                    module: ModuleId::new(module),
                    hook: LifecycleHook::OnEnable,
                }),
                "{module} OnEnable on controller -> full"
            );
        }
        assert!(
            added
                .iter()
                .all(|invocation| invocation.hook == LifecycleHook::OnEnable),
            "entering modules only dispatch OnEnable"
        );
    }

    struct PanickingSink;

    impl LifecycleHookSink for PanickingSink {
        fn invoked(&self, _invocation: &LifecycleHookInvocation) {
            panic!("sink failure");
        }
    }

    #[test]
    fn panicking_sink_does_not_escape_dispatch() {
        let manifests = fixture_manifests(&[("terminal", &[LifecycleHook::OnDisable])]);
        let dispatcher = LifecycleDispatcher::new(manifests, Arc::new(PanickingSink));
        let dispatch = dispatcher.dispatch_disable("terminal");
        assert_eq!(dispatch.invocations.len(), 1);
        assert_eq!(
            dispatch.invocations[0],
            LifecycleHookInvocation {
                module: ModuleId::new("terminal"),
                hook: LifecycleHook::OnDisable,
            }
        );
    }

    /// Returns the `panic` setting declared in a manifest's
    /// `[profile.release]` table, if any.
    fn release_panic_setting(manifest: &str) -> Option<String> {
        let mut in_release = false;
        for raw in manifest.lines() {
            let line = raw.split('#').next().unwrap_or_default().trim();
            if line.starts_with('[') && line.ends_with(']') {
                in_release = line == "[profile.release]";
                continue;
            }
            if !in_release {
                continue;
            }
            if let Some((key, value)) = line.split_once('=')
                && key.trim() == "panic"
            {
                return Some(value.trim().trim_matches('"').to_owned());
            }
        }
        None
    }

    #[test]
    fn release_profiles_keep_unwind_for_sink_panic_isolation() {
        // `catch_unwind` only catches a sink panic when the compiled binary
        // unwinds; `panic = "abort"` in release would abort the process.
        // The client manifest builds this crate; the root manifest is the
        // server-workspace default for the shared path dependencies.
        let client_manifest = include_str!("../../Cargo.toml");
        let root_manifest = include_str!("../../../../Cargo.toml");
        assert_eq!(
            release_panic_setting(client_manifest).as_deref(),
            Some("unwind"),
            "client release profile must unwind so lifecycle sink panics stay isolated"
        );
        assert_eq!(
            release_panic_setting(root_manifest).as_deref(),
            Some("unwind"),
            "root release profile must unwind so lifecycle sink panics stay isolated"
        );
        // Under `cargo test --release` this asserts the effective profile too.
        assert!(
            cfg!(panic = "unwind"),
            "the test binary must be built with panic = \"unwind\""
        );
    }
}
