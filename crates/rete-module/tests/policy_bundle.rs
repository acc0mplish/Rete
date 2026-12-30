//! M1 policy bundle verification, E-05 deny/stale/composition semantics and
//! immediate deny/kill integration tests.

mod common;

use common::{
    FixtureCrypto, NOW, dev_a, fixture_sign, group_a_eng, org_a, org_b, pin_for, pk_b,
    signed_fixture_proof,
};
use rete_module::constraints::Constraints;
use rete_module::decision::{AuditAvailability, Decision, EntitlementState};
use rete_module::identity::{
    DeviceId, GroupId, KeyId, OrgPin, RegistrationVerifyContext, derive_key_id,
    verify_registration_proof,
};
use rete_module::manifest::ReadOnlyKind;
use rete_module::policy::{
    ApplyPhase, BundleAction, BundleError, EvaluationPhase, ImmediateDenyEnforcer,
    LocalPolicyAction, POLICY_SIGNATURE_DOMAIN, PolicyBundle, PolicyEnforcementRequest,
    PolicyEvaluationRequest, PolicyKillDirective, PolicyRejection, PolicyStore,
    PolicyVerifyContext, ReceiveOutcome, RevocationInput, verify_policy_bundle,
};
use rete_module::reason::ReasonCode;

fn issuer() -> KeyId {
    derive_key_id(&FixtureCrypto, &pk_b())
}

fn pin() -> OrgPin {
    pin_for(org_a(), pk_b())
}

fn audience() -> [u8; 16] {
    *dev_a().as_bytes()
}

fn base_bundle(version: u64, now: u64) -> PolicyBundle {
    PolicyBundle::new(
        org_a(),
        audience(),
        version,
        now.saturating_sub(10),
        now.saturating_add(1_000),
        issuer(),
        ApplyPhase::Immediate,
    )
}

fn signed(mut bundle: PolicyBundle) -> PolicyBundle {
    let signature = fixture_sign(&pk_b(), &bundle.signing_input());
    bundle.set_signature(signature);
    bundle
}

fn signed_bytes(bundle: PolicyBundle) -> Vec<u8> {
    signed(bundle).to_cbor()
}

fn context<'a>(now: u64, groups: &'a [GroupId], pin: &'a OrgPin) -> PolicyVerifyContext<'a> {
    PolicyVerifyContext::new(now, org_a(), dev_a(), groups, pin)
}

fn verify_at(
    bytes: &[u8],
    now: u64,
    last: u64,
    revocation: &RevocationInput,
) -> Result<rete_module::policy::VerifiedPolicyBundle, PolicyRejection> {
    let pin = pin();
    let groups = [];
    verify_policy_bundle(
        &FixtureCrypto,
        bytes,
        &context(now, &groups, &pin),
        |_| last,
        revocation,
    )
}

fn receive_at(
    store: &mut PolicyStore,
    bytes: &[u8],
    now: u64,
    revocation: &RevocationInput,
) -> ReceiveOutcome {
    let pin = pin();
    let groups = [];
    store.receive(
        &FixtureCrypto,
        &context(now, &groups, &pin),
        bytes,
        revocation,
    )
}

fn receive_with_groups(
    store: &mut PolicyStore,
    bytes: &[u8],
    now: u64,
    revocation: &RevocationInput,
    groups: &[GroupId],
) -> ReceiveOutcome {
    let pin = pin();
    store.receive(
        &FixtureCrypto,
        &context(now, groups, &pin),
        bytes,
        revocation,
    )
}

fn group_ids(audiences: &[[u8; 16]]) -> Vec<GroupId> {
    audiences
        .iter()
        .map(|audience| GroupId::from_bytes(*audience))
        .collect()
}

fn request<'a>(
    now: u64,
    module: &'a str,
    revocation: &'a RevocationInput,
) -> PolicyEvaluationRequest<'a> {
    PolicyEvaluationRequest {
        now,
        device_id: dev_a(),
        module,
        phase: EvaluationPhase::NextSession,
        local_policy: LocalPolicyAction::Allow,
        peer_id: None,
        revocation,
        audit: AuditAvailability::Available,
        entitlement: EntitlementState::Valid,
    }
}

fn deny_reason(result: &rete_module::decision::Evaluation) -> ReasonCode {
    match &result.decision {
        Decision::Deny { reason } => *reason,
        other => panic!("expected deny, got {other:?}"),
    }
}

fn allow_constraints(result: &rete_module::decision::Evaluation) -> Constraints {
    match &result.decision {
        Decision::Allow { constraints } => *constraints,
        other => panic!("expected allow, got {other:?}"),
    }
}

// --- Raw canonical CBOR helpers for malformed bundle cases -----------------

fn raw_header(major: u8, value: u64) -> Vec<u8> {
    let prefix = major << 5;
    if value < 24 {
        vec![prefix | value as u8]
    } else if value <= u8::MAX as u64 {
        vec![prefix | 24, value as u8]
    } else if value <= u16::MAX as u64 {
        let mut out = vec![prefix | 25];
        out.extend_from_slice(&(value as u16).to_be_bytes());
        out
    } else if value <= u32::MAX as u64 {
        let mut out = vec![prefix | 26];
        out.extend_from_slice(&(value as u32).to_be_bytes());
        out
    } else {
        let mut out = vec![prefix | 27];
        out.extend_from_slice(&value.to_be_bytes());
        out
    }
}

fn raw_uint(value: u64) -> Vec<u8> {
    raw_header(0, value)
}

fn raw_bytes(value: &[u8]) -> Vec<u8> {
    let mut out = raw_header(2, value.len() as u64);
    out.extend_from_slice(value);
    out
}

fn raw_text(value: &str) -> Vec<u8> {
    let mut out = raw_header(3, value.len() as u64);
    out.extend_from_slice(value.as_bytes());
    out
}

fn raw_array(items: &[Vec<u8>]) -> Vec<u8> {
    let mut out = raw_header(4, items.len() as u64);
    for item in items {
        out.extend_from_slice(item);
    }
    out
}

fn raw_map(entries: &[(Vec<u8>, Vec<u8>)]) -> Vec<u8> {
    let mut out = raw_header(5, entries.len() as u64);
    for (key, value) in entries {
        out.extend_from_slice(key);
        out.extend_from_slice(value);
    }
    out
}

fn raw_bundle_elements() -> Vec<Vec<u8>> {
    vec![
        raw_bytes(org_a().as_bytes()),
        raw_bytes(&audience()),
        raw_uint(1),
        raw_uint(100),
        raw_uint(10_000),
        raw_map(&[]),
        raw_map(&[]),
        raw_map(&[]),
        raw_map(&[]),
        raw_map(&[]),
        raw_bytes(issuer().as_bytes()),
        raw_map(&[]),
        raw_uint(0),
        raw_bytes(&[0u8; 64]),
    ]
}

fn assemble_bundle(elements: &[Vec<u8>]) -> Vec<u8> {
    raw_array(elements)
}

// --- Canonical CBOR and format strictness ----------------------------------

#[test]
fn canonical_cbor_rejects_noncanonical_trailing_truncated_and_wrong_arity() {
    let valid = signed_bytes(base_bundle(1, NOW));
    assert!(PolicyBundle::from_cbor(&valid).is_ok());

    // Non-canonical outer array header: array(14) as 0x98 0x0e.
    let mut noncanonical_array = vec![0x98, 0x0e];
    noncanonical_array.extend_from_slice(&valid[1..]);
    assert!(PolicyBundle::from_cbor(&noncanonical_array).is_err());

    // Indefinite-length array.
    let mut indefinite = vec![0x9f];
    indefinite.extend_from_slice(&valid[1..]);
    assert!(PolicyBundle::from_cbor(&indefinite).is_err());

    // Trailing byte.
    let mut trailing = valid.clone();
    trailing.push(0x00);
    assert_eq!(
        PolicyBundle::from_cbor(&trailing),
        Err(BundleError::InvalidEncoding)
    );

    // Truncated.
    assert!(PolicyBundle::from_cbor(&valid[..valid.len() - 1]).is_err());

    // Wrong arity: 15 elements and 13 elements.
    let mut fifteen = raw_bundle_elements();
    fifteen.push(raw_uint(0));
    assert!(PolicyBundle::from_cbor(&assemble_bundle(&fifteen)).is_err());
    let thirteen = raw_bundle_elements();
    assert!(PolicyBundle::from_cbor(&assemble_bundle(&thirteen[..13])).is_err());
}

