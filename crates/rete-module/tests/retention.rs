//! M2 `data_retention` decisions tests (PRD-1 section 7).

use rete_module::manifest::{DataRetention, ModuleManifest, seeds::seed_manifests};
use rete_module::retention::{
    DisableRetention, ExplicitDeleteAction, SECONDS_PER_DAY, disable_deletes_data,
    disable_retention, explicit_user_delete, keep_deadline, keep_expired,
};

fn seed(id: &str) -> ModuleManifest {
    seed_manifests()
        .into_iter()
        .find(|manifest| manifest.id.as_str() == id)
        .unwrap_or_else(|| panic!("missing seed {id}"))
}

#[test]
fn all_61_seeds_default_to_keep_on_disable() {
    let seeds = seed_manifests();
    assert_eq!(seeds.len(), 61);
    for manifest in &seeds {
        assert_eq!(
            manifest.data_retention,
            DataRetention::KeepOnDisable,
            "{} must keep its data on disable",
            manifest.id
        );
        assert_eq!(disable_retention(manifest), DisableRetention::Keep);
        assert!(!disable_deletes_data(manifest));
        assert_eq!(keep_deadline(manifest, 1_000), None);
        assert!(!keep_expired(manifest, 1_000, u64::MAX));
    }
}

#[test]
fn delete_on_disable_removes_data_only_for_that_policy() {
    let mut manifest = seed("terminal");
    manifest.data_retention = DataRetention::DeleteOnDisable;
    assert_eq!(disable_retention(&manifest), DisableRetention::Delete);
    assert!(disable_deletes_data(&manifest));
    assert_eq!(keep_deadline(&manifest, 1_000), None);
}

#[test]
fn keep_days_reports_a_deadline_and_expires_at_the_deadline() {
    let mut manifest = seed("terminal");
    manifest.data_retention = DataRetention::KeepDays(3);
    assert_eq!(disable_retention(&manifest), DisableRetention::KeepDays(3));
    assert!(!disable_deletes_data(&manifest));

    let disabled_at = 1_000_000;
    let deadline = disabled_at + 3 * SECONDS_PER_DAY;
    assert_eq!(keep_deadline(&manifest, disabled_at), Some(deadline));
    assert!(!keep_expired(&manifest, disabled_at, deadline - 1));
    assert!(keep_expired(&manifest, disabled_at, deadline));
    assert!(keep_expired(&manifest, disabled_at, deadline + 1));
}

#[test]
fn explicit_user_delete_applies_to_every_retention_policy() {
    for policy in [
        DataRetention::KeepOnDisable,
        DataRetention::DeleteOnDisable,
        DataRetention::KeepDays(7),
    ] {
        let mut manifest = seed("terminal");
        manifest.data_retention = policy;
        assert_eq!(
            explicit_user_delete(&manifest),
            ExplicitDeleteAction::Delete,
            "user delete must not be blocked by {policy:?}"
        );
    }
}
