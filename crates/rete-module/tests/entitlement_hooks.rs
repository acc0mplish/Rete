//! M4 `OnEntitlementExpire` lifecycle hook dispatch tests (PRD-1 consumer
//! table, PRD-3 section 10).

mod common;

use common::{FixtureCrypto, dev_a, fixture_sign, org_a, pk_b, valid_manifest};
use rete_module::decision::EntitlementEffect;
use rete_module::entitlement::{
    EntitlementHookDispatch, EntitlementVerdict, EntitlementVerifyContext, HookInvocation,
    ProductTokenDraft, TokenTarget, TrustedIssuer, dispatch_entitlement_expire, verify_token,
};
use rete_module::identity::derive_key_id;
use rete_module::manifest::{GrantId, LifecycleHook, ModuleManifest, seeds::seed_manifests};

fn issuer_id() -> rete_module::identity::KeyId {
    derive_key_id(&FixtureCrypto, &pk_b())
}

fn signed_token(issued: u64, expires: u64) -> rete_module::entitlement::ProductToken {
    let draft =
        ProductTokenDraft::ui_branding(TokenTarget::Org(org_a()), issued, expires, issuer_id())
            .expect("valid token window");
    let signature = fixture_sign(&pk_b(), &draft.signing_input());
    draft.finish(signature)
}

fn verdict(token: &rete_module::entitlement::ProductToken, now: u64) -> EntitlementVerdict {
    let context = EntitlementVerifyContext::new(now, Some(org_a()), Some(dev_a()));
    let issuers = [TrustedIssuer::new(&FixtureCrypto, pk_b())];
    verify_token(&FixtureCrypto, Some(&token.to_cbor()), &context, &issuers)
}

fn manifest_with_hooks(id: &str, hooks: Vec<LifecycleHook>) -> ModuleManifest {
    let mut manifest = valid_manifest(id);
    manifest.lifecycle_hooks = hooks;
    manifest
}

#[test]
fn expired_verdict_dispatches_on_entitlement_expire_in_manifest_order() {
    let token = signed_token(900, 1_000);
    let expired = verdict(&token, 1_001);
    assert!(matches!(expired, EntitlementVerdict::Expired(_)));

    let manifests = vec![
        manifest_with_hooks(
            "terminal",
            vec![LifecycleHook::OnEnable, LifecycleHook::OnEntitlementExpire],
        ),
        manifest_with_hooks("core.proto", vec![LifecycleHook::OnDisable]),
        manifest_with_hooks("ui.branding", vec![LifecycleHook::OnEntitlementExpire]),
        // Duplicate declarations are rejected by manifest validation; dispatch
        // still emits at most one invocation per module.
        manifest_with_hooks(
            "clipboard.files",
            vec![
                LifecycleHook::OnEntitlementExpire,
                LifecycleHook::OnEntitlementExpire,
            ],
        ),
    ];

    let dispatch = dispatch_entitlement_expire(&expired, &manifests);
    assert!(!dispatch.is_empty());
    assert_eq!(
        dispatch.invocations,
        vec![
            HookInvocation {
                module: rete_module::manifest::ModuleId::new("terminal"),
                hook: LifecycleHook::OnEntitlementExpire,
            },
            HookInvocation {
                module: rete_module::manifest::ModuleId::new("ui.branding"),
                hook: LifecycleHook::OnEntitlementExpire,
            },
            HookInvocation {
                module: rete_module::manifest::ModuleId::new("clipboard.files"),
                hook: LifecycleHook::OnEntitlementExpire,
            },
        ]
    );
    assert_eq!(
        dispatch.effect,
        EntitlementEffect {
            default_theme: true,
            cuts_session: false,
            cuts_connection: false,
            cuts_other_modules: false,
        }
    );
}