#[test]
fn canonical_cbor_rejects_noncanonical_int_null_and_map_order_or_duplicates() {
    // u64 value 5 encoded non-canonically as 0x18 0x05.
    let mut elements = raw_bundle_elements();
    elements[2] = vec![0x18, 0x05];
    assert!(PolicyBundle::from_cbor(&assemble_bundle(&elements)).is_err());

    // null in a typed element position.
    let mut elements = raw_bundle_elements();
    elements[13] = vec![0xf6];
    assert!(PolicyBundle::from_cbor(&assemble_bundle(&elements)).is_err());

    // Map keys out of canonical order ("media.mic" encoded length 10 before
    // "terminal" encoded length 9).
    let mut elements = raw_bundle_elements();
    elements[5] = raw_map(&[
        (raw_text("media.mic"), raw_uint(0)),
        (raw_text("terminal"), raw_uint(0)),
    ]);
    assert!(PolicyBundle::from_cbor(&assemble_bundle(&elements)).is_err());

    // Duplicate map key.
    let mut elements = raw_bundle_elements();
    elements[5] = raw_map(&[
        (raw_text("terminal"), raw_uint(0)),
        (raw_text("terminal"), raw_uint(1)),
    ]);
    assert!(PolicyBundle::from_cbor(&assemble_bundle(&elements)).is_err());

    // Non-canonical inner fixed-setting array header (array 2 as 0x98 0x02).
    let mut elements = raw_bundle_elements();
    let mut value = vec![0x98, 0x02];
    value.extend_from_slice(&raw_text("true"));
    value.extend_from_slice(&raw_text("locked"));
    elements[6] = raw_map(&[(raw_text("remote_terminal"), value)]);
    assert!(PolicyBundle::from_cbor(&assemble_bundle(&elements)).is_err());

    // Unknown action tag in policy_tags and wrong action byte.
    let mut elements = raw_bundle_elements();
    elements[7] = raw_map(&[(raw_text("bogus"), raw_uint(1))]);
    assert!(PolicyBundle::from_cbor(&assemble_bundle(&elements)).is_err());

    let mut elements = raw_bundle_elements();
    elements[5] = raw_map(&[(raw_text("terminal"), raw_uint(5))]);
    assert_eq!(
        PolicyBundle::from_cbor(&assemble_bundle(&elements)),
        Err(BundleError::InvalidAction(5))
    );

    let mut elements = raw_bundle_elements();
    elements[12] = raw_uint(2);
    assert_eq!(
        PolicyBundle::from_cbor(&assemble_bundle(&elements)),
        Err(BundleError::InvalidApplyPhase(2))
    );

    // Read-only kind outside 0..=3 and time limit outside u32.
    let mut elements = raw_bundle_elements();
    elements[5] = raw_map(&[(raw_text("terminal"), raw_uint(3))]);
    elements[8] = raw_map(&[(raw_text("terminal"), raw_uint(4))]);
    assert_eq!(
        PolicyBundle::from_cbor(&assemble_bundle(&elements)),
        Err(BundleError::InvalidReadOnlyKind(4))
    );
    let mut elements = raw_bundle_elements();
    elements[5] = raw_map(&[(raw_text("terminal"), raw_uint(4))]);
    elements[9] = raw_map(&[(raw_text("terminal"), raw_uint(u64::from(u32::MAX) + 1))]);
    assert_eq!(
        PolicyBundle::from_cbor(&assemble_bundle(&elements)),
        Err(BundleError::InvalidTimeLimit(u64::from(u32::MAX) + 1))
    );
}

#[test]
fn validator_enforces_unknown_module_tag_setting_and_constraint_consistency() {
    let mut bundle = base_bundle(1, NOW);
    bundle.set_module_action("no.such-module", BundleAction::Allow);
    assert_eq!(
        bundle.validate(),
        Err(BundleError::UnknownModule("no.such-module".into()))
    );

    let mut bundle = base_bundle(1, NOW);
    bundle.set_policy_tag("unknown-tag", BundleAction::Deny);
    assert_eq!(
        bundle.validate(),
        Err(BundleError::UnknownTag("unknown-tag".into()))
    );

    let mut bundle = base_bundle(1, NOW);
    bundle.set_fixed_setting("no_such_setting", "1", "locked");
    assert_eq!(
        bundle.validate(),
        Err(BundleError::UnknownFixedSettingKey(
            "no_such_setting".into()
        ))
    );

    // settings_schema None module rejects any fixed setting key.
    let mut bundle = base_bundle(1, NOW);
    bundle.set_fixed_setting("remote_terminal", "true", "locked");
    bundle.set_module_action("media.mic", BundleAction::Allow);
    assert!(bundle.validate().is_ok());
    let mut bad_value = bundle.clone();
    bad_value.set_fixed_setting("remote_terminal", "yes", "locked");
    assert_eq!(
        bad_value.validate(),
        Err(BundleError::InvalidFixedSettingValue(
            "remote_terminal".into()
        ))
    );
    let mut bad_int = base_bundle(1, NOW);
    bad_int.set_fixed_setting("remote_terminal", "01", "locked");
    assert!(bad_int.validate().is_err());
    let mut bad_len = base_bundle(1, NOW);
    bad_len.set_fixed_setting("no_such_setting", &"x".repeat(300), "locked");
    assert!(bad_len.validate().is_err());

    // read_only declared for terminal requires matching OutputOnly = 0.
    let mut bundle = base_bundle(1, NOW);
    bundle.set_module_action("terminal", BundleAction::ReadOnly);
    assert_eq!(
        bundle.validate(),
        Err(BundleError::MissingConstraint {
            kind: "read_only",
            module: "terminal".into()
        })
    );
    bundle.set_read_only_kind("terminal", ReadOnlyKind::OutputOnly);
    assert!(bundle.validate().is_ok());
    let mut mismatch = bundle.clone();
    mismatch.set_read_only_kind("terminal", ReadOnlyKind::ViewOnly);
    assert!(matches!(
        mismatch.validate(),
        Err(BundleError::ReadOnlyKindMismatch { .. })
    ));
    let mut extra = base_bundle(1, NOW);
    extra.set_read_only_kind("terminal", ReadOnlyKind::OutputOnly);
    assert_eq!(
        extra.validate(),
        Err(BundleError::ExtraConstraint {
            kind: "read_only",
            module: "terminal".into()
        })
    );

    // read_only for a module with no semantics table is a mismatch.
    let mut bundle = base_bundle(1, NOW);
    bundle.set_module_action("session.diagnostics", BundleAction::ReadOnly);
    bundle.set_read_only_kind("session.diagnostics", ReadOnlyKind::OutputOnly);
    assert!(matches!(
        bundle.validate(),
        Err(BundleError::ReadOnlyKindMismatch { expected: None, .. })
    ));

    // time_limited requires a positive entry and no extra entries.
    let mut bundle = base_bundle(1, NOW);
    bundle.set_module_action("terminal", BundleAction::TimeLimited);
    assert_eq!(
        bundle.validate(),
        Err(BundleError::MissingConstraint {
            kind: "time_limited",
            module: "terminal".into()
        })
    );
    bundle.set_time_limited_secs("terminal", 30);
    assert!(bundle.validate().is_ok());
    let mut zero = bundle.clone();
    zero.set_time_limited_secs("terminal", 0);
    assert_eq!(zero.validate(), Err(BundleError::InvalidTimeLimit(0)));
    let mut extra = base_bundle(1, NOW);
    extra.set_time_limited_secs("terminal", 30);
    assert_eq!(
        extra.validate(),
        Err(BundleError::ExtraConstraint {
            kind: "time_limited",
            module: "terminal".into()
        })
    );

    // Tag expansion: shell read_only requires constraint entries for all
    // expanded modules; automation.cli has no read_only semantics.
    let mut bundle = base_bundle(1, NOW);
    bundle.set_policy_tag("shell", BundleAction::ReadOnly);
    bundle.set_read_only_kind("terminal", ReadOnlyKind::OutputOnly);
    assert!(bundle.validate().is_err());
}

