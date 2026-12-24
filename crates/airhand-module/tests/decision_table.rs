//! M0-07 judgment decision table and reason-code comparison tests.
//!
//! The denominator is 43 cells: 4 layer rejections, 4 policy actions, 5
//! entitlement cells, 5 input reasons, 2 audit cells, 5 merge-algebra cells,
//! 10 `read_only` mapping cells, 5 snapshot exception cells and 3 E-08
//! semantics cells. `decision_table_denominator_43_cells_all_pass` runs every
//! cell and fails if any cell is missing or does not pass.

use airhand_module::constraints::{Constraints, Timestamp};
use airhand_module::decision::{
    ApprovalRequest, Approver, AudiencePolicy, AuditAvailability, Decision, DecisionError,
    DecisionInput, DependencyInput, EntitlementEffect, EntitlementState, Evaluation, LayerStatus,
    ModuleLocation, ParamsHash, PeerKeyHash, PolicyAction, RISKY_MODULES, Snapshot,
    SnapshotExceptionKind, StalePolicyState, SubjectKey, TagPolicyAction, entitlement_effect,
    evaluate, is_risky, merge_decisions, merge_host_controller, read_only_semantics,
};
use airhand_module::identity::SessionId;
use airhand_module::manifest::catalog;
use airhand_module::manifest::{ModuleId, ReadOnlyKind, Role};
use airhand_module::reason::{ReasonCode, audit_representative_reason, select_display_reason};