#[test]
fn valid_and_absent_verdicts_emit_no_expiry_hooks() {
    let token = signed_token(900, 1_100);
    let manifests = vec![
        manifest_with_hooks("terminal", vec![LifecycleHook::OnEntitlementExpire]),
        manifest_with_hooks("ui.branding", vec![LifecycleHook::OnEntitlementExpire]),
    ];

    let valid = verdict(&token, 1_000);
    assert!(matches!(valid, EntitlementVerdict::Valid(_)));
    let valid_dispatch = dispatch_entitlement_expire(&valid, &manifests);
    assert!(valid_dispatch.is_empty());
    assert_eq!(
        valid_dispatch.effect,
        EntitlementEffect {
            default_theme: false,
            cuts_session: false,
            cuts_connection: false,
            cuts_other_modules: false,
        }
    );

    let absent = EntitlementVerdict::Absent(rete_module::entitlement::AbsentReason::NoToken);
    let absent_dispatch = dispatch_entitlement_expire(&absent, &manifests);
    assert!(absent_dispatch.is_empty());
    assert_eq!(
        absent_dispatch.effect,
        EntitlementEffect {
            default_theme: true,
            cuts_session: false,
            cuts_connection: false,
            cuts_other_modules: false,
        }
    );
}

#[test]
fn dispatch_never_cuts_sessions_connections_or_other_modules() {
    let token = signed_token(900, 1_000);
    let expired = verdict(&token, 1_001);
    let manifests = vec![manifest_with_hooks(
        "terminal",
        vec![LifecycleHook::OnEntitlementExpire],
    )];
    let dispatch: EntitlementHookDispatch = dispatch_entitlement_expire(&expired, &manifests);
    assert_eq!(dispatch.invocations.len(), 1);
    assert!(!dispatch.effect.cuts_session);
    assert!(!dispatch.effect.cuts_connection);
    assert!(!dispatch.effect.cuts_other_modules);
}

#[test]
fn ui_branding_seed_declares_entitlement_expire_hook_for_expired_verdicts() {
    let seeds = seed_manifests();
    assert_eq!(seeds.len(), 61);
    let ui_branding = seeds
        .iter()
        .find(|manifest| manifest.id.as_str() == "ui.branding")
        .expect("ui.branding seed manifest");
    assert_eq!(
        ui_branding.entitlement,
        Some(GrantId::ui_branding()),
        "ui.branding declares the product entitlement"
    );
    assert_eq!(
        ui_branding.lifecycle_hooks,
        vec![LifecycleHook::OnEntitlementExpire],
        "ui.branding seed declares the M4 OnEntitlementExpire hook"
    );
    for manifest in &seeds {
        if manifest.id.as_str() != "ui.branding" {
            assert!(
                !manifest
                    .lifecycle_hooks
                    .contains(&LifecycleHook::OnEntitlementExpire),
                "only ui.branding declares OnEntitlementExpire, got {}",
                manifest.id
            );
        }
    }

    let token = signed_token(900, 1_000);
    let expired = verdict(&token, 1_001);
    let dispatch = dispatch_entitlement_expire(&expired, &seeds);
    assert_eq!(
        dispatch.invocations,
        vec![HookInvocation {
            module: rete_module::manifest::ModuleId::new("ui.branding"),
            hook: LifecycleHook::OnEntitlementExpire,
        }]
    );
    assert_eq!(
        dispatch.effect,
        EntitlementEffect {
            default_theme: true,
            cuts_session: false,
            cuts_connection: false,
            cuts_other_modules: false,
        }
    );

    // Valid and absent verdicts still emit no expiry hook over the seed corpus.
    let valid_token = signed_token(900, 1_100);
    assert!(
        dispatch_entitlement_expire(&verdict(&valid_token, 1_000), &seeds).is_empty()
    );
    assert!(
        dispatch_entitlement_expire(
            &EntitlementVerdict::Absent(rete_module::entitlement::AbsentReason::NoToken),
            &seeds
        )
        .is_empty()
    );
}