#[test]
fn validator_enforces_string_and_count_limits_and_setting_value_shapes() {
    let mut bundle = base_bundle(1, NOW);
    bundle.set_fixed_setting("remote_terminal", "true", &"r".repeat(257));
    assert_eq!(
        bundle.validate(),
        Err(BundleError::StringTooLong {
            field: "fixed setting lock reason"
        })
    );

    let mut modules = base_bundle(1, NOW);
    for index in 0..129 {
        modules.set_module_action(format!("m{index}"), BundleAction::Allow);
    }
    assert_eq!(
        modules.validate(),
        Err(BundleError::LimitExceeded { limit: "modules" })
    );

    let mut tags = base_bundle(1, NOW);
    for index in 0..65 {
        tags.set_policy_tag(format!("tag-{index}"), BundleAction::Allow);
    }
    assert_eq!(
        tags.validate(),
        Err(BundleError::LimitExceeded { limit: "tags" })
    );

    // Fixed setting value is strictly [String, String].
    let mut elements = raw_bundle_elements();
    elements[6] = raw_map(&[(raw_text("remote_terminal"), raw_array(&[raw_text("true")]))]);
    assert!(PolicyBundle::from_cbor(&assemble_bundle(&elements)).is_err());
    let mut elements = raw_bundle_elements();
    elements[6] = raw_map(&[(
        raw_text("remote_terminal"),
        raw_array(&[raw_uint(1), raw_text("locked")]),
    )]);
    assert!(PolicyBundle::from_cbor(&assemble_bundle(&elements)).is_err());
}

// --- Signature, pin, org, audience and time checks -------------------------

#[test]
fn signing_input_uses_rete_policy_v1_domain_zero_and_length_prefix() {
    let bundle = base_bundle(3, NOW);
    assert_eq!(POLICY_SIGNATURE_DOMAIN, "rete-policy-v1");
    let input = bundle.signing_input();
    assert!(input.starts_with(b"rete-policy-v1\x00"));
    let length_offset = "rete-policy-v1".len() + 1;
    let body_len =
        u32::from_be_bytes(input[length_offset..length_offset + 4].try_into().unwrap()) as usize;
    let body = &input[length_offset + 4..];
    assert_eq!(body.len(), body_len);
    // First 13-element array header.
    assert_eq!(body[0], 0x8d);
    // Signature is excluded from the signed body.
    let zero_sig = PolicyBundle::new(
        org_a(),
        audience(),
        3,
        NOW - 10,
        NOW + 1_000,
        issuer(),
        ApplyPhase::Immediate,
    );
    assert_eq!(zero_sig.signing_input(), input);
}

#[test]
fn signature_pin_org_and_issuer_checks_reject_tampering() {
    let bytes = signed_bytes(base_bundle(1, NOW));
    assert!(verify_at(&bytes, NOW, 0, &RevocationInput::default()).is_ok());

    let mut tampered = bytes.clone();
    let last = tampered.len() - 1;
    tampered[last] ^= 0x01;
    assert_eq!(
        verify_at(&tampered, NOW, 0, &RevocationInput::default()),
        Err(PolicyRejection::InvalidSignature)
    );

    // Wrong issuer pin (issuer != key ID of pinned org key).
    let wrong_issuer = PolicyBundle::new(
        org_a(),
        audience(),
        1,
        NOW - 10,
        NOW + 1_000,
        KeyId::from_bytes([0x11; 16]),
        ApplyPhase::Immediate,
    );
    let bytes = signed_bytes(wrong_issuer);
    assert_eq!(
        verify_at(&bytes, NOW, 0, &RevocationInput::default()),
        Err(PolicyRejection::IssuerPinMismatch)
    );

    // Wrong organization.
    let wrong_org = PolicyBundle::new(
        org_b(),
        audience(),
        1,
        NOW - 10,
        NOW + 1_000,
        issuer(),
        ApplyPhase::Immediate,
    );
    assert_eq!(
        verify_at(
            &signed_bytes(wrong_org),
            NOW,
            0,
            &RevocationInput::default()
        ),
        Err(PolicyRejection::OrgMismatch)
    );

    // Pin belongs to a different organization than the local identity.
    let pin_b = pin_for(org_b(), pk_b());
    let groups = [];
    let ctx = PolicyVerifyContext::new(NOW, org_a(), dev_a(), &groups, &pin_b);
    assert_eq!(
        verify_policy_bundle(
            &FixtureCrypto,
            &bytes_for_valid(),
            &ctx,
            |_| 0,
            &RevocationInput::default()
        ),
        Err(PolicyRejection::PinOrgMismatch)
    );

    // Pin key differs from the signing key.
    let wrong_pin = pin_for(org_a(), common::pk_a());
    let ctx = PolicyVerifyContext::new(NOW, org_a(), dev_a(), &groups, &wrong_pin);
    assert_eq!(
        verify_policy_bundle(
            &FixtureCrypto,
            &bytes_for_valid(),
            &ctx,
            |_| 0,
            &RevocationInput::default()
        ),
        Err(PolicyRejection::IssuerPinMismatch)
    );
}

fn bytes_for_valid() -> Vec<u8> {
    signed_bytes(base_bundle(1, NOW))
}

#[test]
fn audience_matches_device_id_or_verified_registration_groups() {
    // Group audience accepted only through organization-signed groups.
    let group_audience = *group_a_eng().as_bytes();
    let bundle = PolicyBundle::new(
        org_a(),
        group_audience,
        1,
        NOW - 10,
        NOW + 1_000,
        issuer(),
        ApplyPhase::Immediate,
    );
    let bytes = signed_bytes(bundle.clone());
    let pin = pin();
    let groups = [];
    let ctx = PolicyVerifyContext::new(NOW, org_a(), dev_a(), &groups, &pin);
    assert_eq!(
        verify_policy_bundle(
            &FixtureCrypto,
            &bytes,
            &ctx,
            |_| 0,
            &RevocationInput::default()
        ),
        Err(PolicyRejection::AudienceMismatch)
    );

    // Via M0-09 verified registration proof whose organization-signed groups
    // include group_a_eng.
    let proof = signed_fixture_proof(&pk_b());
    let verify_ctx = RegistrationVerifyContext {
        now: NOW,
        pin: Some(&pin),
        expected_approval_code: None,
    };
    let registration =
        verify_registration_proof(&FixtureCrypto, proof, &verify_ctx).expect("proof verifies");
    let policy_ctx = PolicyVerifyContext::from_registration(NOW, &registration, &pin);
    assert!(
        verify_policy_bundle(
            &FixtureCrypto,
            &bytes,
            &policy_ctx,
            |_| 0,
            &RevocationInput::default()
        )
        .is_ok()
    );

    // Unrelated audience.
    let unrelated = PolicyBundle::new(
        org_a(),
        [0xee; 16],
        1,
        NOW - 10,
        NOW + 1_000,
        issuer(),
        ApplyPhase::Immediate,
    );
    assert!(matches!(
        verify_at(
            &signed_bytes(unrelated),
            NOW,
            0,
            &RevocationInput::default()
        ),
        Err(PolicyRejection::AudienceMismatch)
    ));
}