type Check = Box<dyn Fn()>;
type Cell = (&'static str, Check);

fn module(name: &str) -> ModuleId {
    ModuleId::from(name)
}

fn approval_for(module_name: &str, approver: Approver, expires_at: Timestamp) -> ApprovalRequest {
    ApprovalRequest {
        approver,
        module: module(module_name),
        peer: PeerKeyHash::zero(),
        params_hash: ParamsHash::zero(),
        expires_at,
    }
}

fn eval(input: &DecisionInput) -> Evaluation {
    evaluate(input).expect("decision input is valid")
}

fn expect_deny(input: &DecisionInput, expected: ReasonCode) -> Evaluation {
    let result = eval(input);
    assert_eq!(
        result.decision,
        Decision::deny(expected),
        "module {}",
        input.module
    );
    assert_eq!(result.display_reason, Some(expected));
    assert_eq!(
        result.audit_reason,
        audit_representative_reason(&result.denial_reasons())
    );
    result
}

fn expect_allow(input: &DecisionInput, expected: Constraints) -> Evaluation {
    let result = eval(input);
    assert_eq!(
        result.decision,
        Decision::allow(expected),
        "module {}",
        input.module
    );
    assert_eq!(result.display_reason, None);
    assert_eq!(result.audit_reason, None);
    assert!(
        result.input_failures.is_empty(),
        "unexpected input failures for {}",
        input.module
    );
    result
}

fn expect_pending(input: &DecisionInput, expected: &ApprovalRequest) -> Evaluation {
    let result = eval(input);
    assert_eq!(result.decision, Decision::pending(expected.clone()));
    assert_eq!(result.display_reason, None);
    assert_eq!(result.audit_reason, None);
    assert!(result.pending_constraints.is_some());
    result
}

fn uniform() -> Constraints {
    Constraints::unconstrained()
}

fn layer_rejection_cells() -> Vec<Cell> {
    vec![
        (
            "layer_reject_1_not_included",
            Box::new(|| {
                let mut input = DecisionInput::allow("terminal");
                input.included = false;
                let result = expect_deny(&input, ReasonCode::NotIncluded);
                assert_eq!(
                    result.layers.compile,
                    LayerStatus::Deny {
                        reason: ReasonCode::NotIncluded
                    }
                );
                assert!(!ReasonCode::NotIncluded.is_displayed());
            }),
        ),
        (
            "layer_reject_2_disabled_local",
            Box::new(|| {
                let mut input = DecisionInput::allow("terminal");
                input.runtime_enabled = false;
                let result = expect_deny(&input, ReasonCode::DisabledLocal);
                assert_eq!(
                    result.layers.runtime,
                    LayerStatus::Deny {
                        reason: ReasonCode::DisabledLocal
                    }
                );
            }),
        ),
        (
            "layer_reject_3_policy_denied",
            Box::new(|| {
                let mut input = DecisionInput::allow("terminal");
                input.policy.local = PolicyAction::Deny;
                let result = expect_deny(&input, ReasonCode::PolicyDenied);
                assert_eq!(
                    result.layers.policy,
                    LayerStatus::Deny {
                        reason: ReasonCode::PolicyDenied
                    }
                );
            }),
        ),
        (
            "layer_reject_5_peer_unsupported",
            Box::new(|| {
                let mut input = DecisionInput::allow("terminal");
                input.peer_supported = false;
                let result = expect_deny(&input, ReasonCode::PeerUnsupported);
                assert_eq!(
                    result.layers.capability,
                    LayerStatus::Deny {
                        reason: ReasonCode::PeerUnsupported
                    }
                );
            }),
        ),
    ]
}

fn policy_action_cells() -> Vec<Cell> {
    vec![
        (
            "policy_action_read_only",
            Box::new(|| {
                let mut input = DecisionInput::allow("terminal");
                input.policy.local = PolicyAction::ReadOnly;
                let expected = Constraints {
                    read_only: true,
                    expires_at: None,
                    subsession_limit: Constraints::UNBOUNDED_SUBSESSION_LIMIT,
                };
                let result = expect_allow(&input, expected);
                assert_eq!(
                    result.layers.policy,
                    LayerStatus::Allow {
                        constraints: expected
                    }
                );
            }),
        ),
        (
            "policy_action_time_limited",
            Box::new(|| {
                let mut input = DecisionInput::allow("terminal");
                input.policy.local = PolicyAction::TimeLimited { expires_at: 1_000 };
                let expected = Constraints::time_limited(1_000);
                let result = expect_allow(&input, expected);
                assert_eq!(
                    result.layers.policy,
                    LayerStatus::Allow {
                        constraints: expected
                    }
                );
            }),
        ),
        (
            "policy_action_approval_required_pending",
            Box::new(|| {
                let mut input = DecisionInput::allow("terminal");
                input.peer = PeerKeyHash::from_bytes([3; 32]);
                input.params_hash = ParamsHash::from_bytes([4; 32]);
                let approver = Approver::HostUser;
                input.policy.local = PolicyAction::ApprovalRequired {
                    approver,
                    expires_at: 1_030,
                };
                let expected = ApprovalRequest {
                    approver,
                    module: module("terminal"),
                    peer: input.peer,
                    params_hash: input.params_hash,
                    expires_at: 1_030,
                };
                let result = expect_pending(&input, &expected);
                assert_eq!(
                    result.layers.policy,
                    LayerStatus::Pending {
                        approval: expected,
                        constraints: Constraints::unconstrained(),
                    }
                );
                assert_eq!(
                    result.pending_constraints,
                    Some(Constraints::unconstrained())
                );
            }),
        ),
        (
            "policy_action_allow",
            Box::new(|| {
                let input = DecisionInput::allow("terminal");
                let result = expect_allow(&input, uniform());
                assert_eq!(result.layers.policy, LayerStatus::allow());
            }),
        ),
    ]
}

fn product_cells() -> Vec<Cell> {
    vec![
        (
            "product_60_free_modules_always_pass",
            Box::new(|| {
                let mut count = 0;
                for spec in catalog::module_specs() {
                    if spec.id == "ui.branding" {
                        continue;
                    }
                    count += 1;
                    for state in [EntitlementState::Absent, EntitlementState::Expired] {
                        let mut input = DecisionInput::allow(spec.id);
                        input.entitlement = state;
                        expect_allow(&input, uniform());
                    }
                }
                assert_eq!(count, 60);
            }),
        ),
        (
            "product_ui_branding_valid_passes",
            Box::new(|| {
                let mut input = DecisionInput::allow("ui.branding");
                input.entitlement = EntitlementState::Valid;
                let result = expect_allow(&input, uniform());
                assert_eq!(result.layers.entitlement, LayerStatus::allow());
            }),
        ),
        (
            "product_ui_branding_absent_default_theme",
            Box::new(|| {
                let mut input = DecisionInput::allow("ui.branding");
                input.entitlement = EntitlementState::Absent;
                let result = expect_deny(&input, ReasonCode::EntitlementRequired);
                assert_eq!(
                    result.layers.entitlement,
                    LayerStatus::Deny {
                        reason: ReasonCode::EntitlementRequired
                    }
                );
                assert_eq!(
                    entitlement_effect(EntitlementState::Absent),
                    EntitlementEffect {
                        default_theme: true,
                        cuts_session: false,
                        cuts_connection: false,
                        cuts_other_modules: false,
                    }
                );
            }),
        ),
        (
            "product_ui_branding_expired_default_theme",
            Box::new(|| {
                let mut input = DecisionInput::allow("ui.branding");
                input.entitlement = EntitlementState::Expired;
                let result = expect_deny(&input, ReasonCode::EntitlementExpired);
                assert_eq!(
                    result.layers.entitlement,
                    LayerStatus::Deny {
                        reason: ReasonCode::EntitlementExpired
                    }
                );
                assert!(entitlement_effect(EntitlementState::Expired).default_theme);
            }),
        ),
        (
            "product_failure_does_not_cut_session_connection_or_other_modules",
            Box::new(|| {
                for state in [EntitlementState::Absent, EntitlementState::Expired] {
                    let effect = entitlement_effect(state);
                    assert!(effect.default_theme);
                    assert!(!effect.cuts_session);
                    assert!(!effect.cuts_connection);
                    assert!(!effect.cuts_other_modules);

                    let mut branding = DecisionInput::allow("ui.branding");
                    branding.entitlement = state;
                    assert!(eval(&branding).decision.is_deny());

                    for other in ["terminal", "session.diagnostics", "display.virtual"] {
                        let mut input = DecisionInput::allow(other);
                        input.entitlement = state;
                        expect_allow(&input, uniform());
                    }
                }
                assert_eq!(SnapshotExceptionKind::ALL.len(), 5);
                let entitlement_reasons = [
                    ReasonCode::EntitlementRequired,
                    ReasonCode::EntitlementExpired,
                ];
                for kind in SnapshotExceptionKind::ALL {
                    assert!(!entitlement_reasons.contains(&kind.reason()));
                }
            }),
        ),
    ]
}

fn input_reason_cells() -> Vec<Cell> {
    vec![
        (
            "input_reason_platform_unavailable",
            Box::new(|| {
                let mut input = DecisionInput::allow("terminal");
                input.conditions.platform_available = false;
                let result = expect_deny(&input, ReasonCode::PlatformUnavailable);
                assert_eq!(result.input_failures.len(), 1);
                assert_eq!(
                    result.input_failures[0].reason,
                    ReasonCode::PlatformUnavailable
                );
            }),
        ),
        (
            "input_reason_dependency_unavailable",
            Box::new(|| {
                let mut input = DecisionInput::allow("terminal");
                input
                    .conditions
                    .dependencies
                    .push(DependencyInput::unavailable("core.identity"));
                let result = expect_deny(&input, ReasonCode::DependencyUnavailable);
                assert_eq!(result.input_failures.len(), 1);
                assert_eq!(
                    result.input_failures[0].reason,
                    ReasonCode::DependencyUnavailable
                );
            }),
        ),
        (
            "input_reason_module_busy",
            Box::new(|| {
                let mut input = DecisionInput::allow("media.mic");
                input.conditions.module_busy = true;
                let result = expect_deny(&input, ReasonCode::ModuleBusy);
                assert_eq!(result.input_failures.len(), 1);
                assert_eq!(result.input_failures[0].reason, ReasonCode::ModuleBusy);
            }),
        ),
        (
            "input_reason_session_mode_forbidden",
            Box::new(|| {
                let mut input = DecisionInput::allow("terminal");
                input.conditions.session_mode_forbidden = true;
                let result = expect_deny(&input, ReasonCode::SessionModeForbidden);
                assert_eq!(result.input_failures.len(), 1);
                assert_eq!(
                    result.input_failures[0].reason,
                    ReasonCode::SessionModeForbidden
                );
            }),
        ),
        (
            "input_reason_temporarily_unavailable",
            Box::new(|| {
                let mut input = DecisionInput::allow("terminal");
                input.conditions.temporarily_unavailable = true;
                let result = expect_deny(&input, ReasonCode::TemporarilyUnavailable);
                assert_eq!(result.input_failures.len(), 1);
                assert_eq!(
                    result.input_failures[0].reason,
                    ReasonCode::TemporarilyUnavailable
                );
            }),
        ),
    ]
}

fn audit_cells() -> Vec<Cell> {
    vec![
        (
            "audit_risky_module_unavailable_fails_closed",
            Box::new(|| {
                for name in RISKY_MODULES {
                    let mut input = DecisionInput::allow(name);
                    input.audit = AuditAvailability::Unavailable;
                    let result = expect_deny(&input, ReasonCode::AuditUnavailable);
                    assert_eq!(result.layers.compile, LayerStatus::allow(), "module {name}");
                    assert_eq!(result.input_failures.len(), 1);
                    assert_eq!(
                        result.input_failures[0].reason,
                        ReasonCode::AuditUnavailable
                    );
                }
            }),
        ),
        (
            "audit_non_risky_module_unavailable_proceeds",
            Box::new(|| {
                for name in ["ui.branding", "session.diagnostics", "automation.cli"] {
                    let mut input = DecisionInput::allow(name);
                    input.audit = AuditAvailability::Unavailable;
                    let result = expect_allow(&input, uniform());
                    assert!(result.input_failures.is_empty());
                }
            }),
        ),
    ]
}

fn merge_algebra_cells() -> Vec<Cell> {
    vec![
        (
            "merge_read_only_or",
            Box::new(|| {
                let plain = Constraints::unconstrained();
                let read_only = Constraints::read_only();
                assert!(!plain.merge(plain).read_only);
                assert!(plain.merge(read_only).read_only);
                assert!(read_only.merge(plain).read_only);
                assert!(read_only.merge(read_only).read_only);

                let mut input = DecisionInput::allow("terminal");
                input.conditions.dependencies.push(DependencyInput::active(
                    "core.identity",
                    Decision::allow(read_only),
                ));
                expect_allow(&input, read_only);
            }),
        ),
        (
            "merge_expires_at_min",
            Box::new(|| {
                let early = Constraints::time_limited(100);
                let late = Constraints::time_limited(200);
                assert_eq!(early.merge(late).expires_at, Some(100));
                assert_eq!(late.merge(early).expires_at, Some(100));
                assert_eq!(early.merge(uniform()).expires_at, Some(100));
                assert_eq!(uniform().merge(early).expires_at, Some(100));
                assert_eq!(uniform().merge(uniform()).expires_at, None);

                let mut input = DecisionInput::allow("terminal");
                input.policy.audiences = vec![
                    AudiencePolicy::module_action(
                        "A",
                        PolicyAction::TimeLimited { expires_at: 200 },
                    ),
                    AudiencePolicy::module_action(
                        "B",
                        PolicyAction::TimeLimited { expires_at: 100 },
                    ),
                ];
                expect_allow(&input, early);
            }),
        ),
        (
            "merge_subsession_limit_min",
            Box::new(|| {
                let loose = Constraints::unconstrained().with_subsession_limit(4);
                let strict = Constraints::unconstrained().with_subsession_limit(2);
                assert_eq!(loose.merge(strict).subsession_limit, 2);
                assert_eq!(strict.merge(loose).subsession_limit, 2);
                assert_eq!(uniform().merge(loose).subsession_limit, 4);
                assert_eq!(loose.merge(uniform()).subsession_limit, 4);

                let mut input = DecisionInput::allow("terminal");
                input.base_constraints = Constraints::unconstrained().with_subsession_limit(8);
                input.conditions.dependencies.push(DependencyInput::active(
                    "core.identity",
                    Decision::allow(Constraints::unconstrained().with_subsession_limit(3)),
                ));
                expect_allow(
                    &input,
                    Constraints::unconstrained().with_subsession_limit(3),
                );
            }),
        ),
        (
            "merge_deny_priority",
            Box::new(|| {
                let deny = Decision::deny(ReasonCode::PolicyDenied);
                let allow = Decision::allow(uniform());
                let pending = Decision::pending(approval_for("terminal", Approver::HostUser, 50));
                assert!(merge_decisions(&deny, &allow).is_deny());
                assert!(merge_decisions(&allow, &deny).is_deny());
                assert!(merge_decisions(&deny, &pending).is_deny());
                assert!(merge_decisions(&pending, &deny).is_deny());
                assert_eq!(
                    merge_decisions(&allow, &Decision::deny(ReasonCode::PeerUnsupported)),
                    Decision::deny(ReasonCode::PeerUnsupported)
                );

                let mut input = DecisionInput::allow("terminal");
                input.conditions.dependencies.push(DependencyInput::active(
                    "core.identity",
                    Decision::deny(ReasonCode::PolicyDenied),
                ));
                expect_deny(&input, ReasonCode::PolicyDenied);
            }),
        ),
        (
            "merge_pending_propagation",
            Box::new(|| {
                let first = approval_for("terminal", Approver::HostUser, 200);
                let second = approval_for("terminal", Approver::DeviceOwner, 100);
                let allow = Decision::allow(uniform());
                assert_eq!(
                    merge_decisions(&allow, &Decision::pending(second.clone())),
                    Decision::pending(second.clone())
                );
                assert_eq!(
                    merge_decisions(&Decision::pending(first.clone()), &allow),
                    Decision::pending(first.clone())
                );
                assert_eq!(
                    merge_decisions(
                        &Decision::pending(first.clone()),
                        &Decision::pending(second.clone())
                    ),
                    Decision::pending(second.clone())
                );

                let mut input = DecisionInput::allow("terminal");
                input.conditions.dependencies.push(DependencyInput::active(
                    "core.identity",
                    Decision::pending(second.clone()),
                ));
                expect_pending(&input, &second);
            }),
        ),
    ]
}

const READ_ONLY_TABLE: [(&str, ReadOnlyKind); 10] = [
    ("terminal", ReadOnlyKind::OutputOnly),
    ("media.mic", ReadOnlyKind::InjectBlocked),
    ("clipboard.files", ReadOnlyKind::DownloadOnly),
    ("files.manager", ReadOnlyKind::DownloadOnly),
    ("clipboard.text-image", ReadOnlyKind::DownloadOnly),
    ("app.remote", ReadOnlyKind::ViewOnly),
    ("display.virtual", ReadOnlyKind::ViewOnly),
    ("display.extension", ReadOnlyKind::ViewOnly),
    ("media.camera", ReadOnlyKind::ViewOnly),
    ("session.view-only", ReadOnlyKind::ViewOnly),
];

fn read_only_cells() -> Vec<Cell> {
    READ_ONLY_TABLE
        .iter()
        .map(|&(name, kind)| {
            let label: &'static str =
                Box::leak(format!("read_only_mapping_{name}").into_boxed_str());
            let check: Check = Box::new(move || {
                let id = module(name);
                assert_eq!(read_only_semantics(&id), Some(kind), "module {name}");
                assert_eq!(catalog::read_only_semantics(name), Some(kind));
                assert!(
                    catalog::module_specs().iter().any(|spec| spec.id == name),
                    "module {name} is in the 61-module catalog"
                );

                let mut input = DecisionInput::allow(name);
                input.policy.local = PolicyAction::ReadOnly;
                let expected = Constraints {
                    read_only: true,
                    expires_at: None,
                    subsession_limit: Constraints::UNBOUNDED_SUBSESSION_LIMIT,
                };
                let result = expect_allow(&input, expected);
                assert_eq!(
                    result.layers.policy,
                    LayerStatus::Allow {
                        constraints: expected
                    }
                );
            });
            (label, check)
        })
        .collect()
}

fn snapshot_cells() -> Vec<Cell> {
    vec![
        (
            "snapshot_exception_policy_immediate_deny",
            Box::new(|| {
                let snapshot = Snapshot::capture("terminal", Decision::allow(uniform()), 500);
                let outcome = snapshot
                    .evaluate_exception(SnapshotExceptionKind::PolicyImmediateDeny)
                    .expect("applicable");
                assert_eq!(outcome.decision, Decision::deny(ReasonCode::PolicyDenied));
                assert!(outcome.terminate_subsession);
                assert!(outcome.audit_required);
                assert_eq!(outcome.audit_reason, ReasonCode::PolicyDenied);
                assert!(outcome.core_session_continues);
            }),
        ),
        (
            "snapshot_exception_time_limited_expired",
            Box::new(|| {
                let snapshot = Snapshot::capture(
                    "terminal",
                    Decision::allow(Constraints::time_limited(1_000)),
                    500,
                );
                let outcome = snapshot
                    .evaluate_exception(SnapshotExceptionKind::TimeLimitedExpired)
                    .expect("applicable");
                assert_eq!(outcome.decision, Decision::deny(ReasonCode::PolicyDenied));
                assert!(outcome.terminate_subsession);
                assert!(outcome.audit_required);
                assert_eq!(outcome.audit_reason, ReasonCode::PolicyDenied);
                assert!(outcome.core_session_continues);
            }),
        ),
        (
            "snapshot_exception_approval_expired",
            Box::new(|| {
                let approval = approval_for("terminal", Approver::HostUser, 1_500);
                let snapshot = Snapshot::capture("terminal", Decision::pending(approval), 500);
                let outcome = snapshot
                    .evaluate_exception(SnapshotExceptionKind::ApprovalExpired)
                    .expect("applicable");
                assert_eq!(outcome.decision, Decision::deny(ReasonCode::ApprovalDenied));
                assert!(outcome.terminate_subsession);
                assert!(outcome.audit_required);
                assert_eq!(outcome.audit_reason, ReasonCode::ApprovalDenied);
                assert!(outcome.core_session_continues);
            }),
        ),
        (
            "snapshot_exception_local_runtime_disabled",
            Box::new(|| {
                let snapshot = Snapshot::capture("terminal", Decision::allow(uniform()), 500);
                let outcome = snapshot
                    .evaluate_exception(SnapshotExceptionKind::LocalRuntimeDisabled)
                    .expect("applicable");
                assert_eq!(outcome.decision, Decision::deny(ReasonCode::DisabledLocal));
                assert!(outcome.terminate_subsession);
                assert!(outcome.audit_required);
                assert_eq!(outcome.audit_reason, ReasonCode::DisabledLocal);
                assert!(outcome.core_session_continues);
            }),
        ),
        (
            "snapshot_exception_policy_ttl_expired_matches_stale_semantics",
            Box::new(|| {
                let snapshot = Snapshot::capture("terminal", Decision::allow(uniform()), 500);
                let outcome = snapshot
                    .evaluate_exception(SnapshotExceptionKind::PolicyTtlExpired)
                    .expect("applicable");
                assert_eq!(outcome.decision, Decision::deny(ReasonCode::PolicyDenied));
                assert!(outcome.terminate_subsession);
                assert!(outcome.audit_required);
                assert_eq!(outcome.audit_reason, ReasonCode::PolicyDenied);
                assert!(outcome.core_session_continues);

                // E-08 stale semantics: risky module allow after 72h expiry.
                let mut input = DecisionInput::allow("terminal");
                input.policy.stale = StalePolicyState::ExpiredBeyondRetention;
                let stale = eval(&input);
                assert_eq!(stale.decision, outcome.decision);
                assert_eq!(stale.audit_reason, Some(ReasonCode::PolicyDenied));
                assert!(stale.input_failures.is_empty());

                // Revocation list unsynced for more than 72h, bundle not expired.
                input.policy.stale = StalePolicyState::RevocationStale;
                expect_deny(&input, ReasonCode::PolicyDenied);
            }),
        ),
    ]
}

fn e08_audience_composition() {
    // Audience A allow + audience B deny -> deny policy_denied.
    let mut input = DecisionInput::allow("terminal");
    input.policy.audiences = vec![
        AudiencePolicy::module_action("A", PolicyAction::Allow),
        AudiencePolicy::module_action("B", PolicyAction::Deny),
    ];
    expect_deny(&input, ReasonCode::PolicyDenied);

    // Audience A read_only + audience B/C time_limited 60s/30s:
    // read_only retained with OR and time limit minimized to 30s.
    let base: Timestamp = 1_000;
    let mut input = DecisionInput::allow("terminal");
    input.policy.audiences = vec![
        AudiencePolicy::module_action("A", PolicyAction::ReadOnly),
        AudiencePolicy::module_action(
            "B",
            PolicyAction::TimeLimited {
                expires_at: base + 60,
            },
        ),
        AudiencePolicy::module_action(
            "C",
            PolicyAction::TimeLimited {
                expires_at: base + 30,
            },
        ),
    ];
    let expected = Constraints {
        read_only: true,
        expires_at: Some(base + 30),
        subsession_limit: Constraints::UNBOUNDED_SUBSESSION_LIMIT,
    };
    let result = expect_allow(&input, expected);
    assert_eq!(
        result.layers.policy,
        LayerStatus::Allow {
            constraints: expected
        }
    );

    // Audience A allow, audience B rejected by signature/version/audience
    // verification is not part of the input list; A alone remains.
    let mut input = DecisionInput::allow("terminal");
    input.policy.audiences = vec![AudiencePolicy::module_action("A", PolicyAction::Allow)];
    expect_allow(&input, uniform());

    // Policy tags compose with the module action; tag deny beats module allow.
    let mut input = DecisionInput::allow("terminal");
    let mut bundle = AudiencePolicy::module_action("A", PolicyAction::Allow);
    bundle.tag_actions.push(TagPolicyAction {
        tag: "shell".to_string(),
        action: PolicyAction::Deny,
    });
    input.policy.audiences = vec![bundle];
    expect_deny(&input, ReasonCode::PolicyDenied);
}

fn e08_bundle_omission() {
    // No verified bundle, host local policy allow -> org input allow.
    let input = DecisionInput::allow("terminal");
    assert!(input.policy.audiences.is_empty());
    let result = expect_allow(&input, uniform());
    assert_eq!(result.layers.policy, LayerStatus::allow());

    // Bundle omits the module entry, local policy allow -> allow, no limits.
    let mut input = DecisionInput::allow("terminal");
    input.policy.audiences = vec![AudiencePolicy::omitting("A")];
    expect_allow(&input, uniform());

    // Bundle omits the peer allowlist entry or has an empty list:
    // unrestricted and ANDed with module action.
    let peer = PeerKeyHash::from_bytes([7; 32]);
    let mut input = DecisionInput::allow("terminal");
    input.peer = peer;
    let bundle = AudiencePolicy::module_action("A", PolicyAction::Allow);
    assert!(bundle.allowed_peers.is_empty());
    input.policy.audiences = vec![bundle];
    expect_allow(&input, uniform());

    let mut input = DecisionInput::allow("terminal");
    input.policy.audiences = vec![AudiencePolicy::module_action("A", PolicyAction::Deny)];
    expect_deny(&input, ReasonCode::PolicyDenied);

    // A non-empty allowlist restricts the peer.
    let other = PeerKeyHash::from_bytes([9; 32]);
    let mut input = DecisionInput::allow("terminal");
    input.peer = peer;
    let mut bundle = AudiencePolicy::module_action("A", PolicyAction::Allow);
    bundle.allowed_peers = vec![peer];
    input.policy.audiences = vec![bundle];
    expect_allow(&input, uniform());

    let mut input = DecisionInput::allow("terminal");
    input.peer = peer;
    let mut bundle = AudiencePolicy::module_action("A", PolicyAction::Allow);
    bundle.allowed_peers = vec![other];
    input.policy.audiences = vec![bundle];
    expect_deny(&input, ReasonCode::PolicyDenied);
}

fn e08_multi_failure_priority() {
    // Risky module, audit unavailable, policy deny.
    let mut input = DecisionInput::allow("terminal");
    input.audit = AuditAvailability::Unavailable;
    input.policy.local = PolicyAction::Deny;
    let result = expect_deny(&input, ReasonCode::AuditUnavailable);
    assert_eq!(result.audit_reason, Some(ReasonCode::PolicyDenied));
    assert_eq!(
        result.layers.policy,
        LayerStatus::Deny {
            reason: ReasonCode::PolicyDenied
        }
    );

    // Risky module, audit unavailable, policy allow.
    let mut input = DecisionInput::allow("terminal");
    input.audit = AuditAvailability::Unavailable;
    let result = expect_deny(&input, ReasonCode::AuditUnavailable);
    assert_eq!(result.audit_reason, Some(ReasonCode::AuditUnavailable));

    // Risky module, audit unavailable, policy approval_required.
    let mut input = DecisionInput::allow("terminal");
    input.audit = AuditAvailability::Unavailable;
    input.policy.local = PolicyAction::ApprovalRequired {
        approver: Approver::HostUser,
        expires_at: 1_030,
    };
    let result = expect_deny(&input, ReasonCode::AuditUnavailable);
    assert!(matches!(result.layers.policy, LayerStatus::Pending { .. }));

    // Risky module, audit unavailable, policy read_only / time_limited.
    for action in [
        PolicyAction::ReadOnly,
        PolicyAction::TimeLimited { expires_at: 1_000 },
    ] {
        let mut input = DecisionInput::allow("terminal");
        input.audit = AuditAvailability::Unavailable;
        input.policy.local = action;
        let result = expect_deny(&input, ReasonCode::AuditUnavailable);
        assert_eq!(result.audit_reason, Some(ReasonCode::AuditUnavailable));
    }

    // Risky module, audit unavailable, policy TTL expired allow.
    let mut input = DecisionInput::allow("terminal");
    input.audit = AuditAvailability::Unavailable;
    input.policy.stale = StalePolicyState::ExpiredBeyondRetention;
    let result = expect_deny(&input, ReasonCode::AuditUnavailable);
    assert_eq!(result.audit_reason, Some(ReasonCode::PolicyDenied));
    assert_eq!(
        result.layers.policy,
        LayerStatus::Deny {
            reason: ReasonCode::PolicyDenied
        }
    );

    // Non-risky module, audit unavailable, policy deny.
    let mut input = DecisionInput::allow("session.diagnostics");
    input.audit = AuditAvailability::Unavailable;
    input.policy.local = PolicyAction::Deny;
    let result = expect_deny(&input, ReasonCode::PolicyDenied);
    assert_eq!(result.audit_reason, Some(ReasonCode::PolicyDenied));
    assert!(result.input_failures.is_empty());

    // Non-risky module, audit unavailable, policy allow.
    let mut input = DecisionInput::allow("session.diagnostics");
    input.audit = AuditAvailability::Unavailable;
    let result = expect_allow(&input, uniform());
    assert!(result.input_failures.is_empty());

    // ui.branding, audit unavailable, token absent.
    let mut input = DecisionInput::allow("ui.branding");
    input.audit = AuditAvailability::Unavailable;
    input.entitlement = EntitlementState::Absent;
    let result = expect_deny(&input, ReasonCode::EntitlementRequired);
    assert_eq!(result.audit_reason, Some(ReasonCode::EntitlementRequired));
    assert!(result.input_failures.is_empty());

    // ui.branding, audit unavailable, token expired.
    let mut input = DecisionInput::allow("ui.branding");
    input.audit = AuditAvailability::Unavailable;
    input.entitlement = EntitlementState::Expired;
    let result = expect_deny(&input, ReasonCode::EntitlementExpired);
    assert_eq!(result.audit_reason, Some(ReasonCode::EntitlementExpired));
    assert!(result.input_failures.is_empty());

    // E-08 stale rows beyond the snapshot exception cell.
    let mut input = DecisionInput::allow("terminal");
    input.policy.stale = StalePolicyState::ExpiredWithinRetention;
    expect_allow(&input, uniform());

    input.policy.stale = StalePolicyState::ExpiredBeyondRetention;
    input.policy.local = PolicyAction::Deny;
    expect_deny(&input, ReasonCode::PolicyDenied);

    let mut input = DecisionInput::allow("terminal");
    input.policy.stale = StalePolicyState::ExpiredBeyondRetention;
    input.policy.local = PolicyAction::ReadOnly;
    expect_allow(&input, Constraints::read_only());

    let mut input = DecisionInput::allow("terminal");
    input.policy.stale = StalePolicyState::RevocationStale;
    input.policy.local = PolicyAction::TimeLimited { expires_at: 2_000 };
    expect_allow(&input, Constraints::time_limited(2_000));

    let mut input = DecisionInput::allow("session.diagnostics");
    input.policy.stale = StalePolicyState::ExpiredBeyondRetention;
    input.policy.local = PolicyAction::Deny;
    expect_deny(&input, ReasonCode::PolicyDenied);

    let mut input = DecisionInput::allow("session.diagnostics");
    input.policy.stale = StalePolicyState::ExpiredBeyondRetention;
    expect_allow(&input, uniform());
}

fn e08_cells() -> Vec<Cell> {
    vec![
        (
            "e08_audience_composition",
            Box::new(e08_audience_composition),
        ),
        ("e08_bundle_omission", Box::new(e08_bundle_omission)),
        (
            "e08_multi_failure_priority",
            Box::new(e08_multi_failure_priority),
        ),
    ]
}

fn decision_table() -> Vec<Cell> {
    let mut cells = Vec::new();
    cells.extend(layer_rejection_cells());
    cells.extend(policy_action_cells());
    cells.extend(product_cells());
    cells.extend(input_reason_cells());
    cells.extend(audit_cells());
    cells.extend(merge_algebra_cells());
    cells.extend(read_only_cells());
    cells.extend(snapshot_cells());
    cells.extend(e08_cells());
    cells
}

#[test]
fn decision_table_denominator_43_cells_all_pass() {
    let cells = decision_table();
    assert_eq!(cells.len(), 43);
    assert_eq!(
        cells
            .iter()
            .filter(|(name, _)| name.starts_with("layer_reject_"))
            .count(),
        4
    );
    assert_eq!(
        cells
            .iter()
            .filter(|(name, _)| name.starts_with("policy_action_"))
            .count(),
        4
    );
    assert_eq!(
        cells
            .iter()
            .filter(|(name, _)| name.starts_with("product_"))
            .count(),
        5
    );
    assert_eq!(
        cells
            .iter()
            .filter(|(name, _)| name.starts_with("input_reason_"))
            .count(),
        5
    );
    assert_eq!(
        cells
            .iter()
            .filter(|(name, _)| name.starts_with("audit_"))
            .count(),
        2
    );
    assert_eq!(
        cells
            .iter()
            .filter(|(name, _)| name.starts_with("merge_"))
            .count(),
        5
    );
    assert_eq!(
        cells
            .iter()
            .filter(|(name, _)| name.starts_with("read_only_mapping_"))
            .count(),
        10
    );
    assert_eq!(
        cells
            .iter()
            .filter(|(name, _)| name.starts_with("snapshot_exception_"))
            .count(),
        5
    );
    assert_eq!(
        cells
            .iter()
            .filter(|(name, _)| name.starts_with("e08_"))
            .count(),
        3
    );

    let mut failed = Vec::new();
    for (name, check) in cells {
        let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(check));
        if outcome.is_err() {
            failed.push(name);
        }
    }
    assert!(failed.is_empty(), "failed cells: {failed:?}");
}

