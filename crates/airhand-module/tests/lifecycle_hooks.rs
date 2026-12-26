//! M1 `OnEnable` / `OnDisable` / `OnPolicyDeny` lifecycle hook dispatch tests
//! (PRD-1 section 7 consumer table).

#[allow(unused_imports)]
mod common;

use airhand_module::lifecycle::{
    LifecycleEffect, LifecycleEvent, LifecycleEventKind, LifecycleHookDispatch,
    LifecycleHookInvocation, dispatch_lifecycle_event, lifecycle_effect,
};
use airhand_module::manifest::{LifecycleHook, ModuleId, ModuleManifest, seeds::seed_manifests};
use common::valid_manifest;

fn manifest_with_hooks(id: &str, hooks: Vec<LifecycleHook>) -> ModuleManifest {
    let mut manifest = valid_manifest(id);
    manifest.lifecycle_hooks = hooks;
    manifest
}

#[test]
fn lifecycle_event_kinds_map_to_manifest_hooks() {
    assert_eq!(LifecycleEventKind::Enable.hook(), LifecycleHook::OnEnable);
    assert_eq!(LifecycleEventKind::Disable.hook(), LifecycleHook::OnDisable);
    assert_eq!(
        LifecycleEventKind::PolicyDeny.hook(),
        LifecycleHook::OnPolicyDeny
    );
    assert_eq!(
        LifecycleEvent::enable("terminal").kind,
        LifecycleEventKind::Enable
    );
    assert_eq!(
        LifecycleEvent::disable("terminal").kind,
        LifecycleEventKind::Disable
    );
    assert_eq!(
        LifecycleEvent::policy_deny("terminal").kind,
        LifecycleEventKind::PolicyDeny
    );
}

#[test]
fn each_event_dispatches_only_the_targeted_module_and_matching_hook() {
    let manifests = vec![
        manifest_with_hooks(
            "terminal",
            vec![
                LifecycleHook::OnEnable,
                LifecycleHook::OnDisable,
                LifecycleHook::OnPolicyDeny,
                LifecycleHook::OnEntitlementExpire,
            ],
        ),
        manifest_with_hooks(
            "clipboard.files",
            vec![LifecycleHook::OnEnable, LifecycleHook::OnPolicyDeny],
        ),
        manifest_with_hooks("ui.branding", vec![LifecycleHook::OnEntitlementExpire]),
        manifest_with_hooks("system.power", vec![LifecycleHook::OnDisable]),
    ];

    let cases = [
        (LifecycleEventKind::Enable, LifecycleHook::OnEnable),
        (LifecycleEventKind::Disable, LifecycleHook::OnDisable),
        (LifecycleEventKind::PolicyDeny, LifecycleHook::OnPolicyDeny),
    ];
    for (kind, hook) in cases {
        let dispatch = dispatch_lifecycle_event(&LifecycleEvent::new("terminal", kind), &manifests);
        assert_eq!(
            dispatch.invocations,
            vec![LifecycleHookInvocation {
                module: ModuleId::new("terminal"),
                hook,
            }]
        );
    }
}

#[test]
fn missing_declaration_or_unknown_module_emits_no_invocation() {
    let manifests = vec![
        manifest_with_hooks("terminal", vec![LifecycleHook::OnEnable]),
        manifest_with_hooks("ui.branding", vec![LifecycleHook::OnEntitlementExpire]),
    ];

    // terminal declares OnEnable only; the other M1 events emit nothing.
    assert!(dispatch_lifecycle_event(&LifecycleEvent::disable("terminal"), &manifests).is_empty());
    assert!(
        dispatch_lifecycle_event(&LifecycleEvent::policy_deny("terminal"), &manifests).is_empty()
    );
    // ui.branding declares only the M4 hook, which is not an M1 event.
    assert!(
        dispatch_lifecycle_event(&LifecycleEvent::enable("ui.branding"), &manifests).is_empty()
    );
    // A module absent from the manifests receives no invocation.
    assert!(
        dispatch_lifecycle_event(&LifecycleEvent::enable("system.power"), &manifests).is_empty()
    );
}

#[test]
fn duplicate_declarations_emit_at_most_one_invocation_per_event() {
    let manifests = vec![
        manifest_with_hooks(
            "terminal",
            vec![LifecycleHook::OnDisable, LifecycleHook::OnDisable],
        ),
        // A repeated manifest entry for the same module also emits once.
        manifest_with_hooks("terminal", vec![LifecycleHook::OnDisable]),
    ];
    let dispatch = dispatch_lifecycle_event(&LifecycleEvent::disable("terminal"), &manifests);
    assert_eq!(
        dispatch.invocations,
        vec![LifecycleHookInvocation {
            module: ModuleId::new("terminal"),
            hook: LifecycleHook::OnDisable,
        }]
    );
}

#[test]
fn lifecycle_dispatch_keeps_core_session_connection_and_other_modules() {
    for kind in [
        LifecycleEventKind::Enable,
        LifecycleEventKind::Disable,
        LifecycleEventKind::PolicyDeny,
    ] {
        let effect = lifecycle_effect(kind);
        assert_eq!(
            effect,
            LifecycleEffect {
                terminates_module_subsession: !matches!(kind, LifecycleEventKind::Enable),
                core_session_continues: true,
                connection_continues: true,
                other_modules_untouched: true,
            }
        );
    }

    let manifests = vec![manifest_with_hooks(
        "terminal",
        vec![
            LifecycleHook::OnEnable,
            LifecycleHook::OnDisable,
            LifecycleHook::OnPolicyDeny,
        ],
    )];
    for kind in [
        LifecycleEventKind::Enable,
        LifecycleEventKind::Disable,
        LifecycleEventKind::PolicyDeny,
    ] {
        let dispatch: LifecycleHookDispatch =
            dispatch_lifecycle_event(&LifecycleEvent::new("terminal", kind), &manifests);
        assert!(!dispatch.is_empty());
        assert!(dispatch.effect.core_session_continues);
        assert!(dispatch.effect.connection_continues);
        assert!(dispatch.effect.other_modules_untouched);
    }
}

#[test]
fn frozen_seed_manifests_currently_declare_no_m1_lifecycle_hooks() {
    let seeds = seed_manifests();
    assert_eq!(seeds.len(), 61);
    for manifest in &seeds {
        assert!(
            manifest.lifecycle_hooks.is_empty(),
            "M0-frozen seed {} declares no lifecycle hooks yet",
            manifest.id
        );
    }

    for module in ["terminal", "session.view-only", "display.privacy"] {
        for kind in [
            LifecycleEventKind::Enable,
            LifecycleEventKind::Disable,
            LifecycleEventKind::PolicyDeny,
        ] {
            let dispatch = dispatch_lifecycle_event(&LifecycleEvent::new(module, kind), &seeds);
            assert!(dispatch.is_empty());
            assert_eq!(dispatch.effect, lifecycle_effect(kind));
        }
    }
}
