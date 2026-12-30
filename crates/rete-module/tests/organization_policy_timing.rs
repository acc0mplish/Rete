//! Client-side organization policy timing across a mixed update and restore.

mod common;
#[path = "organization_policy_timing/exception_receipt.rs"]
mod exception_receipt;
#[path = "organization_policy_timing/exception_review.rs"]
mod exception_review;
#[path = "organization_policy_timing/exception_scope.rs"]
mod exception_scope;
#[path = "organization_policy_timing/fixture.rs"]
mod fixture;

use common::{NOW, dev_a, group_a_eng};
use fixture::{
    EXPIRES, RETENTION, RUNNING, RecordingEnforcer, assert_retention_edges,
    assert_terminal_fixed_setting, bundle, during, receive,
};
use rete_module::constraints::Constraints;
use rete_module::decision::Decision;
use rete_module::manifest::ReadOnlyKind;
use rete_module::policy::{BundleAction, PolicyRejection, PolicyStore, RevocationInput};
use rete_module::reason::ReasonCode;

#[test]
fn mixed_update_enforces_deny_before_activation_and_restores_with_a_higher_version() {
    let device = *dev_a().as_bytes();
    let mut store = PolicyStore::new();
    let mut enforcer = RecordingEnforcer::default();
    let fresh = RevocationInput::default();
    let deny = Decision::Deny {
        reason: ReasonCode::PolicyDenied,
    };
    let allow = Decision::Allow {
        constraints: Constraints::unconstrained(),
    };
    let read_only = Decision::Allow {
        constraints: Constraints {
            read_only: true,
            ..Constraints::unconstrained()
        },
    };

    let original = |version, issued, expires| {
        let mut original = bundle(device, version, issued, expires);
        for module in RUNNING {
            original.set_module_action(*module, BundleAction::Allow);
        }
        original
    };
    let mut group = bundle(*group_a_eng().as_bytes(), 1, NOW, EXPIRES + RETENTION + 120);
    group.set_fixed_setting("remote_terminal", "true", "locked");
    assert!(receive(&mut store, group, NOW, &fresh, &mut enforcer).is_accepted());
    assert!(
        receive(
            &mut store,
            original(1, NOW, EXPIRES),
            NOW,
            &fresh,
            &mut enforcer
        )
        .is_accepted()
    );
    store.begin_module_session();
    for module in RUNNING {
        assert_eq!(
            during(&store, module, NOW, &fresh).evaluation.decision,
            allow
        );
    }

    let mut update = original(3, NOW, EXPIRES);
    update.set_module_action("media.mic", BundleAction::Deny);
    update.set_module_action("files.manager", BundleAction::ReadOnly);
    update.set_read_only_kind("files.manager", ReadOnlyKind::DownloadOnly);
    let outcome = receive(&mut store, update, NOW, &fresh, &mut enforcer);
    assert!(outcome.is_accepted(), "{outcome:?}");
    enforcer.assert_mic_kill();
    assert_eq!(
        during(&store, "media.mic", NOW, &fresh).evaluation.decision,
        deny
    );
    assert_eq!(
        during(&store, "files.manager", NOW, &fresh)
            .evaluation
            .decision,
        allow
    );
    let terminal = during(&store, "terminal", NOW, &fresh);
    assert_eq!(terminal.evaluation.decision, allow);
    assert_terminal_fixed_setting(&terminal);

    let delayed = receive(
        &mut store,
        original(2, NOW, EXPIRES),
        NOW,
        &fresh,
        &mut enforcer,
    );
    assert_eq!(
        delayed.rejection(),
        Some(&PolicyRejection::VersionRollback {
            audience: device,
            version: 2,
            last_version: 3
        })
    );
    assert_eq!(store.consumed_version(&device), 3);
    enforcer.assert_kill_count(1);
    let revocation = RevocationInput {
        synced_at: Some(NOW),
        ..RevocationInput::default()
    };
    let stale_at = NOW + RETENTION + 1;
    assert_eq!(
        during(&store, "files.manager", stale_at, &revocation)
            .evaluation
            .decision,
        deny
    );
    store.begin_module_session();
    assert_eq!(
        during(&store, "media.mic", NOW, &fresh).evaluation.decision,
        deny
    );
    assert_eq!(
        during(&store, "files.manager", NOW, &fresh)
            .evaluation
            .decision,
        read_only
    );

    assert_retention_edges(&store, &fresh, &revocation, &allow, &deny, &read_only);

    let restore_at = EXPIRES + RETENTION + 1;
    let resynced = RevocationInput {
        synced_at: Some(restore_at),
        ..RevocationInput::default()
    };
    let restore = original(4, restore_at, restore_at + 60);
    assert!(receive(&mut store, restore, restore_at, &resynced, &mut enforcer).is_accepted());
    assert_eq!(store.consumed_version(&device), 4);
    enforcer.assert_kill_count(1);
    store.begin_module_session();
    for module in RUNNING {
        assert_eq!(
            during(&store, module, restore_at, &resynced)
                .evaluation
                .decision,
            allow
        );
    }
    let terminal = during(&store, "terminal", restore_at, &resynced);
    assert_terminal_fixed_setting(&terminal);
}
