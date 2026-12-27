//! Runtime module manager for the 20 existing Optional modules (M2-02).
//!
//! The manager owns the layer-2 runtime enable/disable toggle for every
//! existing Optional module. It is the host-side consumer of the frozen
//! registration table in `rete_module::optional`:
//!
//! * startup state maps existing config keys (`play_remote_sound`,
//!   `privacy_mode`, `remote_terminal`) onto the runtime toggle and defaults
//!   every other module to the manifest `default_enabled` value (`true`);
//! * toggling a module publishes `LocalRuntimeDisabled` / `LocalRuntimeEnabled`
//!   on the shared M1 enforcement hub so active snapshots terminate only the
//!   affected module subsession;
//! * the transition dispatches the module lifecycle hook (`OnEnable` /
//!   `OnDisable`) through the shared lifecycle dispatcher;
//! * the transition writes PRD-3 audit event 4 (`module_enabled`) or 5
//!   (`module_disabled`) to the M1 local audit store through
//!   `SnapshotAuditSink::record_module_toggle`;
//! * `decision_override` returns `Deny(disabled_local)` for a disabled module
//!   and `advertise_state` feeds `ModuleAdvertiseState` so disabled modules
//!   keep their advertisement item with all-zero action bits.

use std::collections::BTreeMap;
use std::fmt;
use std::sync::{Arc, Mutex};

use rete_link::enforcement::{EnforcementHub, EnforcementSignal, SnapshotAuditSink};
use rete_module::advertisement::ModuleAdvertiseState;
use rete_module::constraints::Timestamp;
use rete_module::decision::Decision;
use rete_module::optional::{
    EXISTING_OPTIONAL_MODULES, advertise_state, is_existing_optional, runtime_toggle_mapping,
};
use rete_module::reason::ReasonCode;
use tracing::warn;

use super::lifecycle::LifecycleDispatcher;

/// Failure while toggling an existing Optional module at runtime.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum RuntimeToggleError {
    /// Module is not one of the 20 existing Optional modules.
    UnknownModule(String),
    /// The local audit store rejected the enable/disable event.
    Audit(String),
}

impl fmt::Display for RuntimeToggleError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            RuntimeToggleError::UnknownModule(module) => {
                write!(f, "module {module} is not an existing Optional module")
            }
            RuntimeToggleError::Audit(detail) => write!(f, "audit write failed: {detail}"),
        }
    }
}

impl std::error::Error for RuntimeToggleError {}

/// Host runtime manager for the existing Optional 20 modules.
pub(crate) struct OptionalRuntime {
    state: Mutex<BTreeMap<&'static str, bool>>,
    enforcement: Option<Arc<EnforcementHub>>,
    lifecycle: Arc<LifecycleDispatcher>,
    audit: Option<Arc<dyn SnapshotAuditSink>>,
}

impl fmt::Debug for OptionalRuntime {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("OptionalRuntime")
            .field("modules", &self.state.lock().map(|state| state.len()))
            .field("has_enforcement", &self.enforcement.is_some())
            .field("has_audit", &self.audit.is_some())
            .finish()
    }
}

fn known_module(module: &str) -> Option<&'static str> {
    EXISTING_OPTIONAL_MODULES
        .into_iter()
        .find(|candidate| *candidate == module)
}

fn config_lookup(settings: &crate::config::Settings, key: &str) -> Option<bool> {
    match key {
        "play_remote_sound" => Some(settings.play_remote_sound),
        "privacy_mode" => Some(settings.privacy_policy != crate::config::PrivacyPolicy::Disabled),
        "remote_terminal" => Some(settings.remote_terminal),
        _ => None,
    }
}

impl OptionalRuntime {
    /// Creates a runtime manager with an explicit initial-state function.
    pub(crate) fn new(
        enforcement: Option<Arc<EnforcementHub>>,
        lifecycle: Arc<LifecycleDispatcher>,
        audit: Option<Arc<dyn SnapshotAuditSink>>,
        initial_enabled: impl Fn(&str) -> bool,
    ) -> Self {
        let mut state = BTreeMap::new();
        for module in EXISTING_OPTIONAL_MODULES {
            state.insert(module, initial_enabled(module));
        }
        Self {
            state: Mutex::new(state),
            enforcement,
            lifecycle,
            audit,
        }
    }