#[test]
fn version_is_monotonic_inside_audience_and_rejections_do_not_consume() {
    let rev = RevocationInput::default();
    let b1 = signed_bytes(base_bundle(5, NOW));
    let b2 = signed_bytes(base_bundle(4, NOW));
    let b3 = signed_bytes(base_bundle(5, NOW));
    let b4 = signed_bytes(base_bundle(6, NOW));
    assert!(verify_at(&b1, NOW, 0, &rev).is_ok());
    assert_eq!(
        verify_at(&b1, NOW, 5, &rev),
        Err(PolicyRejection::VersionRollback {
            audience: audience(),
            version: 5,
            last_version: 5
        })
    );
    assert_eq!(
        verify_at(&b2, NOW, 5, &rev),
        Err(PolicyRejection::VersionRollback {
            audience: audience(),
            version: 4,
            last_version: 5
        })
    );
    assert!(verify_at(&b3, NOW, 4, &rev).is_ok());
    assert!(verify_at(&b4, NOW, 5, &rev).is_ok());

    let mut store = PolicyStore::new();
    assert!(receive_at(&mut store, &b1, NOW, &rev).is_accepted());
    assert_eq!(store.consumed_version(&audience()), 5);
    // Same and lower versions are rejected without changing stored version.
    assert!(matches!(
        receive_at(&mut store, &b3, NOW, &rev),
        ReceiveOutcome::Rejected(PolicyRejection::VersionRollback { .. })
    ));
    assert!(matches!(
        receive_at(&mut store, &b2, NOW, &rev),
        ReceiveOutcome::Rejected(PolicyRejection::VersionRollback { .. })
    ));
    assert_eq!(store.consumed_version(&audience()), 5);
    assert_eq!(store.stored_bundles()[&audience()].version(), 5);
    assert!(receive_at(&mut store, &b4, NOW, &rev).is_accepted());
    assert_eq!(store.consumed_version(&audience()), 6);
    assert_eq!(store.stored_bundles()[&audience()].version(), 6);

    // A rejected expired/future bundle consumes no version.
    let mut store = PolicyStore::new();
    let expired = PolicyBundle::new(
        org_a(),
        audience(),
        9,
        NOW - 100,
        NOW - 1,
        issuer(),
        ApplyPhase::NextSession,
    );
    assert!(matches!(
        receive_at(&mut store, &signed_bytes(expired), NOW, &rev),
        ReceiveOutcome::Rejected(PolicyRejection::Expired)
    ));
    assert_eq!(store.consumed_version(&audience()), 0);
    assert!(store.stored_bundles().is_empty());
}

#[test]
fn future_issued_and_expiry_boundaries_match_frozen_values() {
    let rev = RevocationInput::default();
    // now < issued - 300 rejects; now == issued - 300 accepts.
    let issued = NOW + 300;
    let boundary = PolicyBundle::new(
        org_a(),
        audience(),
        1,
        issued,
        issued + 1_000,
        issuer(),
        ApplyPhase::Immediate,
    );
    assert!(verify_at(&signed_bytes(boundary.clone()), NOW, 0, &rev).is_ok());
    let too_future = PolicyBundle::new(
        org_a(),
        audience(),
        1,
        NOW + 301,
        NOW + 1_301,
        issuer(),
        ApplyPhase::Immediate,
    );
    assert_eq!(
        verify_at(&signed_bytes(too_future), NOW, 0, &rev),
        Err(PolicyRejection::FutureIssued)
    );

    // Expiry: now == expires accepts; now == expires + 1 rejects.
    let expires = NOW;
    let at_boundary = PolicyBundle::new(
        org_a(),
        audience(),
        1,
        NOW - 10,
        expires,
        issuer(),
        ApplyPhase::Immediate,
    );
    assert!(verify_at(&signed_bytes(at_boundary.clone()), NOW, 0, &rev).is_ok());
    assert_eq!(
        verify_at(&signed_bytes(at_boundary), NOW + 1, 0, &rev),
        Err(PolicyRejection::Expired)
    );

    // Received with apply=next_session still consumes version immediately.
    let mut store = PolicyStore::new();
    let next = PolicyBundle::new(
        org_a(),
        audience(),
        7,
        NOW - 10,
        NOW + 1_000,
        issuer(),
        ApplyPhase::NextSession,
    );
    assert!(receive_at(&mut store, &signed_bytes(next), NOW, &rev).is_accepted());
    assert_eq!(store.consumed_version(&audience()), 7);
}

// --- Composition, omission, fixed settings, allowlists and tags ------------

#[test]
fn multi_audience_composition_and_tags_use_frozen_action_table() {
    let rev = RevocationInput::default();
    let now = NOW;
    let audience_a = [0xa1; 16];
    let audience_b = [0xb2; 16];
    let bundle = |aud: [u8; 16], configure: &dyn Fn(&mut PolicyBundle)| {
        let mut b = PolicyBundle::new(
            org_a(),
            aud,
            1,
            now - 10,
            now + 1_000,
            issuer(),
            ApplyPhase::Immediate,
        );
        configure(&mut b);
        signed_bytes(b)
    };

    // A allow + B deny -> deny policy_denied.
    let groups = group_ids(&[audience_a, audience_b, [0xc3; 16]]);
    let mut store = PolicyStore::new();
    receive_with_groups(
        &mut store,
        &bundle(audience_a, &|b| {
            b.set_module_action("session.diagnostics", BundleAction::Allow)
        }),
        now,
        &rev,
        &groups,
    );
    receive_with_groups(
        &mut store,
        &bundle(audience_b, &|b| {
            b.set_module_action("session.diagnostics", BundleAction::Deny)
        }),
        now,
        &rev,
        &groups,
    );
    let result = store
        .evaluate(&request(now, "session.diagnostics", &rev))
        .unwrap();
    assert_eq!(deny_reason(&result.evaluation), ReasonCode::PolicyDenied);

    // A read_only + B time_limited(60) + C time_limited(30) -> read_only,
    // expires_at now + 30.
    let mut store = PolicyStore::new();
    receive_with_groups(
        &mut store,
        &bundle(audience_a, &|b| {
            b.set_module_action("terminal", BundleAction::ReadOnly);
            b.set_read_only_kind("terminal", ReadOnlyKind::OutputOnly);
        }),
        now,
        &rev,
        &groups,
    );
    receive_with_groups(
        &mut store,
        &bundle(audience_b, &|b| {
            b.set_module_action("terminal", BundleAction::TimeLimited);
            b.set_time_limited_secs("terminal", 60);
        }),
        now,
        &rev,
        &groups,
    );
    receive_with_groups(
        &mut store,
        &bundle([0xc3; 16], &|b| {
            b.set_module_action("terminal", BundleAction::TimeLimited);
            b.set_time_limited_secs("terminal", 30);
        }),
        now,
        &rev,
        &groups,
    );
    let result = store.evaluate(&request(now, "terminal", &rev)).unwrap();
    let constraints = allow_constraints(&result.evaluation);
    assert!(constraints.read_only);
    assert_eq!(constraints.expires_at, Some(now + 30));

    // Tag deny beats module allow.
    let mut store = PolicyStore::new();
    receive_with_groups(
        &mut store,
        &bundle(audience_a, &|b| {
            b.set_module_action("terminal", BundleAction::Allow);
            b.set_policy_tag("shell", BundleAction::Deny);
        }),
        now,
        &rev,
        &groups,
    );
    let result = store.evaluate(&request(now, "terminal", &rev)).unwrap();
    assert_eq!(deny_reason(&result.evaluation), ReasonCode::PolicyDenied);

    // Omitted module entry / absent bundles / empty maps -> allow, no limits.
    let store = PolicyStore::new();
    let result = store.evaluate(&request(now, "terminal", &rev)).unwrap();
    assert_eq!(
        allow_constraints(&result.evaluation),
        Constraints::unconstrained()
    );
    let mut store = PolicyStore::new();
    receive_with_groups(&mut store, &bundle(audience_a, &|_| {}), now, &rev, &groups);
    let result = store.evaluate(&request(now, "terminal", &rev)).unwrap();
    assert_eq!(
        allow_constraints(&result.evaluation),
        Constraints::unconstrained()
    );
}