fn parse_prd2_appendix_g() -> Vec<(u8, String)> {
    let path = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../docs/prd/PRD-2-protocol.md"
    );
    let text = std::fs::read_to_string(path).expect("read PRD-2");
    let mut in_appendix = false;
    let mut found = Vec::new();
    for line in text.lines() {
        if line.starts_with("## 부록 G.") {
            in_appendix = true;
            continue;
        }
        if in_appendix && line.starts_with("## ") {
            break;
        }
        if !in_appendix {
            continue;
        }
        let trimmed = line.trim();
        if !trimmed.starts_with('|') {
            continue;
        }
        let cells: Vec<&str> = trimmed.split('|').map(str::trim).collect();
        if cells.len() < 6 {
            continue;
        }
        for (value_cell, name_cell) in [(cells[1], cells[2]), (cells[3], cells[4])] {
            let Ok(value) = value_cell.parse::<u8>() else {
                continue;
            };
            let Some(start) = name_cell.find('`') else {
                continue;
            };
            let rest = &name_cell[start + 1..];
            let Some(end) = rest.find('`') else {
                continue;
            };
            found.push((value, rest[..end].to_string()));
        }
    }
    found
}

#[test]
fn reason_codes_match_prd2_appendix_g() {
    let mut parsed = parse_prd2_appendix_g();
    parsed.sort_by_key(|(value, _)| *value);
    assert_eq!(parsed.len(), 14);
    assert_eq!(ReasonCode::ALL.len(), 14);
    for (code, (value, name)) in ReasonCode::ALL.iter().zip(parsed.iter()) {
        assert_eq!(code.as_u8(), *value);
        assert_eq!(code.name(), name);
        assert_eq!(ReasonCode::from_u8(*value), Some(*code));
    }
    assert_eq!(ReasonCode::NO_REASON, 255);
    assert_eq!(ReasonCode::from_u8(0), None);
    assert_eq!(ReasonCode::from_u8(15), None);
    assert_eq!(
        ReasonCode::from_wire_or_temporarily_unavailable(0),
        ReasonCode::TemporarilyUnavailable
    );
    assert_eq!(
        ReasonCode::from_wire_or_temporarily_unavailable(255),
        ReasonCode::TemporarilyUnavailable
    );
}

