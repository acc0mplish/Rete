//! Real Ed25519 product token signing and offline token file verification.

use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};

use airhand_entitlement::Ed25519Crypto;
use airhand_entitlement::hex;
use airhand_entitlement::signer::TokenSigner;
use airhand_entitlement::token_file::{
    MAX_TOKEN_FILE_BYTES, TokenFileError, VerifiedEntitlement, verify_token_file,
};
use airhand_module::adapter::EntitlementAdapter;
use airhand_module::decision::EntitlementState;
use airhand_module::entitlement::{
    AbsentReason, EntitlementVerdict, EntitlementVerifyContext, ProductTokenDraft, TokenTarget,
    TrustedIssuer, verify_token,
};
use airhand_module::identity::{DeviceId, OrgId, derive_key_id};

static COUNTER: AtomicU64 = AtomicU64::new(0);

struct TempDir(PathBuf);

impl TempDir {
    fn new(name: &str) -> Self {
        let id = COUNTER.fetch_add(1, Ordering::SeqCst);
        let dir = std::env::temp_dir().join(format!(
            "airhand-entitlement-{}-{name}-{id}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).unwrap();
        Self(dir)
    }

    fn path(&self, name: &str) -> PathBuf {
        self.0.join(name)
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn signer() -> TokenSigner {
    TokenSigner::from_seed([0x42; 32])
}

fn other_signer() -> TokenSigner {
    TokenSigner::from_seed([0x24; 32])
}

fn org_id() -> OrgId {
    OrgId::from_bytes([0xaa; 16])
}

fn device_id() -> DeviceId {
    DeviceId::from_bytes([0xbb; 16])
}

fn org_context() -> EntitlementVerifyContext {
    EntitlementVerifyContext::new(1_000, Some(org_id()), Some(device_id()))
}

#[test]
fn real_ed25519_signer_binds_issuer_key_id() {
    let signer = signer();
    assert_eq!(
        signer.key_id(),
        derive_key_id(&Ed25519Crypto, &signer.public_key())
    );
    assert_eq!(signer.trusted_issuer().key_id, signer.key_id());
    assert_ne!(signer.key_id(), other_signer().key_id());
}

#[test]
fn offline_token_file_verification_covers_valid_expired_absent() {
    let temp = TempDir::new("verify");
    let path = temp.path("token.cbor");
    let signer = signer();
    let issuers = [signer.trusted_issuer()];

    // Valid organization token.
    let valid = signer
        .issue_ui_branding(TokenTarget::Org(org_id()), 900, 1_100)
        .unwrap();
    fs::write(&path, valid.to_cbor()).unwrap();
    let verdict = verify_token_file(&path, &org_context(), &issuers).unwrap();
    assert_eq!(verdict, EntitlementVerdict::Valid(valid.clone()));
    assert_eq!(verdict.state(), EntitlementState::Valid);
    assert_eq!(verdict.reason_code(), None);
    let wrapped = VerifiedEntitlement::new(verdict);
    assert_eq!(wrapped.entitlement_state(), EntitlementState::Valid);

    // Device token also verifies for the same local device.
    let device = signer
        .issue_ui_branding(TokenTarget::Device(device_id()), 900, 1_100)
        .unwrap();
    fs::write(&path, device.to_cbor()).unwrap();
    assert_eq!(
        verify_token_file(&path, &org_context(), &issuers).unwrap(),
        EntitlementVerdict::Valid(device)
    );

    // Expired token (valid signature and target, now > expires).
    let expired = signer
        .issue_ui_branding(TokenTarget::Org(org_id()), 800, 950)
        .unwrap();
    fs::write(&path, expired.to_cbor()).unwrap();
    let verdict = verify_token_file(&path, &org_context(), &issuers).unwrap();
    assert_eq!(verdict, EntitlementVerdict::Expired(expired));
    assert_eq!(verdict.state(), EntitlementState::Expired);
    assert_eq!(
        verdict.reason_code(),
        Some(airhand_module::reason::ReasonCode::EntitlementExpired)
    );
    assert_eq!(
        VerifiedEntitlement::new(verdict).entitlement_state(),
        EntitlementState::Expired
    );

    // Missing, empty and malformed files map to absent.
    let missing = temp.path("missing.cbor");
    assert_eq!(
        verify_token_file(&missing, &org_context(), &issuers).unwrap(),
        EntitlementVerdict::Absent(AbsentReason::NoToken)
    );
    fs::write(&path, []).unwrap();
    assert_eq!(
        verify_token_file(&path, &org_context(), &issuers).unwrap(),
        EntitlementVerdict::Absent(AbsentReason::NoToken)
    );
    fs::write(&path, [0x00, 0x01, 0x02]).unwrap();
    assert_eq!(
        verify_token_file(&path, &org_context(), &issuers).unwrap(),
        EntitlementVerdict::Absent(AbsentReason::InvalidToken)
    );

    // Oversized files are treated as malformed without reading the payload.
    fs::write(&path, vec![0u8; MAX_TOKEN_FILE_BYTES as usize + 1]).unwrap();
    assert_eq!(
        verify_token_file(&path, &org_context(), &issuers).unwrap(),
        EntitlementVerdict::Absent(AbsentReason::InvalidToken)
    );

    // A directory path is an IO error, not a silent absence.
    let error = verify_token_file(&temp.0, &org_context(), &issuers).unwrap_err();
    assert!(matches!(error, TokenFileError::Io(_)));
}

#[test]
fn tampering_target_issuer_and_signature_map_to_absent() {
    let temp = TempDir::new("absent");
    let path = temp.path("token.cbor");
    let signer = signer();
    let other = other_signer();
    let token = signer
        .issue_ui_branding(TokenTarget::Org(org_id()), 900, 1_100)
        .unwrap();

    // Tampered signature.
    let mut bytes = token.to_cbor();
    let last = bytes.len() - 1;
    bytes[last] ^= 0x01;
    fs::write(&path, &bytes).unwrap();
    assert_eq!(
        verify_token_file(&path, &org_context(), &[signer.trusted_issuer()]).unwrap(),
        EntitlementVerdict::Absent(AbsentReason::InvalidSignature)
    );

    // Untrusted issuer key (different key ID).
    fs::write(&path, token.to_cbor()).unwrap();
    assert_eq!(
        verify_token_file(&path, &org_context(), &[other.trusted_issuer()]).unwrap(),
        EntitlementVerdict::Absent(AbsentReason::UnknownIssuer)
    );

    // Trusted issuer entry with a mismatched key ID/public key pair.
    let mismatched = TrustedIssuer::from_parts(signer.key_id(), other.public_key());
    assert_eq!(
        verify_token_file(&path, &org_context(), &[mismatched]).unwrap(),
        EntitlementVerdict::Absent(AbsentReason::IssuerKeyIdMismatch)
    );

    // Target mismatch: another organization, another device, or none.
    let wrong_org = EntitlementVerifyContext::new(
        1_000,
        Some(OrgId::from_bytes([0xcc; 16])),
        Some(device_id()),
    );
    assert_eq!(
        verify_token_file(&path, &wrong_org, &[signer.trusted_issuer()]).unwrap(),
        EntitlementVerdict::Absent(AbsentReason::TargetMismatch)
    );
    let device_token = signer
        .issue_ui_branding(TokenTarget::Device(device_id()), 900, 1_100)
        .unwrap();
    fs::write(&path, device_token.to_cbor()).unwrap();
    let no_device = EntitlementVerifyContext::new(1_000, Some(org_id()), None);
    assert_eq!(
        verify_token_file(&path, &no_device, &[signer.trusted_issuer()]).unwrap(),
        EntitlementVerdict::Absent(AbsentReason::TargetMismatch)
    );

    // A token claiming signer A's issuer ID but signed by signer B's key.
    let draft =
        ProductTokenDraft::ui_branding(TokenTarget::Org(org_id()), 900, 1_100, signer.key_id())
            .unwrap();
    let wrong_signature = other.sign_bytes(&draft.signing_input());
    let forged = draft.finish(wrong_signature);
    fs::write(&path, forged.to_cbor()).unwrap();
    assert_eq!(
        verify_token_file(&path, &org_context(), &[signer.trusted_issuer()]).unwrap(),
        EntitlementVerdict::Absent(AbsentReason::InvalidSignature)
    );

    // Direct core verification with real crypto agrees.
    assert_eq!(
        verify_token(
            &Ed25519Crypto,
            Some(&forged.to_cbor()),
            &org_context(),
            &[signer.trusted_issuer()]
        ),
        EntitlementVerdict::Absent(AbsentReason::InvalidSignature)
    );
}

#[test]
fn not_yet_valid_token_maps_to_absent() {
    let signer = signer();
    let token = signer
        .issue_ui_branding(TokenTarget::Org(org_id()), 1_100, 1_200)
        .unwrap();
    let context = EntitlementVerifyContext::new(1_000, Some(org_id()), Some(device_id()));
    let verdict = verify_token(
        &Ed25519Crypto,
        Some(&token.to_cbor()),
        &context,
        &[signer.trusted_issuer()],
    );
    assert_eq!(
        verdict,
        EntitlementVerdict::Absent(AbsentReason::NotYetValid)
    );
    assert_eq!(verdict.state(), EntitlementState::Absent);
}

#[test]
fn hex_helper_roundtrips() {
    let bytes = [0x00, 0x0f, 0xa5, 0xff];
    let encoded = hex::encode(&bytes);
    assert_eq!(encoded, "000fa5ff");
    assert_eq!(hex::decode(&encoded).unwrap(), bytes);
    assert_eq!(hex::decode_fixed::<4>(&encoded).unwrap(), bytes);
    assert!(hex::decode("0").is_none());
    assert!(hex::decode("zz").is_none());
    assert!(hex::decode_fixed::<3>(&encoded).is_none());
}