#[test]
fn fixed_settings_are_deduped_and_conflicts_force_deny_without_applying() {
    let rev = RevocationInput::default();
    let audiences = [[0xa1; 16], [0xb2; 16]];
    let groups = group_ids(&audiences);
    let key = "lock_on_end";
    let reason = "synthetic lock reason";
    let req = request(NOW, "core.host", &rev);
    let mut store = PolicyStore::new();
    let absent = store.evaluate(&req).unwrap();
    assert_eq!(absent.fixed_setting_reason(key), None);
    assert!(!absent.fixed_setting_conflicted(key));

    for (second_value, second_reason, conflicted) in [
        ("true", reason, false),
        ("false", reason, true),
        ("true", "other synthetic reason", true),
    ] {
        let mut store = PolicyStore::new();
        for (audience, value, reason) in [
            (audiences[0], "true", reason),
            (audiences[1], second_value, second_reason),
        ] {
            let mut bundle = PolicyBundle::new(
                org_a(),
                audience,
                1,
                NOW - 10,
                NOW + 1_000,
                issuer(),
                ApplyPhase::Immediate,
            );
            bundle.set_fixed_setting(key, value, reason);
            assert!(
                receive_with_groups(&mut store, &signed_bytes(bundle), NOW, &rev, &groups)
                    .is_accepted()
            );
        }
        let result = store.evaluate(&req).unwrap();
        assert_eq!(result.fixed_setting_conflicted(key), conflicted);
        assert_eq!(result.fixed_setting_reason("unknown"), None);
        assert!(!result.fixed_setting_conflicted("unknown"));
        if conflicted {
            assert_eq!(deny_reason(&result.evaluation), ReasonCode::PolicyDenied);
            assert!(result.applied_fixed_settings.is_empty());
            assert_eq!(result.fixed_setting_reason(key), None);
        } else {
            assert!(result.evaluation.decision.is_allow());
            assert_eq!(result.applied_fixed_settings.len(), 1);
            assert_eq!(
                result.applied_fixed_settings.get(key).map(String::as_str),
                Some("true")
            );
            assert_eq!(result.fixed_setting_reason(key), Some(reason));
        }
        assert!(!format!("{result:?}").contains(reason));
        assert!(!format!("{result:?}").contains(second_reason));
        let unrelated = store.evaluate(&request(NOW, "terminal", &rev)).unwrap();
        assert_eq!(unrelated.fixed_setting_reason(key), None);
        assert!(!unrelated.fixed_setting_conflicted(key));
    }
}

#[test]
fn peer_allowlists_intersect_and_omitted_or_empty_means_unrestricted() {
    let rev = RevocationInput::default();
    let now = NOW;
    let p1 = [0x11; 16];
    let p2 = [0x22; 16];
    let peer1 = DeviceId::from_bytes(p1);
    let peer2 = DeviceId::from_bytes(p2);
    let bundle = |aud: [u8; 16], peers: Option<Vec<[u8; 16]>>| {
        let mut b = PolicyBundle::new(
            org_a(),
            aud,
            1,
            now - 10,
            now + 1_000,
            issuer(),
            ApplyPhase::Immediate,
        );
        b.set_module_action("terminal", BundleAction::Allow);
        if let Some(peers) = peers {
            b.set_peer_allowlist("terminal", peers);
        }
        signed_bytes(b)
    };

    let groups = group_ids(&[[0xa1; 16], [0xb2; 16]]);
    let mut store = PolicyStore::new();
    receive_with_groups(
        &mut store,
        &bundle([0xa1; 16], Some(vec![p1])),
        now,
        &rev,
        &groups,
    );
    receive_with_groups(
        &mut store,
        &bundle([0xb2; 16], Some(vec![p1, p2])),
        now,
        &rev,
        &groups,
    );
    let mut req = request(now, "terminal", &rev);
    req.peer_id = Some(peer1);
    assert!(store.evaluate(&req).unwrap().evaluation.decision.is_allow());
    req.peer_id = Some(peer2);
    assert_eq!(
        deny_reason(&store.evaluate(&req).unwrap().evaluation),
        ReasonCode::PolicyDenied
    );
    req.peer_id = None; // unregistered controller cannot satisfy non-empty list
    assert_eq!(
        deny_reason(&store.evaluate(&req).unwrap().evaluation),
        ReasonCode::PolicyDenied
    );

    // Omitted allowlist + non-empty list: only the non-empty list restricts.
    let mut store = PolicyStore::new();
    receive_with_groups(&mut store, &bundle([0xa1; 16], None), now, &rev, &groups);
    receive_with_groups(
        &mut store,
        &bundle([0xb2; 16], Some(vec![p1])),
        now,
        &rev,
        &groups,
    );
    let mut req = request(now, "terminal", &rev);
    req.peer_id = Some(peer1);
    assert!(store.evaluate(&req).unwrap().evaluation.decision.is_allow());
    req.peer_id = Some(peer2);
    assert_eq!(
        deny_reason(&store.evaluate(&req).unwrap().evaluation),
        ReasonCode::PolicyDenied
    );

    // Empty list behaves like omission.
    let mut store = PolicyStore::new();
    receive_with_groups(
        &mut store,
        &bundle([0xa1; 16], Some(vec![])),
        now,
        &rev,
        &groups,
    );
    let mut req = request(now, "terminal", &rev);
    req.peer_id = None;
    assert!(store.evaluate(&req).unwrap().evaluation.decision.is_allow());
}

// --- Revocation, stale retention and TTL -----------------------------------

fn stored_bundle(
    aud: [u8; 16],
    version: u64,
    _now: u64,
    expires: u64,
    configure: impl Fn(&mut PolicyBundle),
) -> PolicyBundle {
    let mut b = PolicyBundle::new(
        org_a(),
        aud,
        version,
        expires.saturating_sub(3_600),
        expires,
        issuer(),
        ApplyPhase::Immediate,
    );
    configure(&mut b);
    signed(b)
}

/// Receives `stored` while it was still valid, then returns the store so the
/// caller evaluates it at the later test instant (possibly past expiry).
fn store_with_stored(stored: PolicyBundle) -> PolicyStore {
    let receive_time = stored.expires().saturating_sub(1);
    let mut store = PolicyStore::new();
    let outcome = receive_at(
        &mut store,
        &stored.to_cbor(),
        receive_time,
        &RevocationInput::default(),
    );
    assert!(
        outcome.is_accepted(),
        "stored fixture should receive: {outcome:?}"
    );
    store
}