#[test]
fn display_priority_and_audit_representative_reason_are_separate() {
    let order = ReasonCode::DISPLAY_ORDER;
    assert_eq!(order.len(), 12);
    assert!(order.iter().all(|reason| reason.is_displayed()));
    for pair in order.windows(2) {
        assert!(
            pair[0].display_priority() <= pair[1].display_priority(),
            "display order broken between {:?} and {:?}",
            pair[0],
            pair[1]
        );
    }
    assert!(!ReasonCode::NotIncluded.is_displayed());
    assert!(!ReasonCode::QuotaExceeded.is_displayed());
    assert!(!order.contains(&ReasonCode::NotIncluded));
    assert!(!order.contains(&ReasonCode::QuotaExceeded));

    // Display prefers entitlement over policy; audit prefers policy.
    assert_eq!(
        select_display_reason(&[ReasonCode::PolicyDenied, ReasonCode::EntitlementRequired]),
        Some(ReasonCode::EntitlementRequired)
    );
    assert_eq!(
        audit_representative_reason(&[ReasonCode::EntitlementRequired, ReasonCode::PolicyDenied]),
        Some(ReasonCode::PolicyDenied)
    );

    // Display prefers audit fail-closed over policy; audit keeps policy.
    assert_eq!(
        select_display_reason(&[ReasonCode::PolicyDenied, ReasonCode::AuditUnavailable]),
        Some(ReasonCode::AuditUnavailable)
    );
    assert_eq!(
        audit_representative_reason(&[ReasonCode::AuditUnavailable, ReasonCode::PolicyDenied]),
        Some(ReasonCode::PolicyDenied)
    );

    // Approval is a policy action, so approval_denied is in the audit policy
    // category and beats entitlement and other categories.
    assert_eq!(
        audit_representative_reason(&[ReasonCode::EntitlementRequired, ReasonCode::ApprovalDenied]),
        Some(ReasonCode::ApprovalDenied)
    );
    assert_eq!(
        audit_representative_reason(&[ReasonCode::EntitlementExpired, ReasonCode::ApprovalDenied]),
        Some(ReasonCode::ApprovalDenied)
    );
    assert_eq!(
        audit_representative_reason(&[ReasonCode::PeerUnsupported, ReasonCode::ApprovalDenied]),
        Some(ReasonCode::ApprovalDenied)
    );

    assert_eq!(
        select_display_reason(&[ReasonCode::AuditUnavailable, ReasonCode::DisabledLocal]),
        Some(ReasonCode::DisabledLocal)
    );
    assert_eq!(select_display_reason(&[]), None);
    assert_eq!(audit_representative_reason(&[]), None);
}

