//! E-03 audit event 4-kind <-> 11-value mapping tests.

use airhand_module::audit::*;
use airhand_module::manifest::ModuleId;
use airhand_module::reason::ReasonCode;

#[test]
fn audit_values_cover_exactly_zero_to_ten() {
    assert_eq!(AuditEventValue::ALL.len(), 11);
    for (expected, event) in AuditEventValue::ALL.into_iter().enumerate() {
        assert_eq!(event.as_u8(), expected as u8);
        assert_eq!(AuditEventValue::from_wire(expected as u8), Some(event));
    }
    assert_eq!(AuditEventValue::from_wire(11), None);
    assert_eq!(AuditEventValue::from_wire(255), None);

    assert_eq!(
        AuditEventValue::ALL.map(AuditEventValue::name),
        [
            "session_start",
            "session_end",
            "module_denied",
            "policy_applied",
            "module_enabled",
            "module_disabled",
            "break_glass",
            "entitlement_failure",
            "file_port_summary",
            "unconfirmed_handshake",
            "chain_anchor",
        ]
    );
}

#[test]
fn audit_kinds_are_the_four_prd1_values() {
    assert_eq!(AuditEventKind::ALL.len(), 4);
    assert_eq!(
        AuditEventKind::ALL.map(AuditEventKind::as_str),
        ["session", "module", "policy", "approval"]
    );
}

#[test]
fn e03_mapping_covers_all_eleven_values() {
    let branding = ModuleId::new("ui.branding");

    let cases = [
        (
            AuditEventValue::SessionStart,
            None,
            None,
            AuditClassification::Kind(AuditEventKind::Session),
        ),
        (
            AuditEventValue::SessionEnd,
            None,
            None,
            AuditClassification::Kind(AuditEventKind::Session),
        ),
        (
            AuditEventValue::ModuleDenied,
            Some(ReasonCode::PolicyDenied),
            Some(&branding),
            AuditClassification::Kind(AuditEventKind::Module),
        ),
        (
            AuditEventValue::ModuleDenied,
            Some(ReasonCode::ApprovalDenied),
            Some(&branding),
            AuditClassification::Kind(AuditEventKind::Approval),
        ),
        (
            AuditEventValue::PolicyApplied,
            None,
            None,
            AuditClassification::Kind(AuditEventKind::Policy),
        ),
        (
            AuditEventValue::ModuleEnabled,
            None,
            Some(&branding),
            AuditClassification::Kind(AuditEventKind::Module),
        ),
        (
            AuditEventValue::ModuleDisabled,
            None,
            Some(&branding),
            AuditClassification::Kind(AuditEventKind::Module),
        ),
        (
            AuditEventValue::BreakGlass,
            None,
            None,
            AuditClassification::Kind(AuditEventKind::Policy),
        ),
        (
            AuditEventValue::EntitlementFailure,
            Some(ReasonCode::EntitlementRequired),
            Some(&branding),
            AuditClassification::Kind(AuditEventKind::Module),
        ),
        (
            AuditEventValue::EntitlementFailure,
            Some(ReasonCode::EntitlementExpired),
            Some(&branding),
            AuditClassification::Kind(AuditEventKind::Module),
        ),
        (
            AuditEventValue::FilePortSummary,
            None,
            None,
            AuditClassification::Kind(AuditEventKind::Session),
        ),
        (
            AuditEventValue::UnconfirmedHandshake,
            None,
            None,
            AuditClassification::Kind(AuditEventKind::Session),
        ),
        (
            AuditEventValue::ChainAnchor,
            None,
            None,
            AuditClassification::StorageInternalAnchor,
        ),
    ];

    for (event, reason, module, expected) in cases {
        assert_eq!(
            classify_audit_event(event, reason, module),
            Ok(expected),
            "unexpected mapping for {:?}",
            event
        );
        assert_eq!(
            expected.kind(),
            match expected {
                AuditClassification::Kind(kind) => Some(kind),
                AuditClassification::StorageInternalAnchor => None,
            }
        );
    }
}

#[test]
fn approval_is_only_value_2_with_reason_5() {
    for event in AuditEventValue::ALL {
        let result = classify_audit_event_str(event, Some(ReasonCode::ApprovalDenied), None);
        match event {
            AuditEventValue::ModuleDenied => {
                assert_eq!(
                    result,
                    Ok(AuditClassification::Kind(AuditEventKind::Approval))
                );
            }
            AuditEventValue::EntitlementFailure => {
                assert_eq!(
                    result,
                    Err(AuditMappingError::EntitlementFailureRequiresBranding { module: None })
                );
            }
            AuditEventValue::ChainAnchor => {
                assert_eq!(
                    result,
                    Err(AuditMappingError::ChainAnchorMustBeInternalRecord {
                        module: None,
                        reason: Some(ReasonCode::ApprovalDenied),
                    })
                );
            }
            other => {
                let classification = result.expect("fixed mapping");
                assert_ne!(
                    classification,
                    AuditClassification::Kind(AuditEventKind::Approval),
                    "{other:?} must not map to approval"
                );
            }
        }
    }

    // Value 2 without reason 5 stays module, never approval.
    for reason in [
        None,
        Some(ReasonCode::PolicyDenied),
        Some(ReasonCode::EntitlementRequired),
    ] {
        assert_eq!(
            classify_audit_event(AuditEventValue::ModuleDenied, reason, None),
            Ok(AuditClassification::Kind(AuditEventKind::Module))
        );
    }
}