#[test]
fn revocation_issuer_and_device_entries_take_priority_over_stale_retention() {
    let now = NOW;
    let revoked_issuer = RevocationInput {
        synced_at: Some(now - 3_600),
        revoked_issuers: vec![issuer()],
        revoked_device_keys: Vec::new(),
    };
    // Fresh list issuer revocation rejects a new bundle.
    let fresh_bundle = signed_bytes(base_bundle(2, now));
    assert_eq!(
        verify_at(&fresh_bundle, now, 0, &revoked_issuer),
        Err(PolicyRejection::IssuerRevoked)
    );

    // Stale list entries still apply.
    let stale_revoked = RevocationInput {
        synced_at: Some(now - 262_800),
        revoked_issuers: vec![issuer()],
        revoked_device_keys: Vec::new(),
    };
    assert_eq!(
        verify_at(&fresh_bundle, now, 0, &stale_revoked),
        Err(PolicyRejection::IssuerRevoked)
    );

    // Stored expired deny is dropped when its issuer is freshly revoked.
    let stored = stored_bundle(audience(), 1, now, now - 86_400, |b| {
        b.set_module_action("terminal", BundleAction::Deny);
    });
    let store = store_with_stored(stored.clone());
    let result = store
        .evaluate(&request(now, "terminal", &revoked_issuer))
        .unwrap();
    assert!(result.evaluation.decision.is_allow());

    // Stored expired read_only is also dropped.
    let stored_read_only = stored_bundle(audience(), 1, now, now - 86_400, |b| {
        b.set_module_action("terminal", BundleAction::ReadOnly);
        b.set_read_only_kind("terminal", ReadOnlyKind::OutputOnly);
    });
    let store = store_with_stored(stored_read_only);
    let result = store
        .evaluate(&request(now, "terminal", &revoked_issuer))
        .unwrap();
    assert_eq!(
        allow_constraints(&result.evaluation),
        Constraints::unconstrained()
    );

    // apply_revocation purges stored bundles persistently, so later
    // evaluations without the revocation list still do not resurrect them.
    let mut store = store_with_stored(stored.clone());
    store.apply_revocation(&dev_a(), &revoked_issuer);
    assert!(store.stored_bundles().is_empty());
    let result = store
        .evaluate(&request(now, "terminal", &RevocationInput::default()))
        .unwrap();
    assert!(result.evaluation.decision.is_allow());

    // Fresh local device key revocation drops all org inputs; local allow
    // stays allow, local deny stays deny.
    let revoked_device = RevocationInput {
        synced_at: Some(now - 3_600),
        revoked_issuers: Vec::new(),
        revoked_device_keys: vec![dev_a()],
    };
    let store = store_with_stored(stored.clone());
    let result = store
        .evaluate(&request(now, "terminal", &revoked_device))
        .unwrap();
    assert!(result.evaluation.decision.is_allow());

    let mut req = request(now, "terminal", &revoked_device);
    req.local_policy = LocalPolicyAction::Deny;
    assert_eq!(
        deny_reason(&store.evaluate(&req).unwrap().evaluation),
        ReasonCode::PolicyDenied
    );

    // apply_revocation with a revoked device key clears stored inputs too.
    let mut store = store_with_stored(stored);
    store.apply_revocation(&dev_a(), &revoked_device);
    assert!(store.stored_bundles().is_empty());
}

#[test]
fn expiry_retention_72h_and_revocation_staleness_follow_e08_rows() {
    let now = NOW;
    let fresh_rev = RevocationInput {
        synced_at: Some(now - 3_600),
        revoked_issuers: Vec::new(),
        revoked_device_keys: Vec::new(),
    };
    let stale_rev = RevocationInput {
        synced_at: Some(now - 262_800), // 73h
        revoked_issuers: Vec::new(),
        revoked_device_keys: Vec::new(),
    };

    // `fresh_rev` is also used below for evaluation only.
    // Expired 24h within retention: risky allow stays allow.
    let stored_24h_allow = stored_bundle(audience(), 1, now, now - 86_400, |b| {
        b.set_module_action("terminal", BundleAction::Allow);
    });
    let store = store_with_stored(stored_24h_allow);
    assert!(
        store
            .evaluate(&request(now, "terminal", &fresh_rev))
            .unwrap()
            .evaluation
            .decision
            .is_allow()
    );

    // Expired 73h: risky allow denied, deny retained, constraint retained.
    let stored_73h_allow = stored_bundle(audience(), 1, now, now - 262_800, |b| {
        b.set_module_action("terminal", BundleAction::Allow);
    });
    let store = store_with_stored(stored_73h_allow);
    assert_eq!(
        deny_reason(
            &store
                .evaluate(&request(now, "terminal", &fresh_rev))
                .unwrap()
                .evaluation
        ),
        ReasonCode::PolicyDenied
    );

    let stored_73h_deny = stored_bundle(audience(), 1, now, now - 262_800, |b| {
        b.set_module_action("terminal", BundleAction::Deny);
    });
    let store = store_with_stored(stored_73h_deny);
    assert_eq!(
        deny_reason(
            &store
                .evaluate(&request(now, "terminal", &fresh_rev))
                .unwrap()
                .evaluation
        ),
        ReasonCode::PolicyDenied
    );

    for configure in [0u8, 1u8] {
        let stored_constraint = stored_bundle(audience(), 1, now, now - 262_800, |b| {
            if configure == 0 {
                b.set_module_action("terminal", BundleAction::ReadOnly);
                b.set_read_only_kind("terminal", ReadOnlyKind::OutputOnly);
            } else {
                b.set_module_action("terminal", BundleAction::TimeLimited);
                b.set_time_limited_secs("terminal", 300);
            }
        });
        let store = store_with_stored(stored_constraint);
        let result = store
            .evaluate(&request(now, "terminal", &fresh_rev))
            .unwrap();
        assert!(result.evaluation.decision.is_allow());
        assert!(allow_constraints(&result.evaluation).has_policy_limit());
    }

    // Non-risky module: expired 73h deny stays deny, allow stays allow.
    let stored_73h_non_risky_deny = stored_bundle(audience(), 1, now, now - 262_800, |b| {
        b.set_module_action("session.diagnostics", BundleAction::Deny);
    });
    let store = store_with_stored(stored_73h_non_risky_deny);
    assert_eq!(
        deny_reason(
            &store
                .evaluate(&request(now, "session.diagnostics", &fresh_rev))
                .unwrap()
                .evaluation
        ),
        ReasonCode::PolicyDenied
    );
    let stored_73h_non_risky_allow = stored_bundle(audience(), 1, now, now - 262_800, |b| {
        b.set_module_action("session.diagnostics", BundleAction::Allow);
    });
    let store = store_with_stored(stored_73h_non_risky_allow);
    assert!(
        store
            .evaluate(&request(now, "session.diagnostics", &fresh_rev))
            .unwrap()
            .evaluation
            .decision
            .is_allow()
    );

    // Fresh bundle + stale revocation list (73h): risky unconstrained allow
    // becomes policy_denied; deny/constraint rows keep their rules.
    for (action, expected_allow) in [(BundleAction::Allow, false), (BundleAction::Deny, false)] {
        let mut store = PolicyStore::new();
        let mut b = base_bundle(1, now);
        b.set_module_action("terminal", action);
        receive_at(&mut store, &signed_bytes(b), now, &stale_rev);
        let result = store
            .evaluate(&request(now, "terminal", &stale_rev))
            .unwrap();
        assert_eq!(result.evaluation.decision.is_allow(), expected_allow);
        assert_eq!(deny_reason(&result.evaluation), ReasonCode::PolicyDenied);
    }
    for (module, configure_allow) in [("terminal", true), ("session.diagnostics", true)] {
        let mut store = PolicyStore::new();
        let mut b = base_bundle(1, now);
        if module == "terminal" {
            b.set_module_action(module, BundleAction::ReadOnly);
            b.set_read_only_kind(module, ReadOnlyKind::OutputOnly);
        } else {
            b.set_module_action(module, BundleAction::Allow);
        }
        let _ = configure_allow;
        receive_at(&mut store, &signed_bytes(b), now, &stale_rev);
        let result = store.evaluate(&request(now, module, &stale_rev)).unwrap();
        if module == "terminal" {
            assert!(result.evaluation.decision.is_allow());
            assert!(allow_constraints(&result.evaluation).read_only);
        } else {
            assert!(result.evaluation.decision.is_allow());
            assert_eq!(
                allow_constraints(&result.evaluation),
                Constraints::unconstrained()
            );
        }
    }

    // Boundary: exactly 72h after expiry and revocation sync is still fresh;
    // one second more is stale.
    let exactly_72h_allow = stored_bundle(audience(), 1, now, now - 259_200, |b| {
        b.set_module_action("terminal", BundleAction::Allow);
    });
    let store = store_with_stored(exactly_72h_allow);
    assert!(
        store
            .evaluate(&request(now, "terminal", &fresh_rev))
            .unwrap()
            .evaluation
            .decision
            .is_allow()
    );
    let beyond_72h_allow = stored_bundle(audience(), 1, now, now - 259_201, |b| {
        b.set_module_action("terminal", BundleAction::Allow);
    });
    let store = store_with_stored(beyond_72h_allow);
    assert_eq!(
        deny_reason(
            &store
                .evaluate(&request(now, "terminal", &fresh_rev))
                .unwrap()
                .evaluation
        ),
        ReasonCode::PolicyDenied
    );
    let mut store = PolicyStore::new();
    let mut b = base_bundle(1, now);
    b.set_module_action("terminal", BundleAction::Allow);
    receive_at(&mut store, &signed_bytes(b.clone()), now, &fresh_rev);
    assert!(
        store
            .evaluate(&request(now, "terminal", &fresh_rev))
            .unwrap()
            .evaluation
            .decision
            .is_allow()
    );
    let boundary_rev = RevocationInput {
        synced_at: Some(now - 259_200),
        revoked_issuers: Vec::new(),
        revoked_device_keys: Vec::new(),
    };
    // At exactly 72h the revocation list is fresh: the bundle itself was
    // received at now and its constraints still allow.
    let mut store = PolicyStore::new();
    receive_at(&mut store, &signed_bytes(b), now, &boundary_rev);
    assert!(
        store
            .evaluate(&request(now, "terminal", &boundary_rev))
            .unwrap()
            .evaluation
            .decision
            .is_allow()
    );
    let stale_by_one = RevocationInput {
        synced_at: Some(now - 259_201),
        revoked_issuers: Vec::new(),
        revoked_device_keys: Vec::new(),
    };
    let mut store = PolicyStore::new();
    let mut b = base_bundle(1, now);
    b.set_module_action("terminal", BundleAction::Allow);
    receive_at(&mut store, &signed_bytes(b), now, &stale_by_one);
    assert_eq!(
        deny_reason(
            &store
                .evaluate(&request(now, "terminal", &stale_by_one))
                .unwrap()
                .evaluation
        ),
        ReasonCode::PolicyDenied
    );
}