#[test]
fn risky_module_set_is_exact() {
    assert_eq!(
        RISKY_MODULES,
        [
            "terminal",
            "files.manager",
            "net.port-forward",
            "automation.mcp",
            "media.mic"
        ]
    );
    for name in RISKY_MODULES {
        assert!(is_risky(name));
    }
    for name in [
        "ui.branding",
        "automation.cli",
        "session.direct",
        "input.gamepad",
    ] {
        assert!(!is_risky(name));
    }
}

#[test]
fn host_controller_merge_keeps_host_deny_final_and_controller_local_final() {
    let host_deny = Decision::deny(ReasonCode::PolicyDenied);
    let controller_allow = Decision::allow(uniform());
    assert_eq!(
        merge_host_controller(ModuleLocation::HostResource, &host_deny, &controller_allow),
        host_deny
    );

    let host_deny = Decision::deny(ReasonCode::PolicyDenied);
    let controller_deny = Decision::deny(ReasonCode::DisabledLocal);
    assert_eq!(
        merge_host_controller(ModuleLocation::HostResource, &host_deny, &controller_deny),
        Decision::deny(ReasonCode::PolicyDenied)
    );

    let host_allow = Decision::allow(Constraints::read_only());
    let controller_allow = Decision::allow(Constraints::time_limited(100));
    assert_eq!(
        merge_host_controller(ModuleLocation::HostResource, &host_allow, &controller_allow),
        Decision::allow(Constraints {
            read_only: true,
            expires_at: Some(100),
            subsession_limit: Constraints::UNBOUNDED_SUBSESSION_LIMIT,
        })
    );

    let host_pending = Decision::pending(approval_for("terminal", Approver::HostUser, 50));
    assert_eq!(
        merge_host_controller(
            ModuleLocation::HostResource,
            &host_pending,
            &controller_allow
        ),
        Decision::pending_with_constraints(
            approval_for("terminal", Approver::HostUser, 50),
            Constraints::time_limited(100)
        )
    );
    assert_eq!(
        merge_host_controller(
            ModuleLocation::HostResource,
            &Decision::allow(uniform()),
            &controller_deny
        ),
        controller_deny
    );

    // Controller local module: controller decision is final even when host denies.
    assert_eq!(
        merge_host_controller(
            ModuleLocation::ControllerLocal,
            &Decision::deny(ReasonCode::PolicyDenied),
            &Decision::allow(uniform())
        ),
        Decision::allow(uniform())
    );
    assert_eq!(
        merge_host_controller(
            ModuleLocation::ControllerLocal,
            &Decision::deny(ReasonCode::PolicyDenied),
            &controller_deny
        ),
        controller_deny
    );
}