    /// Creates a runtime manager seeded from `config.toml` values.
    ///
    /// Existing config keys map onto the runtime toggle through
    /// `RuntimeToggleMapping`; modules without a toggle key default to
    /// `true`, matching their manifest `default_enabled` value.
    pub(crate) fn from_config(
        enforcement: Option<Arc<EnforcementHub>>,
        lifecycle: Arc<LifecycleDispatcher>,
        audit: Option<Arc<dyn SnapshotAuditSink>>,
    ) -> Self {
        let settings = crate::config::settings();
        Self::new(enforcement, lifecycle, audit, |module| {
            runtime_toggle_mapping(module)
                .map(|mapping| {
                    mapping.enabled_from(&|key| config_lookup(settings, key))
                })
                .unwrap_or(true)
        })
    }

    /// Returns whether `module` is currently enabled at runtime.
    ///
    /// Modules outside the existing Optional 20 are always enabled here.
    pub(crate) fn enabled(&self, module: &str) -> bool {
        let Some(key) = known_module(module) else {
            return true;
        };
        self.state
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .get(key)
            .copied()
            .unwrap_or(true)
    }

    /// Sets the runtime toggle for `module`.
    ///
    /// Returns `Ok(true)` when the state changed, `Ok(false)` for a repeated
    /// idempotent toggle, or an error for an unknown module or audit failure.
    pub(crate) fn set_enabled(
        &self,
        module: &str,
        enabled: bool,
        now: Timestamp,
    ) -> Result<bool, RuntimeToggleError> {
        let key = known_module(module)
            .ok_or_else(|| RuntimeToggleError::UnknownModule(module.to_owned()))?;
        let previous = {
            let mut state = self.state.lock().unwrap_or_else(|error| error.into_inner());
            let previous = state.get(key).copied().unwrap_or(true);
            if previous == enabled {
                return Ok(false);
            }
            state.insert(key, enabled);
            previous
        };

        if let Some(hub) = &self.enforcement {
            hub.send(if enabled {
                EnforcementSignal::LocalRuntimeEnabled {
                    session_id: None,
                    module: key.to_owned(),
                    now,
                }
            } else {
                EnforcementSignal::LocalRuntimeDisabled {
                    session_id: None,
                    module: key.to_owned(),
                    now,
                }
            });
        }

        let _ = self.lifecycle.dispatch_toggle(key, enabled, previous);

        if let Some(sink) = &self.audit {
            if let Err(error) = sink.record_module_toggle(key, enabled, now) {
                warn!(module = key, enabled, "optional runtime toggle audit failed: {}", error.detail);
                return Err(RuntimeToggleError::Audit(error.detail));
            }
        }
        Ok(true)
    }

    /// Returns the snapshot decision override for a disabled existing Optional
    /// module.
    pub(crate) fn decision_override(&self, module: &str) -> Option<Decision> {
        let key = known_module(module)?;
        if self.enabled(key) {
            None
        } else {
            Some(Decision::deny(ReasonCode::DisabledLocal))
        }
    }

    /// Returns the capability advertisement state for `module`.
    pub(crate) fn advertise_state(
        &self,
        module: &str,
        included: bool,
        policy_disabled: bool,
    ) -> ModuleAdvertiseState {
        if !is_existing_optional(module) {
            return ModuleAdvertiseState {
                included,
                runtime_enabled: true,
                policy_disabled,
            };
        }
        advertise_state(included, self.enabled(module), policy_disabled)
    }

}