#[test]
fn multi_failure_priority_and_entitlement_come_from_decision_engine() {
    let now = NOW;
    let rev = RevocationInput::default();
    let mut store = PolicyStore::new();

    // Risky module, audit unavailable, policy deny -> audit_unavailable (13).
    let mut deny = base_bundle(1, now);
    deny.set_module_action("terminal", BundleAction::Deny);
    receive_at(&mut store, &signed_bytes(deny), now, &rev);
    let mut req = request(now, "terminal", &rev);
    req.audit = AuditAvailability::Unavailable;
    assert_eq!(
        deny_reason(&store.evaluate(&req).unwrap().evaluation),
        ReasonCode::AuditUnavailable
    );

    // Non-risky module, audit unavailable, policy deny -> policy_denied (4).
    let mut store = PolicyStore::new();
    let mut deny = base_bundle(1, now);
    deny.set_module_action("session.diagnostics", BundleAction::Deny);
    receive_at(&mut store, &signed_bytes(deny), now, &rev);
    let mut req = request(now, "session.diagnostics", &rev);
    req.audit = AuditAvailability::Unavailable;
    assert_eq!(
        deny_reason(&store.evaluate(&req).unwrap().evaluation),
        ReasonCode::PolicyDenied
    );

    // ui.branding audit unavailable + token absent/expired.
    for (entitlement, reason) in [
        (EntitlementState::Absent, ReasonCode::EntitlementRequired),
        (EntitlementState::Expired, ReasonCode::EntitlementExpired),
    ] {
        let store = PolicyStore::new();
        let mut req = request(now, "ui.branding", &rev);
        req.audit = AuditAvailability::Unavailable;
        req.entitlement = entitlement;
        assert_eq!(
            deny_reason(&store.evaluate(&req).unwrap().evaluation),
            reason
        );
    }
}

// --- Immediate deny/kill integration ---------------------------------------

#[derive(Default)]
struct RecordingEnforcer {
    directives: Vec<PolicyKillDirective>,
}

impl ImmediateDenyEnforcer for RecordingEnforcer {
    fn terminate_module_subsession(&mut self, directive: &PolicyKillDirective) {
        self.directives.push(directive.clone());
    }
}

#[test]
fn running_session_fixed_setting_conflict_kills_immediately_and_defers_values() {
    let now = NOW;
    let rev = RevocationInput::default();
    let pin = pin();
    let group = [0x44; 16];
    let groups = [GroupId::from_bytes(group)];
    let ctx = context(now, &groups, &pin);

    // Existing active policy locks remote_terminal=true.
    let mut existing = base_bundle(1, now);
    existing.set_module_action("terminal", BundleAction::Allow);
    existing.set_fixed_setting("remote_terminal", "true", "locked");

    // A bundle received during the running session conflicts on the same key.
    let mut conflict = PolicyBundle::new(
        org_a(),
        group,
        1,
        now - 10,
        now + 1_000,
        issuer(),
        ApplyPhase::NextSession,
    );
    conflict.set_module_action("terminal", BundleAction::Allow);
    conflict.set_fixed_setting("remote_terminal", "false", "locked");

    let mut store = PolicyStore::new();
    assert!(receive_at(&mut store, &signed_bytes(existing.clone()), now, &rev).is_accepted());
    let enforcement = PolicyEnforcementRequest {
        now,
        device_id: dev_a(),
        running_modules: &["terminal"],
        local_policy: LocalPolicyAction::Allow,
        peer_id: None,
        revocation: &rev,
        audit: AuditAvailability::Available,
        entitlement: EntitlementState::Valid,
    };
    let mut enforcer = RecordingEnforcer::default();
    let outcome = store.receive_and_enforce(
        &FixtureCrypto,
        &ctx,
        &signed_bytes(conflict),
        &enforcement,
        &mut enforcer,
    );
    assert!(outcome.is_accepted());
    assert_eq!(enforcer.directives.len(), 1);
    assert_eq!(enforcer.directives[0].module.as_str(), "terminal");
    assert_eq!(enforcer.directives[0].reason, ReasonCode::PolicyDenied);
    assert!(enforcer.directives[0].terminate_subsession);

    let mut req = request(now, "terminal", &rev);
    req.phase = EvaluationPhase::DuringSession;
    let during = store.evaluate(&req).unwrap();
    assert_eq!(deny_reason(&during.evaluation), ReasonCode::PolicyDenied);
    assert!(during.fixed_setting_conflicted("remote_terminal"));
    assert!(during.applied_fixed_settings.is_empty());
    assert_eq!(during.fixed_setting_reason("remote_terminal"), None);
    req.phase = EvaluationPhase::NextSession;
    let next = store.evaluate(&req).unwrap();
    assert_eq!(deny_reason(&next.evaluation), ReasonCode::PolicyDenied);
    assert!(next.applied_fixed_settings.is_empty());
    assert!(next.fixed_setting_conflicted("remote_terminal"));
    assert_eq!(next.fixed_setting_reason("remote_terminal"), None);

    // Non-conflicting fixed setting from a received-now bundle: no kill, no
    // value applied during the running session, value applied next session.
    let mut store = PolicyStore::new();
    let mut active_allow = base_bundle(1, now);
    active_allow.set_module_action("terminal", BundleAction::Allow);
    assert!(receive_at(&mut store, &signed_bytes(active_allow), now, &rev).is_accepted());
    let mut deferred = PolicyBundle::new(
        org_a(),
        group,
        1,
        now - 10,
        now + 1_000,
        issuer(),
        ApplyPhase::NextSession,
    );
    deferred.set_module_action("terminal", BundleAction::Allow);
    deferred.set_fixed_setting("remote_terminal", "true", "locked");
    let mut enforcer = RecordingEnforcer::default();
    let outcome = store.receive_and_enforce(
        &FixtureCrypto,
        &ctx,
        &signed_bytes(deferred),
        &enforcement,
        &mut enforcer,
    );
    assert!(outcome.is_accepted());
    assert!(enforcer.directives.is_empty());
    req.phase = EvaluationPhase::DuringSession;
    let during = store.evaluate(&req).unwrap();
    assert!(during.evaluation.decision.is_allow());
    assert!(!during.fixed_setting_conflicted("remote_terminal"));
    assert!(during.applied_fixed_settings.is_empty());
    assert_eq!(during.fixed_setting_reason("remote_terminal"), None);
    req.phase = EvaluationPhase::NextSession;
    let next = store.evaluate(&req).unwrap();
    assert!(next.evaluation.decision.is_allow());
    assert!(!next.fixed_setting_conflicted("remote_terminal"));
    assert_eq!(next.fixed_setting_reason("remote_terminal"), Some("locked"));
    assert_eq!(
        next.applied_fixed_settings
            .get("remote_terminal")
            .map(String::as_str),
        Some("true")
    );
}

