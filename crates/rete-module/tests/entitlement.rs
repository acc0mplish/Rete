//! M4 `ui.branding` product token format, offline verification and 4th-layer
//! mapping tests (pure core with the deterministic fixture crypto port).

mod common;

use common::{FixtureCrypto, dev_a, org_a, org_b, pk_b, pk_c};
use rete_module::constraints::Constraints;
use rete_module::decision::{
    Decision, DecisionInput, EntitlementEffect, EntitlementState, LayerStatus, entitlement_effect,
    evaluate,
};
use rete_module::entitlement::{
    AbsentReason, ENTITLEMENT_SIGNATURE_DOMAIN, EntitlementVerdict, EntitlementVerifyContext,
    LEGACY_ENTITLEMENT_SIGNATURE_DOMAIN, ProductToken, ProductTokenDraft, ThemeFallback,
    ThemeSelection, TokenError, TokenTarget, TrustedIssuer, resolve_theme_fallback, verify_token,
};
use rete_module::identity::{DeviceId, PublicKey, Signature, derive_key_id};
use rete_module::manifest::GrantId;
use rete_module::reason::ReasonCode;

fn issuer_key() -> PublicKey {
    pk_b()
}

fn issuer_id() -> rete_module::identity::KeyId {
    derive_key_id(&FixtureCrypto, &issuer_key())
}

fn trusted_issuer() -> TrustedIssuer {
    TrustedIssuer::new(&FixtureCrypto, issuer_key())
}

fn other_device() -> DeviceId {
    DeviceId::from_bytes(common::hex_to_array(common::DEV_B_HEX))
}

fn signed_token(target: TokenTarget, issued: u64, expires: u64) -> ProductToken {
    let draft = ProductTokenDraft::ui_branding(target, issued, expires, issuer_id())
        .expect("valid token window");
    let signature = common::fixture_sign(&issuer_key(), &draft.signing_input());
    draft.finish(signature)
}

fn context(now: u64) -> EntitlementVerifyContext {
    EntitlementVerifyContext::new(now, Some(org_a()), Some(dev_a()))
}

fn verify_at(token: &ProductToken, now: u64) -> EntitlementVerdict {
    verify_token(
        &FixtureCrypto,
        Some(token.to_cbor().as_slice()),
        &context(now),
        &[trusted_issuer()],
    )
}

fn uint_bytes(value: u64) -> Vec<u8> {
    match value {
        0..=23 => vec![value as u8],
        24..=0xff => vec![0x18, value as u8],
        0x100..=0xffff => {
            let mut out = vec![0x19];
            out.extend_from_slice(&(value as u16).to_be_bytes());
            out
        }
        _ => {
            let mut out = vec![0x1a];
            out.extend_from_slice(&(value as u32).to_be_bytes());
            out
        }
    }
}

fn raw_token(
    grant: &str,
    type_code: u8,
    target_id: [u8; 16],
    issued: u64,
    expires: u64,
    issuer: [u8; 16],
    signature: [u8; 64],
) -> Vec<u8> {
    let mut out = vec![0x87];
    out.push(0x60 | grant.len() as u8);
    out.extend_from_slice(grant.as_bytes());
    out.push(type_code);
    out.push(0x50);
    out.extend_from_slice(&target_id);
    out.extend_from_slice(&uint_bytes(issued));
    out.extend_from_slice(&uint_bytes(expires));
    out.push(0x50);
    out.extend_from_slice(&issuer);
    out.push(0x58);
    out.push(64);
    out.extend_from_slice(&signature);
    out
}

#[test]
fn token_roundtrip_and_signing_input_domain() {
    let token = signed_token(TokenTarget::Org(org_a()), 100, 200);
    let cbor = token.to_cbor();
    // Canonical CBOR array(7).
    assert_eq!(cbor[0], 0x87);
    assert_eq!(ProductToken::from_cbor(&cbor).unwrap(), token);

    let signing_input = token.signing_input();
    let prefix = format!("{ENTITLEMENT_SIGNATURE_DOMAIN}\0");
    assert!(signing_input.starts_with(prefix.as_bytes()));
    let length_offset = prefix.len();
    let body_len = u32::from_be_bytes(
        signing_input[length_offset..length_offset + 4]
            .try_into()
            .unwrap(),
    ) as usize;
    let body = &signing_input[length_offset + 4..];
    assert_eq!(body.len(), body_len);
    assert_eq!(body[0], 0x86, "signed body is CBOR array(6)");
    assert!(!body.contains(&0x87), "array header is rewritten to 6");

    // Non-canonical array header for length 7 (0x98 0x07).
    let mut non_canonical = vec![0x98, 0x07];
    non_canonical.extend_from_slice(&cbor[1..]);
    assert_eq!(
        ProductToken::from_cbor(&non_canonical),
        Err(TokenError::InvalidEncoding)
    );

    // Trailing bytes are rejected.
    let mut trailing = cbor.clone();
    trailing.push(0x00);
    assert_eq!(
        ProductToken::from_cbor(&trailing),
        Err(TokenError::InvalidEncoding)
    );
}