#[test]
fn dependency_conditions_exclusion_mapping_and_merge() {
    // build_when false: dependency is excluded and never emits dependency_unavailable.
    let mut input = DecisionInput::allow("terminal");
    input.conditions.dependencies.push(DependencyInput {
        module: module("usb.dock"),
        condition: airhand_module::decision::DependencyCondition::ExcludedByBuildCondition,
        decision: Decision::deny(ReasonCode::DisabledLocal),
    });
    let result = expect_allow(&input, uniform());
    assert!(result.input_failures.is_empty());

    // runtime_when false: dependency is not initiated and the module stays allowed.
    input.conditions.dependencies.clear();
    input
        .conditions
        .dependencies
        .push(DependencyInput::excluded_by_runtime("usb.dock"));
    expect_allow(&input, uniform());

    // Active dependency not included / disabled maps to dependency_unavailable.
    for reason in [ReasonCode::NotIncluded, ReasonCode::DisabledLocal] {
        let mut input = DecisionInput::allow("terminal");
        input.conditions.dependencies.push(DependencyInput::active(
            "core.identity",
            Decision::deny(reason),
        ));
        expect_deny(&input, ReasonCode::DependencyUnavailable);
    }

    // Other active dependency denials keep their own reason.
    for reason in [ReasonCode::PolicyDenied, ReasonCode::PeerUnsupported] {
        let mut input = DecisionInput::allow("terminal");
        input.conditions.dependencies.push(DependencyInput::active(
            "core.identity",
            Decision::deny(reason),
        ));
        expect_deny(&input, reason);
    }

    // Dependency allow constraints merge into the parent allow.
    let mut input = DecisionInput::allow("terminal");
    input.base_constraints = Constraints::unconstrained().with_subsession_limit(8);
    input.conditions.dependencies.push(DependencyInput::active(
        "core.identity",
        Decision::allow(
            Constraints::unconstrained()
                .with_subsession_limit(2)
                .merge(Constraints::read_only()),
        ),
    ));
    expect_allow(
        &input,
        Constraints {
            read_only: true,
            expires_at: None,
            subsession_limit: 2,
        },
    );
}

