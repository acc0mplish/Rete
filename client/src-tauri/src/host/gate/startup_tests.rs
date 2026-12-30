use std::fs;
use std::sync::Arc;

use rete_module::constraints::Constraints;
use rete_module::manifest::seeds::seed_manifests;
use rete_module::migration::DowngradePolicy;

use super::super::module_loader::{
    MigrationExecutor, MigrationRequest, ModuleLoadStatus, ModuleLoader,
};
use super::{Decision, DesktopGate, Gate, ReasonCode};
use crate::status::new_hub;

struct NoMigration;

impl MigrationExecutor for NoMigration {
    fn execute(&self, _: &MigrationRequest<'_>) -> Result<(), String> {
        panic!("startup fixtures must not execute migrations");
    }
}

fn isolated_gate(dir: &tempfile::TempDir) -> Arc<DesktopGate> {
    let path = dir.path().join("audit.log");
    DesktopGate::load_with_enforcement_and_audit_path(
        new_hub(),
        super::enforcement_with_audit_path(path.clone()),
        path,
    )
}

#[test]
fn startup_failures_stay_bound_to_one_gate_after_repair() {
    const SESSION: u64 = 767;
    const MIC: &str = "media.mic";
    const FILES: &str = "clipboard.files";
    const NORMAL: &str = "clipboard.text-image";
    const TERMINAL: &str = "terminal";
    let damaged = if cfg!(feature = "test-no-terminal") {
        &[MIC, FILES][..]
    } else {
        &[MIC, FILES, TERMINAL][..]
    };
    let manifests = seed_manifests()
        .into_iter()
        .filter(|manifest| {
            let id = manifest.id.as_str();
            damaged.contains(&id) || id == NORMAL
        })
        .map(|mut manifest| {
            if manifest.id.as_str() == MIC {
                // An existing legacy directory without state is version zero.
                manifest.settings_version = 1;
                manifest.migration = None;
            }
            manifest
        })
        .collect::<Vec<_>>();
    assert_eq!(manifests.len(), damaged.len() + 1);

    let temp = tempfile::tempdir().unwrap();
    let loader = ModuleLoader::new(temp.path());
    let corrupt = b"{";
    for &module in damaged {
        let dir = temp.path().join(module);
        fs::create_dir(&dir).unwrap();
        fs::write(dir.join("data.bin"), b"synthetic payload").unwrap();
        if module != MIC {
            fs::write(dir.join("state.json"), corrupt).unwrap();
        }
    }

    let report = loader.load_all(
        &manifests,
        &|module| module.as_str() != MIC,
        DowngradePolicy::ReadOnly,
        &NoMigration,
    );
    for outcome in &report.outcomes {
        assert_eq!(
            outcome.status.temporarily_unavailable(),
            damaged.contains(&outcome.module.as_str()),
            "{}",
            outcome.module.as_str()
        );
    }

    let gate_dir = tempfile::tempdir().unwrap();
    let gate = isolated_gate(&gate_dir);
    let allow = Decision::allow(Constraints::unconstrained());
    let deny = Decision::deny(ReasonCode::TemporarilyUnavailable);
    #[cfg(feature = "test-no-terminal")]
    let terminal_before = gate.module_decision(SESSION, TERMINAL);
    gate.bind_startup_modules(&report);
    assert_eq!(gate.module_decision(SESSION, NORMAL), allow);
    #[cfg(feature = "test-no-terminal")]
    {
        assert!(!gate.terminal());
        assert_eq!(gate.module_decision(SESSION, TERMINAL), terminal_before);
    }
    for &module in damaged {
        assert_eq!(gate.module_decision(SESSION, module), deny, "{module}");
        gate.apply_policy_decision(Some(SESSION), module, deny.clone(), 99);
        gate.apply_policy_decision(Some(SESSION), module, allow.clone(), 100);
        assert_eq!(gate.m1().module_decision(SESSION, module), allow, "{module}");
        assert_eq!(gate.module_decision(SESSION, module), deny, "{module}");
    }
    assert!(gate.set_module_enabled(MIC, false));
    assert!(gate.set_module_enabled(MIC, true));
    assert_eq!(gate.module_decision(SESSION, MIC), deny);

    let separate_dir = tempfile::tempdir().unwrap();
    let separate_gate = isolated_gate(&separate_dir);
    assert_eq!(separate_gate.module_decision(SESSION, MIC), allow);
    assert_eq!(separate_gate.module_decision(SESSION, FILES), allow);

    for &module in damaged {
        let dir = temp.path().join(module);
        assert_eq!(fs::read(dir.join("data.bin")).unwrap(), b"synthetic payload");
        let state = dir.join("state.json");
        let repaired = if module == MIC {
            assert_eq!(
                fs::read(&state).unwrap_err().kind(),
                std::io::ErrorKind::NotFound
            );
            r#"{"settings_version":1,"data_version":0}"#
        } else {
            assert_eq!(fs::read(&state).unwrap(), corrupt);
            r#"{"settings_version":0,"data_version":0}"#
        };
        fs::write(state, repaired).unwrap();
        assert_eq!(gate.module_decision(SESSION, module), deny, "{module}");
    }

    let repaired = ModuleLoader::new(temp.path()).load_all(
        &manifests,
        &|_| true,
        DowngradePolicy::ReadOnly,
        &NoMigration,
    );
    for outcome in &repaired.outcomes {
        if damaged.contains(&outcome.module.as_str()) {
            assert!(matches!(&outcome.status, ModuleLoadStatus::Current { .. }));
        }
    }
    let fresh_dir = tempfile::tempdir().unwrap();
    let fresh = isolated_gate(&fresh_dir);
    #[cfg(not(feature = "test-no-terminal"))]
    let fresh_terminal = fresh.module_decision(SESSION, TERMINAL);
    fresh.bind_startup_modules(&repaired);
    gate.bind_startup_modules(&repaired);
    fresh.bind_startup_modules(&report);
    for &module in damaged {
        assert_eq!(gate.module_decision(SESSION, module), deny, "{module}");
    }
    for module in [MIC, FILES, NORMAL] {
        assert_eq!(fresh.module_decision(SESSION, module), allow, "{module}");
    }
    #[cfg(not(feature = "test-no-terminal"))]
    assert_eq!(fresh.module_decision(SESSION, TERMINAL), fresh_terminal);
}