#[test]
fn token_rejects_unsupported_grant_target_type_and_window() {
    let mut wrong_grant = signed_token(TokenTarget::Device(dev_a()), 100, 200);
    wrong_grant.grant = GrantId::new("ui.other");
    assert_eq!(
        ProductToken::from_cbor(&wrong_grant.to_cbor()),
        Err(TokenError::UnsupportedGrant)
    );

    let issuer = *issuer_id().as_bytes();
    let bytes = raw_token("ui.branding", 2, [0; 16], 1, 2, issuer, [0; 64]);
    assert_eq!(
        ProductToken::from_cbor(&bytes),
        Err(TokenError::InvalidTargetType(2))
    );

    let bytes = raw_token("ui.branding", 0, [0; 16], 5, 1, issuer, [0; 64]);
    assert_eq!(
        ProductToken::from_cbor(&bytes),
        Err(TokenError::InvalidValidityWindow)
    );
    assert_eq!(
        ProductTokenDraft::ui_branding(TokenTarget::Org(org_a()), 5, 1, issuer_id()).unwrap_err(),
        TokenError::InvalidValidityWindow
    );

    // Non-canonical integer encoding for issued=1 (0x18 0x01).
    let mut non_canonical = raw_token("ui.branding", 0, [0; 16], 1, 2, issuer, [0; 64]);
    // Replace the single 0x01 issued byte after the target bstr with 0x18 0x01.
    let issued_offset = 1 + 1 + "ui.branding".len() + 1 + 1 + 16;
    assert_eq!(non_canonical[issued_offset], 0x01);
    non_canonical.splice(issued_offset..issued_offset + 1, [0x18, 0x01]);
    assert_eq!(
        ProductToken::from_cbor(&non_canonical),
        Err(TokenError::InvalidEncoding)
    );

    // Wrong grant string in raw CBOR.
    let bytes = raw_token("ui.other", 0, [0; 16], 1, 2, issuer, [0; 64]);
    assert_eq!(
        ProductToken::from_cbor(&bytes),
        Err(TokenError::UnsupportedGrant)
    );
}

#[test]
fn legacy_entitlement_domain_is_accepted_for_one_major() {
    assert_eq!(ENTITLEMENT_SIGNATURE_DOMAIN, "rete-entitlement-v1");
    assert_eq!(
        LEGACY_ENTITLEMENT_SIGNATURE_DOMAIN,
        "airhand-entitlement-v1"
    );
    let draft = ProductTokenDraft::ui_branding(TokenTarget::Org(org_a()), 100, 200, issuer_id())
        .expect("valid token window");
    let legacy_input = draft.signing_input_with_domain(LEGACY_ENTITLEMENT_SIGNATURE_DOMAIN);
    assert!(legacy_input.starts_with(b"airhand-entitlement-v1\0"));
    let token = draft.finish(common::fixture_sign(&issuer_key(), &legacy_input));
    assert_eq!(
        verify_at(&token, 150),
        EntitlementVerdict::Valid(token.clone())
    );
    // A signature over a different domain is still rejected.
    let bad = ProductTokenDraft::ui_branding(TokenTarget::Org(org_a()), 100, 200, issuer_id())
        .expect("valid token window")
        .finish(common::fixture_sign(
            &issuer_key(),
            b"rete-update-v1\0other",
        ));
    assert_eq!(
        verify_at(&bad, 150),
        EntitlementVerdict::Absent(AbsentReason::InvalidSignature)
    );
}