#[test]
fn apply_phase_one_deny_kills_running_session_immediately_and_defers_non_deny() {
    let now = NOW;
    let rev = RevocationInput::default();
    let pin = pin();
    let groups = [];
    let ctx = context(now, &groups, &pin);

    for apply_phase in [ApplyPhase::Immediate, ApplyPhase::NextSession] {
        let mut store = PolicyStore::new();
        let mut deny = PolicyBundle::new(
            org_a(),
            audience(),
            1,
            now - 10,
            now + 1_000,
            issuer(),
            apply_phase,
        );
        deny.set_module_action("terminal", BundleAction::Deny);
        let enforcement = PolicyEnforcementRequest {
            now,
            device_id: dev_a(),
            running_modules: &["terminal", "media.mic"],
            local_policy: LocalPolicyAction::Allow,
            peer_id: None,
            revocation: &rev,
            audit: AuditAvailability::Available,
            entitlement: EntitlementState::Valid,
        };
        let mut enforcer = RecordingEnforcer::default();
        let outcome = store.receive_and_enforce(
            &FixtureCrypto,
            &ctx,
            &signed_bytes(deny),
            &enforcement,
            &mut enforcer,
        );
        assert!(outcome.is_accepted());
        assert_eq!(enforcer.directives.len(), 1);
        let directive = &enforcer.directives[0];
        assert_eq!(directive.module.as_str(), "terminal");
        assert_eq!(directive.reason, ReasonCode::PolicyDenied);
        assert!(directive.terminate_subsession);
        assert!(directive.audit_required);
        assert!(directive.core_session_continues);

        // During running session, constraints/allow from the newly received
        // bundle do not apply until the next module session.
        let mut allow = PolicyBundle::new(
            org_a(),
            audience(),
            2,
            now - 10,
            now + 1_000,
            issuer(),
            apply_phase,
        );
        allow.set_module_action("terminal", BundleAction::ReadOnly);
        allow.set_read_only_kind("terminal", ReadOnlyKind::OutputOnly);
        let mut store = PolicyStore::new();
        let enforcement = PolicyEnforcementRequest {
            now,
            device_id: dev_a(),
            running_modules: &["terminal"],
            local_policy: LocalPolicyAction::Allow,
            peer_id: None,
            revocation: &rev,
            audit: AuditAvailability::Available,
            entitlement: EntitlementState::Valid,
        };
        let mut enforcer = RecordingEnforcer::default();
        assert!(
            store
                .receive_and_enforce(
                    &FixtureCrypto,
                    &ctx,
                    &signed_bytes(allow.clone()),
                    &enforcement,
                    &mut enforcer,
                )
                .is_accepted()
        );
        assert!(enforcer.directives.is_empty());

        let mut req = request(now, "terminal", &rev);
        req.phase = EvaluationPhase::DuringSession;
        let during = store.evaluate(&req).unwrap();
        assert!(during.evaluation.decision.is_allow());
        assert_eq!(
            allow_constraints(&during.evaluation),
            Constraints::unconstrained()
        );
        req.phase = EvaluationPhase::NextSession;
        let next = store.evaluate(&req).unwrap();
        assert!(allow_constraints(&next.evaluation).read_only);

        // Once the next module session begins, the stored constraint applies
        // in during-session evaluations too.
        store.begin_module_session();
        req.phase = EvaluationPhase::DuringSession;
        let after_begin = store.evaluate(&req).unwrap();
        assert!(allow_constraints(&after_begin.evaluation).read_only);
    }

    // A next_session allow does not kill; a later next_session deny does.
    let mut store = PolicyStore::new();
    let mut deny = PolicyBundle::new(
        org_a(),
        audience(),
        3,
        now - 10,
        now + 1_000,
        issuer(),
        ApplyPhase::NextSession,
    );
    deny.set_module_action("terminal", BundleAction::Deny);
    let enforcement = PolicyEnforcementRequest {
        now,
        device_id: dev_a(),
        running_modules: &["terminal"],
        local_policy: LocalPolicyAction::Allow,
        peer_id: None,
        revocation: &rev,
        audit: AuditAvailability::Available,
        entitlement: EntitlementState::Valid,
    };
    let mut enforcer = RecordingEnforcer::default();
    store.receive_and_enforce(
        &FixtureCrypto,
        &ctx,
        &signed_bytes(deny),
        &enforcement,
        &mut enforcer,
    );
    assert_eq!(enforcer.directives.len(), 1);
    assert_eq!(enforcer.directives[0].reason, ReasonCode::PolicyDenied);
    assert!(enforcer.directives[0].terminate_subsession);
}

#[test]
fn file_transfer_tag_expands_to_clipboard_files_and_files_manager() {
    use rete_module::policy::tag_modules;

    assert_eq!(
        tag_modules("file-transfer"),
        Some(&["files.manager", "clipboard.files"][..])
    );

    let rev = RevocationInput::default();
    let now = NOW;

    // Tag deny applies to both modules in the frozen file-transfer group and
    // does not touch unrelated modules.
    let mut denied = base_bundle(1, now);
    denied.set_policy_tag("file-transfer", BundleAction::Deny);
    let mut store = PolicyStore::new();
    receive_at(&mut store, &signed_bytes(denied), now, &rev);
    for module in ["clipboard.files", "files.manager"] {
        let result = store.evaluate(&request(now, module, &rev)).unwrap();
        assert_eq!(
            deny_reason(&result.evaluation),
            ReasonCode::PolicyDenied,
            "{module} must receive the file-transfer tag deny"
        );
    }
    let terminal = store.evaluate(&request(now, "terminal", &rev)).unwrap();
    assert_eq!(
        allow_constraints(&terminal.evaluation),
        Constraints::unconstrained()
    );

    // Tag read_only requires both expanded modules to declare their frozen
    // DownloadOnly semantics and yields a read_only constraint for
    // clipboard.files (controller download only, upload blocked).
    let mut read_only = base_bundle(1, now);
    read_only.set_policy_tag("file-transfer", BundleAction::ReadOnly);
    read_only.set_read_only_kind("clipboard.files", ReadOnlyKind::DownloadOnly);
    read_only.set_read_only_kind("files.manager", ReadOnlyKind::DownloadOnly);
    let mut store = PolicyStore::new();
    let outcome = receive_at(&mut store, &signed_bytes(read_only), now, &rev);
    assert!(
        outcome.is_accepted(),
        "file-transfer read_only bundle must verify: {:?}",
        outcome.rejection()
    );
    for module in ["clipboard.files", "files.manager"] {
        let result = store.evaluate(&request(now, module, &rev)).unwrap();
        assert!(
            allow_constraints(&result.evaluation).read_only,
            "{module} must carry the DownloadOnly read_only constraint"
        );
    }

    // Missing one expanded module's read_only kind rejects the bundle.
    let mut incomplete = base_bundle(1, now);
    incomplete.set_policy_tag("file-transfer", BundleAction::ReadOnly);
    incomplete.set_read_only_kind("clipboard.files", ReadOnlyKind::DownloadOnly);
    let mut store = PolicyStore::new();
    let outcome = receive_at(&mut store, &signed_bytes(incomplete), now, &rev);
    assert!(
        !outcome.is_accepted(),
        "missing files.manager read_only kind"
    );
}