#[test]
fn read_only_action_on_unsupported_module_is_input_error() {
    for name in ["ui.branding", "automation.mcp", "core.identity"] {
        let mut input = DecisionInput::allow(name);
        input.policy.local = PolicyAction::ReadOnly;
        assert!(read_only_semantics(&module(name)).is_none());
        assert_eq!(
            evaluate(&input).expect_err("read_only unsupported"),
            DecisionError::ReadOnlySemanticsUnsupported {
                module: module(name)
            }
        );
    }

    // time_limited is independent of the read_only mapping table.
    let mut input = DecisionInput::allow("ui.branding");
    input.policy.local = PolicyAction::TimeLimited { expires_at: 500 };
    expect_allow(&input, Constraints::time_limited(500));

    // A read_only tag action is validated for the target module it reaches.
    let mut input = DecisionInput::allow("automation.cli");
    let mut bundle = AudiencePolicy::omitting("A");
    bundle.tag_actions.push(TagPolicyAction {
        tag: "shell".to_string(),
        action: PolicyAction::ReadOnly,
    });
    input.policy.audiences = vec![bundle];
    assert_eq!(
        evaluate(&input).expect_err("shell tag read_only has no mapping"),
        DecisionError::ReadOnlySemanticsUnsupported {
            module: module("automation.cli")
        }
    );
}

#[test]
fn policy_tag_peer_allowlist_and_local_composition() {
    // Tag value maps only to listed modules: capture does not touch terminal.
    let mut input = DecisionInput::allow("terminal");
    let mut bundle = AudiencePolicy::module_action("A", PolicyAction::Allow);
    bundle.tag_actions.push(TagPolicyAction {
        tag: "capture".to_string(),
        action: PolicyAction::Deny,
    });
    input.policy.audiences = vec![bundle];
    expect_allow(&input, uniform());

    // Local allow cannot override an audience deny; local deny beats audience allow.
    let mut input = DecisionInput::allow("terminal");
    input.policy.audiences = vec![AudiencePolicy::module_action("A", PolicyAction::Deny)];
    input.policy.local = PolicyAction::Allow;
    expect_deny(&input, ReasonCode::PolicyDenied);

    let mut input = DecisionInput::allow("terminal");
    input.policy.audiences = vec![AudiencePolicy::module_action("A", PolicyAction::Allow)];
    input.policy.local = PolicyAction::Deny;
    expect_deny(&input, ReasonCode::PolicyDenied);

    // Local constraints merge with audience constraints.
    let mut input = DecisionInput::allow("terminal");
    input.policy.audiences = vec![AudiencePolicy::module_action("A", PolicyAction::ReadOnly)];
    input.policy.local = PolicyAction::TimeLimited { expires_at: 300 };
    expect_allow(
        &input,
        Constraints {
            read_only: true,
            expires_at: Some(300),
            subsession_limit: Constraints::UNBOUNDED_SUBSESSION_LIMIT,
        },
    );

    // Earliest approval expiry wins across audiences and local policy.
    let mut input = DecisionInput::allow("terminal");
    input.policy.audiences = vec![AudiencePolicy::module_action(
        "A",
        PolicyAction::ApprovalRequired {
            approver: Approver::HostUser,
            expires_at: 400,
        },
    )];
    input.policy.local = PolicyAction::ApprovalRequired {
        approver: Approver::DeviceOwner,
        expires_at: 300,
    };
    let expected = approval_for("terminal", Approver::DeviceOwner, 300);
    expect_pending(&input, &expected);
}

#[test]
fn snapshot_exception_input_validation() {
    // Time limit expiry needs an allowed snapshot with an expiry constraint.
    let snapshot = Snapshot::capture("terminal", Decision::allow(uniform()), 500);
    assert_eq!(
        snapshot
            .evaluate_exception(SnapshotExceptionKind::TimeLimitedExpired)
            .expect_err("no time limit"),
        DecisionError::SnapshotExceptionNotApplicable {
            module: module("terminal"),
            kind: SnapshotExceptionKind::TimeLimitedExpired,
        }
    );

    // Approval expiry needs a pending snapshot.
    assert_eq!(
        snapshot
            .evaluate_exception(SnapshotExceptionKind::ApprovalExpired)
            .expect_err("not pending"),
        DecisionError::SnapshotExceptionNotApplicable {
            module: module("terminal"),
            kind: SnapshotExceptionKind::ApprovalExpired,
        }
    );

    // Policy TTL expiry only applies to risky modules with an unconstrained allow.
    let non_risky = Snapshot::capture("session.diagnostics", Decision::allow(uniform()), 500);
    assert_eq!(
        non_risky
            .evaluate_exception(SnapshotExceptionKind::PolicyTtlExpired)
            .expect_err("not risky"),
        DecisionError::SnapshotExceptionNotApplicable {
            module: module("session.diagnostics"),
            kind: SnapshotExceptionKind::PolicyTtlExpired,
        }
    );
    let constrained = Snapshot::capture("terminal", Decision::allow(Constraints::read_only()), 500);
    assert_eq!(
        constrained
            .evaluate_exception(SnapshotExceptionKind::PolicyTtlExpired)
            .expect_err("constrained allow does not transition"),
        DecisionError::SnapshotExceptionNotApplicable {
            module: module("terminal"),
            kind: SnapshotExceptionKind::PolicyTtlExpired,
        }
    );
}

#[test]
fn organization_admin_approver_round_trips() {
    let org_id = airhand_module::identity::OrgId::from_bytes([5; 16]);
    let mut input = DecisionInput::allow("terminal");
    input.policy.local = PolicyAction::ApprovalRequired {
        approver: Approver::OrgAdmin { org_id },
        expires_at: 9_999,
    };
    let expected = approval_for("terminal", Approver::OrgAdmin { org_id }, 9_999);
    expect_pending(&input, &expected);
    assert_eq!(
        Decision::pending(expected.clone()).merge(&Decision::allow(uniform())),
        Decision::pending(expected)
    );
}