#[test]
fn valid_token_matches_org_or_device_targets() {
    let org_token = signed_token(TokenTarget::Org(org_a()), 100, 200);
    assert_eq!(
        verify_at(&org_token, 150),
        EntitlementVerdict::Valid(org_token.clone())
    );

    let device_token = signed_token(TokenTarget::Device(dev_a()), 100, 200);
    assert_eq!(
        verify_at(&device_token, 150),
        EntitlementVerdict::Valid(device_token.clone())
    );

    // Org token does not match another organization or an unregistered local
    // organization; it never matches a device ID.
    let wrong_org = EntitlementVerifyContext::new(150, Some(org_b()), Some(dev_a()));
    assert_eq!(
        verify_token(
            &FixtureCrypto,
            Some(&org_token.to_cbor()),
            &wrong_org,
            &[trusted_issuer()],
        ),
        EntitlementVerdict::Absent(AbsentReason::TargetMismatch)
    );
    let no_org = EntitlementVerifyContext::new(150, None, Some(dev_a()));
    assert_eq!(
        verify_token(
            &FixtureCrypto,
            Some(&org_token.to_cbor()),
            &no_org,
            &[trusted_issuer()],
        ),
        EntitlementVerdict::Absent(AbsentReason::TargetMismatch)
    );

    let wrong_device = EntitlementVerifyContext::new(150, Some(org_a()), Some(dev_a()));
    let other_device_token = signed_token(TokenTarget::Device(other_device()), 100, 200);
    assert_eq!(
        verify_token(
            &FixtureCrypto,
            Some(&other_device_token.to_cbor()),
            &wrong_device,
            &[trusted_issuer()],
        ),
        EntitlementVerdict::Absent(AbsentReason::TargetMismatch)
    );
    let no_device = EntitlementVerifyContext::new(150, Some(org_a()), None);
    assert_eq!(
        verify_token(
            &FixtureCrypto,
            Some(&device_token.to_cbor()),
            &no_device,
            &[trusted_issuer()],
        ),
        EntitlementVerdict::Absent(AbsentReason::TargetMismatch)
    );
}

#[test]
fn expiry_and_not_yet_valid_boundaries() {
    let token = signed_token(TokenTarget::Org(org_a()), 100, 200);
    assert_eq!(
        verify_at(&token, 100),
        EntitlementVerdict::Valid(token.clone()),
        "now == issued is valid"
    );
    assert_eq!(
        verify_at(&token, 200),
        EntitlementVerdict::Valid(token.clone()),
        "now == expires is valid"
    );
    assert_eq!(
        verify_at(&token, 201),
        EntitlementVerdict::Expired(token.clone())
    );
    assert_eq!(
        verify_at(&token, 99),
        EntitlementVerdict::Absent(AbsentReason::NotYetValid)
    );

    // A signature failure on an expired token is absent, not expired.
    let mut tampered = token.clone();
    let mut sig = *tampered.signature.as_bytes();
    sig[0] ^= 0x01;
    tampered.signature = Signature::from_bytes(sig);
    assert_eq!(
        verify_at(&tampered, 201),
        EntitlementVerdict::Absent(AbsentReason::InvalidSignature)
    );

    // An expired token with a mismatched target or unknown issuer maps to
    // absent, not expired.
    let wrong_target = EntitlementVerifyContext::new(201, Some(org_b()), Some(dev_a()));
    assert_eq!(
        verify_token(
            &FixtureCrypto,
            Some(&token.to_cbor()),
            &wrong_target,
            &[trusted_issuer()]
        ),
        EntitlementVerdict::Absent(AbsentReason::TargetMismatch)
    );
    assert_eq!(
        verify_token(&FixtureCrypto, Some(&token.to_cbor()), &context(201), &[]),
        EntitlementVerdict::Absent(AbsentReason::UnknownIssuer)
    );
}

#[test]
fn trusted_issuer_rotation_accepts_second_issuer() {
    let other_key = pk_c();
    let other_id = derive_key_id(&FixtureCrypto, &other_key);
    let draft = ProductTokenDraft::ui_branding(TokenTarget::Org(org_a()), 100, 200, other_id)
        .expect("valid token window");
    let signature = common::fixture_sign(&other_key, &draft.signing_input());
    let token = draft.finish(signature);
    let issuers = [
        trusted_issuer(),
        TrustedIssuer::new(&FixtureCrypto, other_key),
    ];
    assert_eq!(
        verify_token(
            &FixtureCrypto,
            Some(&token.to_cbor()),
            &context(150),
            &issuers
        ),
        EntitlementVerdict::Valid(token)
    );
}