#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    use rete_link::enforcement::SnapshotAuditError;
    use rete_module::manifest::LifecycleHook;
    use rete_module::manifest::seeds::seed_manifests;

    use crate::audit::HostAuditSink;
    use crate::host::lifecycle::{RecordingSink, fixture_manifests};

    #[derive(Default)]
    struct RecordingAudit {
        events: Mutex<Vec<(String, bool)>>,
    }

    impl SnapshotAuditSink for RecordingAudit {
        fn record(
            &self,
            _record: rete_link::enforcement::SnapshotAuditRecord,
        ) -> Result<(), SnapshotAuditError> {
            Ok(())
        }

        fn record_module_toggle(
            &self,
            module: &str,
            enabled: bool,
            _now: Timestamp,
        ) -> Result<(), SnapshotAuditError> {
            self.events
                .lock()
                .unwrap()
                .push((module.to_owned(), enabled));
            Ok(())
        }
    }

    static SEQ: AtomicU64 = AtomicU64::new(0);

    fn temp_path(label: &str) -> std::path::PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "rete-optional-runtime-{label}-{}-{nanos}-{}",
            std::process::id(),
            SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(&dir).expect("create temp dir");
        dir.join("audit.log")
    }

    #[test]
    fn every_existing_optional_toggle_updates_state_signal_lifecycle_and_audit() {
        let sink = Arc::new(RecordingAudit::default());
        let lifecycle_sink = Arc::new(RecordingSink::default());
        let manifests = fixture_manifests(&[
            ("terminal", &[LifecycleHook::OnEnable, LifecycleHook::OnDisable]),
            (
                "clipboard.files",
                &[LifecycleHook::OnEnable, LifecycleHook::OnDisable],
            ),
        ]);
        let lifecycle = Arc::new(LifecycleDispatcher::new(
            manifests.clone(),
            lifecycle_sink.clone(),
        ));
        let hub = Arc::new(EnforcementHub::new());
        let mut signals = hub.subscribe();
        let runtime = OptionalRuntime::new(
            Some(hub),
            lifecycle,
            Some(sink.clone()),
            |_| true,
        );

        for (index, module) in EXISTING_OPTIONAL_MODULES.iter().enumerate() {
            assert!(runtime.enabled(module));
            assert!(runtime.decision_override(module).is_none());
            assert!(runtime.advertise_state(module, true, false).active());
            let now = 100 + index as u64;

            assert!(runtime.set_enabled(module, false, now).unwrap());
            assert!(!runtime.enabled(module));
            assert_eq!(
                runtime.decision_override(module),
                Some(Decision::deny(ReasonCode::DisabledLocal))
            );
            let state = runtime.advertise_state(module, true, false);
            assert!(state.included);
            assert!(!state.active());
            assert!(!runtime.set_enabled(module, false, now).unwrap());

            match signals.try_recv().unwrap() {
                EnforcementSignal::LocalRuntimeDisabled {
                    session_id,
                    module: name,
                    now: at,
                } => {
                    assert_eq!(session_id, None);
                    assert_eq!(name, *module);
                    assert_eq!(at, now);
                }
                other => panic!("expected LocalRuntimeDisabled, got {other:?}"),
            }

            assert!(runtime.set_enabled(module, true, now + 1).unwrap());
            assert!(runtime.enabled(module));
            assert!(runtime.decision_override(module).is_none());
            assert!(runtime.advertise_state(module, true, false).active());
            match signals.try_recv().unwrap() {
                EnforcementSignal::LocalRuntimeEnabled {
                    session_id,
                    module: name,
                    now: at,
                } => {
                    assert_eq!(session_id, None);
                    assert_eq!(name, *module);
                    assert_eq!(at, now + 1);
                }
                other => panic!("expected LocalRuntimeEnabled, got {other:?}"),
            }
        }

        let events = sink.events.lock().unwrap().clone();
        assert_eq!(events.len(), 40);
        for (index, module) in EXISTING_OPTIONAL_MODULES.iter().enumerate() {
            assert_eq!(events[index * 2], ((*module).to_owned(), false));
            assert_eq!(events[index * 2 + 1], ((*module).to_owned(), true));
        }

        // Only declared lifecycle hooks were invoked, once per transition.
        // The fixture starts from the frozen seed corpus, so every existing
        // Optional module whose seed declares OnEnable/OnDisable fires here.
        let expected_modules: Vec<&str> = EXISTING_OPTIONAL_MODULES
            .iter()
            .filter(|module| {
                manifests.iter().any(|manifest| {
                    manifest.id.as_str() == **module
                        && manifest.lifecycle_hooks.contains(&LifecycleHook::OnEnable)
                        && manifest.lifecycle_hooks.contains(&LifecycleHook::OnDisable)
                })
            })
            .copied()
            .collect();
        let hooks = lifecycle_sink.take();
        assert_eq!(hooks.len(), expected_modules.len() * 2);
        let modules: Vec<&str> = hooks.iter().map(|hook| hook.module.as_str()).collect();
        let expected: Vec<&str> = expected_modules
            .iter()
            .flat_map(|module| [*module, *module])
            .collect();
        assert_eq!(modules, expected);
        for (index, _) in expected_modules.iter().enumerate() {
            assert_eq!(hooks[index * 2].hook, LifecycleHook::OnDisable);
            assert_eq!(hooks[index * 2 + 1].hook, LifecycleHook::OnEnable);
        }

        // Unknown modules are rejected before any state transition.
        assert_eq!(
            runtime.set_enabled("files.manager", false, 1),
            Err(RuntimeToggleError::UnknownModule("files.manager".to_owned()))
        );
    }

    #[test]
    fn from_config_maps_existing_config_keys_onto_runtime_state() {
        let lifecycle = Arc::new(LifecycleDispatcher::new(
            seed_manifests(),
            Arc::new(RecordingSink::default()),
        ));
        // The process test configuration defaults to enabled runtime toggles;
        // direct lookup mapping is covered by the pure optional tests.
        let runtime = OptionalRuntime::from_config(None, lifecycle, None);
        for module in EXISTING_OPTIONAL_MODULES {
            let expected = match module {
                "terminal" => crate::config::settings().remote_terminal,
                "media.audio" => crate::config::settings().play_remote_sound,
                "display.privacy" => {
                    crate::config::settings().privacy_policy != crate::config::PrivacyPolicy::Disabled
                }
                _ => true,
            };
            assert_eq!(runtime.enabled(module), expected, "{module}");
        }
    }

    #[test]
    fn toggle_writes_module_enabled_and_disabled_events_to_m1_audit_store() {
        let path = temp_path("audit");
        let sink: Arc<dyn SnapshotAuditSink> = Arc::new(HostAuditSink::new(&path));
        let lifecycle = Arc::new(LifecycleDispatcher::new(
            seed_manifests(),
            Arc::new(RecordingSink::default()),
        ));
        let runtime = OptionalRuntime::new(None, lifecycle, Some(sink), |_| true);
        runtime.set_enabled("media.audio", false, 1000).unwrap();
        runtime.set_enabled("media.audio", true, 1001).unwrap();

        let bytes = fs::read(&path).expect("audit log written");
        let verification = rete_audit::verify_bytes(&bytes);
        assert!(verification.valid, "{:?}", verification.failures);
        let scan = rete_audit::engine::scan(&bytes);
        assert_eq!(scan.frames.len(), 2);
        let first = scan.frames[0].record.as_ref().unwrap();
        let second = scan.frames[1].record.as_ref().unwrap();
        assert_eq!(first.event, 5);
        assert_eq!(first.module, "media.audio");
        assert_eq!(first.timestamp, 1000);
        assert_eq!(first.peer_device, [0u8; 16]);
        assert_eq!(first.session_id, [0u8; 16]);
        assert_eq!(second.event, 4);
        assert_eq!(second.module, "media.audio");
        assert_eq!(second.timestamp, 1001);
        assert_eq!(second.prev_hash, first.hash);
    }

    #[test]
    fn gate_module_decision_uses_runtime_toggle_and_records_audit() {
        use rete_link::host::Gate;
        use rete_module::constraints::Constraints;

        let path = temp_path("gate");
        let hub = crate::status::new_hub();
        let enforcement = crate::host::gate::enforcement_with_audit_path(&path);
        let gate = crate::host::gate::DesktopGate::load_with_enforcement_and_audit_path(
            hub,
            enforcement,
            &path,
        );

        assert_eq!(
            gate.module_decision(7, "media.audio"),
            Decision::allow(Constraints::unconstrained())
        );
        assert!(gate.set_module_enabled("media.audio", false));
        assert_eq!(
            gate.module_decision(7, "media.audio"),
            Decision::deny(ReasonCode::DisabledLocal)
        );
        assert!(gate.set_module_enabled("media.audio", true));
        assert_eq!(
            gate.module_decision(7, "media.audio"),
            Decision::allow(Constraints::unconstrained())
        );

        let bytes = fs::read(&path).expect("gate toggle audit written");
        let verification = rete_audit::verify_bytes(&bytes);
        assert!(verification.valid, "{:?}", verification.failures);
        let scan = rete_audit::engine::scan(&bytes);
        let events: Vec<(u8, String)> = scan
            .frames
            .iter()
            .map(|frame| {
                let record = frame.record.as_ref().unwrap();
                (record.event, record.module.clone())
            })
            .collect();
        assert_eq!(
            events,
            vec![(5, "media.audio".to_owned()), (4, "media.audio".to_owned())]
        );
    }

    #[test]
    fn gate_display_privacy_denies_when_runtime_policy_is_disabled() {
        use rete_link::host::Gate;

        let path = temp_path("privacy");
        let hub = crate::status::new_hub();
        let enforcement = crate::host::gate::enforcement_with_audit_path(&path);
        let gate = crate::host::gate::DesktopGate::load_with_enforcement_and_audit_path(
            hub.clone(),
            enforcement,
            &path,
        );
        assert!(matches!(
            gate.module_decision(3, "display.privacy"),
            Decision::Allow { .. }
        ));
        hub.send_modify(|status| {
            status.host.privacy_settings = Some(crate::status::PrivacySettings {
                policy: Some(crate::config::PrivacyPolicy::Disabled),
                ..Default::default()
            });
        });
        assert_eq!(
            gate.module_decision(3, "display.privacy"),
            Decision::deny(ReasonCode::DisabledLocal)
        );
    }
}