#[test]
fn subject_key_round_trips_module_role_peer_and_session() {
    let peer = PeerKeyHash::from_bytes([11; 32]);
    let session_id = SessionId::from_bytes([22; 16]);

    let mut allow_input = DecisionInput::allow("terminal");
    allow_input.role = Role::Controller;
    allow_input.peer = peer;
    allow_input.session_id = session_id;
    let allow = eval(&allow_input);
    assert_eq!(
        allow.subject,
        SubjectKey {
            module: module("terminal"),
            role: Role::Controller,
            peer_key_hash: peer,
            session_id,
        }
    );
    assert_eq!(
        allow.subject,
        SubjectKey::new("terminal", Role::Controller, peer, session_id)
    );

    let mut deny_input = DecisionInput::allow("terminal");
    deny_input.role = Role::Controller;
    deny_input.peer = peer;
    deny_input.session_id = session_id;
    deny_input.included = false;
    let deny = expect_deny(&deny_input, ReasonCode::NotIncluded);
    assert_eq!(deny.subject, allow.subject);

    let mut pending_input = DecisionInput::allow("terminal");
    pending_input.role = Role::Host;
    pending_input.peer = peer;
    pending_input.session_id = session_id;
    pending_input.policy.local = PolicyAction::ApprovalRequired {
        approver: Approver::HostUser,
        expires_at: 1_000,
    };
    let pending = eval(&pending_input);
    assert!(pending.decision.is_pending());
    assert_eq!(
        pending.subject,
        SubjectKey::new("terminal", Role::Host, peer, session_id)
    );
    assert_ne!(pending.subject, allow.subject);

    // Defaults are deterministic for tests and adapter wiring.
    let default_subject = eval(&DecisionInput::allow("terminal")).subject;
    assert_eq!(default_subject.role, Role::Host);
    assert_eq!(default_subject.peer_key_hash, PeerKeyHash::zero());
    assert_eq!(default_subject.session_id, SessionId::from_bytes([0; 16]));
}

#[test]
fn pending_approval_carries_composed_constraints_for_approval_snapshot() {
    // Audience read_only + approval_required retains the read_only constraint.
    let mut input = DecisionInput::allow("terminal");
    input.policy.audiences = vec![
        AudiencePolicy::module_action("A", PolicyAction::ReadOnly),
        AudiencePolicy::module_action(
            "B",
            PolicyAction::ApprovalRequired {
                approver: Approver::HostUser,
                expires_at: 1_000,
            },
        ),
    ];
    let result = eval(&input);
    assert!(result.decision.is_pending());
    assert_eq!(result.pending_constraints, Some(Constraints::read_only()));
    assert_eq!(
        result.layers.policy,
        LayerStatus::Pending {
            approval: approval_for("terminal", Approver::HostUser, 1_000),
            constraints: Constraints::read_only(),
        }
    );

    // Time-limited constraint + approval retains the earliest expiry.
    let mut input = DecisionInput::allow("terminal");
    input.policy.audiences = vec![
        AudiencePolicy::module_action("A", PolicyAction::TimeLimited { expires_at: 2_000 }),
        AudiencePolicy::module_action(
            "B",
            PolicyAction::ApprovalRequired {
                approver: Approver::DeviceOwner,
                expires_at: 1_500,
            },
        ),
    ];
    let result = eval(&input);
    assert!(result.decision.is_pending());
    assert_eq!(
        result.pending_constraints,
        Some(Constraints::time_limited(2_000))
    );

    // Dependency constraints (and the base cap) are retained while pending.
    let mut input = DecisionInput::allow("terminal");
    input.base_constraints = Constraints::unconstrained().with_subsession_limit(8);
    input.policy.local = PolicyAction::ApprovalRequired {
        approver: Approver::HostUser,
        expires_at: 1_000,
    };
    input.conditions.dependencies.push(DependencyInput::active(
        "core.identity",
        Decision::allow(
            Constraints::read_only()
                .with_subsession_limit(2)
                .merge(Constraints::time_limited(900)),
        ),
    ));
    let result = eval(&input);
    assert!(result.decision.is_pending());
    assert_eq!(
        result.pending_constraints,
        Some(Constraints {
            read_only: true,
            expires_at: Some(900),
            subsession_limit: 2,
        })
    );
}

#[test]
fn pending_constraints_merge_across_host_controller_merge() {
    // Host pending: read_only + approval.
    let mut host_input = DecisionInput::allow("terminal");
    host_input.policy.audiences = vec![
        AudiencePolicy::module_action("A", PolicyAction::ReadOnly),
        AudiencePolicy::module_action(
            "B",
            PolicyAction::ApprovalRequired {
                approver: Approver::HostUser,
                expires_at: 200,
            },
        ),
    ];
    let host = eval(&host_input);
    assert_eq!(host.pending_constraints, Some(Constraints::read_only()));
    assert_eq!(
        host.decision.pending_constraints(),
        Some(Constraints::read_only())
    );

    // Controller pending: time_limited + approval with earlier expiry.
    let mut controller_input = DecisionInput::allow("terminal");
    controller_input.policy.audiences = vec![
        AudiencePolicy::module_action("A", PolicyAction::TimeLimited { expires_at: 300 }),
        AudiencePolicy::module_action(
            "B",
            PolicyAction::ApprovalRequired {
                approver: Approver::DeviceOwner,
                expires_at: 100,
            },
        ),
    ];
    let controller = eval(&controller_input);
    assert_eq!(
        controller.pending_constraints,
        Some(Constraints::time_limited(300))
    );

    let expected_constraints = Constraints {
        read_only: true,
        expires_at: Some(300),
        subsession_limit: Constraints::UNBOUNDED_SUBSESSION_LIMIT,
    };
    let expected = Decision::pending_with_constraints(
        approval_for("terminal", Approver::DeviceOwner, 100),
        expected_constraints,
    );

    let merged = merge_host_controller(
        ModuleLocation::HostResource,
        &host.decision,
        &controller.decision,
    );
    assert_eq!(merged, expected);
    assert_eq!(merged.pending_constraints(), Some(expected_constraints));

    // Reversed side order still keeps the earlier approval expiry and merges
    // both pending constraint sets.
    let reversed = merge_host_controller(
        ModuleLocation::HostResource,
        &controller.decision,
        &host.decision,
    );
    assert_eq!(reversed, expected);

    // Pending + Allow merges the allow-side constraints into pending constraints.
    let controller_allow = Decision::allow(Constraints::time_limited(500));
    let merged_allow = merge_decisions(&host.decision, &controller_allow);
    assert_eq!(
        merged_allow,
        Decision::pending_with_constraints(
            approval_for("terminal", Approver::HostUser, 200),
            Constraints {
                read_only: true,
                expires_at: Some(500),
                subsession_limit: Constraints::UNBOUNDED_SUBSESSION_LIMIT,
            }
        )
    );

    // Controller local module keeps the controller pending decision and constraints.
    let controller_local = merge_host_controller(
        ModuleLocation::ControllerLocal,
        &host.decision,
        &controller.decision,
    );
    assert_eq!(controller_local, controller.decision);
    assert_eq!(
        controller_local.pending_constraints(),
        Some(Constraints::time_limited(300))
    );

    // Dependency pending constraints also merge into the parent's pending constraints.
    let mut dep_input = DecisionInput::allow("terminal");
    dep_input.policy.local = PolicyAction::ApprovalRequired {
        approver: Approver::HostUser,
        expires_at: 200,
    };
    dep_input
        .conditions
        .dependencies
        .push(DependencyInput::active(
            "core.identity",
            Decision::pending_with_constraints(
                approval_for("core.identity", Approver::DeviceOwner, 100),
                Constraints::read_only(),
            ),
        ));
    let dep_result = eval(&dep_input);
    assert!(dep_result.decision.is_pending());
    assert_eq!(
        dep_result.pending_constraints,
        Some(Constraints::read_only())
    );
    assert_eq!(
        dep_result.decision,
        Decision::pending_with_constraints(
            approval_for("core.identity", Approver::DeviceOwner, 100),
            Constraints::read_only(),
        )
    );
}