#[test]
fn entitlement_failure_is_ui_branding_only_with_reason_6_or_7() {
    let branding = ModuleId::new("ui.branding");
    for reason in [
        ReasonCode::EntitlementRequired,
        ReasonCode::EntitlementExpired,
    ] {
        assert_eq!(
            classify_audit_event(
                AuditEventValue::EntitlementFailure,
                Some(reason),
                Some(&branding),
            ),
            Ok(AuditClassification::Kind(AuditEventKind::Module))
        );
    }

    for reason in [
        None,
        Some(ReasonCode::PolicyDenied),
        Some(ReasonCode::ApprovalDenied),
        Some(ReasonCode::PlatformUnavailable),
    ] {
        assert_eq!(
            classify_audit_event(AuditEventValue::EntitlementFailure, reason, Some(&branding),),
            Err(AuditMappingError::EntitlementFailureRequiresEntitlementReason { reason })
        );
    }

    for module in [
        None,
        Some(ModuleId::new("terminal")),
        Some(ModuleId::new("files.manager")),
    ] {
        assert_eq!(
            classify_audit_event(
                AuditEventValue::EntitlementFailure,
                Some(ReasonCode::EntitlementRequired),
                module.as_ref(),
            ),
            Err(AuditMappingError::EntitlementFailureRequiresBranding {
                module: module.map(|id| id.as_str().to_owned()),
            })
        );
    }
}

#[test]
fn chain_anchor_belongs_to_no_kind_and_is_internal() {
    for module in [None, Some("")] {
        assert_eq!(
            classify_audit_event_wire(10, None, module),
            Ok(AuditClassification::StorageInternalAnchor)
        );
        assert_eq!(
            classify_audit_event_wire(10, None, module).unwrap().kind(),
            None
        );
    }

    assert_eq!(
        classify_audit_event_wire(10, None, Some("terminal")),
        Err(AuditMappingError::ChainAnchorMustBeInternalRecord {
            module: Some("terminal".to_owned()),
            reason: None,
        })
    );
    assert_eq!(
        classify_audit_event_wire(10, Some(ReasonCode::PolicyDenied), None),
        Err(AuditMappingError::ChainAnchorMustBeInternalRecord {
            module: None,
            reason: Some(ReasonCode::PolicyDenied),
        })
    );
    assert_eq!(
        classify_audit_event_wire(11, None, None),
        Err(AuditMappingError::UnknownEventValue(11))
    );
}

#[test]
fn every_kind_is_reachable_and_anchor_is_the_only_kindless_value() {
    let branding = ModuleId::new("ui.branding");
    let mut session = 0;
    let mut module = 0;
    let mut policy = 0;
    let mut approval = 0;
    let mut anchor = 0;

    for event in AuditEventValue::ALL {
        let reason = match event {
            AuditEventValue::EntitlementFailure => Some(ReasonCode::EntitlementRequired),
            _ => None,
        };
        let module_id = match event {
            AuditEventValue::EntitlementFailure => Some(&branding),
            _ => None,
        };
        match classify_audit_event(event, reason, module_id).unwrap() {
            AuditClassification::Kind(AuditEventKind::Session) => session += 1,
            AuditClassification::Kind(AuditEventKind::Module) => module += 1,
            AuditClassification::Kind(AuditEventKind::Policy) => policy += 1,
            AuditClassification::Kind(AuditEventKind::Approval) => approval += 1,
            AuditClassification::StorageInternalAnchor => anchor += 1,
        }
    }
    assert_eq!(session, 4); // 0, 1, 8, 9
    assert_eq!(module, 4); // 2 (non-approval), 4, 5, 7
    assert_eq!(policy, 2); // 3, 6
    assert_eq!(approval, 0); // needs reason 5 on value 2
    assert_eq!(anchor, 1); // 10

    let denied = classify_audit_event(
        AuditEventValue::ModuleDenied,
        Some(ReasonCode::ApprovalDenied),
        None,
    )
    .unwrap();
    assert_eq!(denied, AuditClassification::Kind(AuditEventKind::Approval));
}

#[test]
fn reason_codes_match_prd2_appendix_g_numbers() {
    for (index, reason) in ReasonCode::ALL.into_iter().enumerate() {
        assert_eq!(reason.as_u8(), (index + 1) as u8);
        assert_eq!(ReasonCode::from_u8(reason.as_u8()), Some(reason));
    }
    assert_eq!(ReasonCode::NO_REASON, 255);
    assert_eq!(ReasonCode::from_u8(0), None);
    assert_eq!(ReasonCode::from_u8(15), None);
    assert_eq!(
        ReasonCode::from_wire_or_temporarily_unavailable(99),
        ReasonCode::TemporarilyUnavailable
    );
    assert_eq!(ReasonCode::ApprovalDenied.as_u8(), 5);
    assert_eq!(ReasonCode::EntitlementRequired.as_u8(), 6);
    assert_eq!(ReasonCode::EntitlementExpired.as_u8(), 7);
}