#[test]
fn absent_cases_cover_signature_issuer_and_encoding() {
    let token = signed_token(TokenTarget::Org(org_a()), 100, 200);
    let bytes = token.to_cbor();

    assert_eq!(
        verify_token(&FixtureCrypto, None, &context(150), &[trusted_issuer()]),
        EntitlementVerdict::Absent(AbsentReason::NoToken)
    );
    assert_eq!(
        verify_token(
            &FixtureCrypto,
            Some(&[]),
            &context(150),
            &[trusted_issuer()]
        ),
        EntitlementVerdict::Absent(AbsentReason::NoToken)
    );
    assert_eq!(
        verify_token(
            &FixtureCrypto,
            Some(&[0x00, 0x01]),
            &context(150),
            &[trusted_issuer()]
        ),
        EntitlementVerdict::Absent(AbsentReason::InvalidToken)
    );

    let mut tampered = token.clone();
    let mut sig = *tampered.signature.as_bytes();
    sig[63] ^= 0x80;
    tampered.signature = Signature::from_bytes(sig);
    assert_eq!(
        verify_token(
            &FixtureCrypto,
            Some(&tampered.to_cbor()),
            &context(150),
            &[trusted_issuer()]
        ),
        EntitlementVerdict::Absent(AbsentReason::InvalidSignature)
    );

    assert_eq!(
        verify_token(&FixtureCrypto, Some(&bytes), &context(150), &[]),
        EntitlementVerdict::Absent(AbsentReason::UnknownIssuer)
    );

    let mismatched = TrustedIssuer::from_parts(issuer_id(), pk_c());
    assert_eq!(
        verify_token(&FixtureCrypto, Some(&bytes), &context(150), &[mismatched]),
        EntitlementVerdict::Absent(AbsentReason::IssuerKeyIdMismatch)
    );
}

#[test]
fn reason_mapping_and_default_theme_fallback_are_session_safe() {
    let valid = signed_token(TokenTarget::Org(org_a()), 100, 200);
    let expired = valid.clone();
    let verdicts = [
        (
            verify_at(&valid, 150),
            EntitlementState::Valid,
            None,
            Decision::allow(Constraints::unconstrained()),
        ),
        (
            verify_at(&valid, 201),
            EntitlementState::Expired,
            Some(ReasonCode::EntitlementExpired),
            Decision::deny(ReasonCode::EntitlementExpired),
        ),
        (
            verify_token(&FixtureCrypto, None, &context(150), &[trusted_issuer()]),
            EntitlementState::Absent,
            Some(ReasonCode::EntitlementRequired),
            Decision::deny(ReasonCode::EntitlementRequired),
        ),
    ];

    let no_token = verify_token(&FixtureCrypto, None, &context(150), &[trusted_issuer()]);
    assert_eq!(no_token.state(), EntitlementState::Absent);
    assert_eq!(
        no_token.reason_code(),
        Some(ReasonCode::EntitlementRequired)
    );
    assert_eq!(no_token.absent_reason(), Some(AbsentReason::NoToken));
    assert!(no_token.token().is_none());
    assert!(!no_token.is_valid());

    for (verdict, expected_state, expected_reason, expected_decision) in verdicts {
        assert_eq!(verdict.state(), expected_state);
        assert_eq!(verdict.reason_code(), expected_reason);

        let fallback: ThemeFallback = resolve_theme_fallback(expected_state);
        assert_eq!(
            fallback.selection,
            match expected_state {
                EntitlementState::Valid => ThemeSelection::Branding,
                _ => ThemeSelection::Default,
            }
        );
        assert_eq!(fallback.reason, expected_reason);
        assert_eq!(fallback.effect, entitlement_effect(expected_state));
        assert_eq!(
            fallback.effect,
            EntitlementEffect {
                default_theme: expected_state != EntitlementState::Valid,
                cuts_session: false,
                cuts_connection: false,
                cuts_other_modules: false,
            }
        );

        let mut branding = DecisionInput::allow("ui.branding");
        branding.entitlement = expected_state;
        let evaluation = evaluate(&branding).unwrap();
        assert_eq!(evaluation.decision, expected_decision);
        assert_eq!(evaluation.display_reason, expected_reason);
        assert_eq!(evaluation.audit_reason, expected_reason);
        if expected_state != EntitlementState::Valid {
            assert_eq!(
                evaluation.layers.entitlement,
                LayerStatus::Deny {
                    reason: expected_reason.unwrap(),
                }
            );
        }

        // Other modules ignore the entitlement layer entirely.
        let mut terminal = DecisionInput::allow("terminal");
        terminal.entitlement = expected_state;
        let terminal_eval = evaluate(&terminal).unwrap();
        assert_eq!(terminal_eval.layers.entitlement, LayerStatus::allow());
        assert!(
            matches!(terminal_eval.decision, Decision::Allow { .. }),
            "entitlement state must not affect terminal"
        );
    }

    // The expired token fixture is genuinely expired.
    let expired_verdict = verify_at(&expired, 201);
    assert!(matches!(expired_verdict, EntitlementVerdict::Expired(_)));
    assert_eq!(
        expired_verdict.reason_code(),
        Some(ReasonCode::EntitlementExpired)
    );
}
