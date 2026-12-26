//! Approval decision values, decision signature wire type and verification
//! (PRD-1 section 6).
//!
//! The wire decision signature is the canonical three-element array
//! `[decision u8 (1=approve, 2=deny), approver key ID bstr 16, signature bstr
//! 64]`. The signed array is the nine-element array
//! `[decision, approver key ID, org ID, request ID, host key hash, session
//! nonce, extension ID, params hash, expires]` under domain
//! `rete-approval-v1` (legacy `airhand-approval-v1` accepted for one major);
//! every field is compared with the host's own request
//! values, so a signature over any differing field fails verification.

use rete_module::identity::{IdentityCrypto, KeyId, OrgId, PublicKey, Signature};

use crate::codec::{
    decode_array_shape, encode_value, exact_bytes, signing_input_for_items, unsigned,
    verify_ed25519_with_domains,
};
use crate::error::ApprovalError;
use crate::{
    APPROVAL_SIGNATURE_DOMAIN, ApprovalContext, LEGACY_APPROVAL_SIGNATURE_DOMAIN, RequestId,
    VerifiedAdminCertificate,
};

/// Signed decision value.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
#[repr(u8)]
pub enum DecisionValue {
    /// Wire value 1: approve the request.
    Approve = 1,
    /// Wire value 2: deny the request.
    Deny = 2,
}

impl DecisionValue {
    /// Returns the wire byte.
    pub const fn as_u8(self) -> u8 {
        self as u8
    }

    /// Decodes a wire byte; values other than 1 and 2 are invalid.
    pub const fn from_u8(value: u8) -> Option<Self> {
        match value {
            1 => Some(Self::Approve),
            2 => Some(Self::Deny),
            _ => None,
        }
    }
}

impl core::fmt::Display for DecisionValue {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        match self {
            Self::Approve => f.write_str("approve"),
            Self::Deny => f.write_str("deny"),
        }
    }
}

/// Wire decision signature carried by a polling response.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ApprovalDecisionSignature {
    decision: DecisionValue,
    approver_key_id: KeyId,
    signature: Signature,
}

impl ApprovalDecisionSignature {
    /// Builds an unverified decision signature from its wire fields.
    pub fn new(decision: DecisionValue, approver_key_id: KeyId, signature: Signature) -> Self {
        Self {
            decision,
            approver_key_id,
            signature,
        }
    }

    /// Decision value (approve or deny).
    pub const fn decision(&self) -> DecisionValue {
        self.decision
    }

    /// Approver key ID carried by the decision.
    pub const fn approver_key_id(&self) -> &KeyId {
        &self.approver_key_id
    }

    /// Ed25519 signature bytes.
    pub const fn signature(&self) -> &Signature {
        &self.signature
    }

    fn signed_body_items(&self, context: &ApprovalContext) -> Vec<rete_audit::cbor::Value> {
        use rete_audit::cbor::Value;
        vec![
            Value::Unsigned(u64::from(self.decision.as_u8())),
            Value::Bytes(self.approver_key_id.as_bytes().to_vec()),
            Value::Bytes(context.org_id.as_bytes().to_vec()),
            Value::Bytes(context.request_id.as_bytes().to_vec()),
            Value::Bytes(context.host_key_hash.to_vec()),
            Value::Bytes(context.session_nonce.to_vec()),
            Value::Unsigned(u64::from(context.extension_id)),
            Value::Bytes(context.params_hash.to_vec()),
            Value::Unsigned(context.expires_at),
        ]
    }

    /// Returns the exact signing input over the nine frozen fields using the
    /// host's own request values for every non-carried field.
    pub fn signing_input(&self, context: &ApprovalContext) -> Result<Vec<u8>, ApprovalError> {
        self.signing_input_with_domain(APPROVAL_SIGNATURE_DOMAIN, context)
    }

    /// Returns the signing input over `context` using an explicit domain string.
    pub fn signing_input_with_domain(
        &self,
        domain: &str,
        context: &ApprovalContext,
    ) -> Result<Vec<u8>, ApprovalError> {
        signing_input_for_items(domain, self.signed_body_items(context))
    }

    pub(crate) fn to_value(&self) -> rete_audit::cbor::Value {
        use rete_audit::cbor::Value;
        Value::Array(vec![
            Value::Unsigned(u64::from(self.decision.as_u8())),
            Value::Bytes(self.approver_key_id.as_bytes().to_vec()),
            Value::Bytes(self.signature.as_bytes().to_vec()),
        ])
    }

    /// Encodes the three-element wire signature as canonical CBOR.
    pub fn to_cbor(&self) -> Result<Vec<u8>, ApprovalError> {
        encode_value(&self.to_value())
    }

    /// Decodes a decision signature from a canonical CBOR value node.
    pub(crate) fn from_value(value: &rete_audit::cbor::Value) -> Result<Self, ApprovalError> {
        let items = decode_array_shape(value, 3, "approval decision must be a 3-element array")?;
        let raw_decision = unsigned(&items[0], "decision value")?;
        let decision_byte = u8::try_from(raw_decision).unwrap_or(0);
        let decision = DecisionValue::from_u8(decision_byte)
            .ok_or(ApprovalError::InvalidDecisionValue(raw_decision))?;
        let approver_key_id =
            KeyId::from_bytes(exact_bytes::<16>(&items[1], "decision approver key id")?);
        let signature = Signature::from_bytes(exact_bytes::<64>(&items[2], "decision signature")?);
        Ok(Self {
            decision,
            approver_key_id,
            signature,
        })
    }

    /// Decodes a three-element decision signature from canonical CBOR bytes.
    pub fn from_cbor(bytes: &[u8]) -> Result<Self, ApprovalError> {
        let value = rete_audit::cbor::decode_canonical(bytes).map_err(ApprovalError::Cbor)?;
        Self::from_value(&value)
    }

    /// Verifies the decision signature with the administrator public key from
    /// a verified certificate and every field from the host `context`.
    pub fn verify(
        &self,
        context: &ApprovalContext,
        certificate: &VerifiedAdminCertificate,
        crypto: &impl IdentityCrypto,
    ) -> Result<VerifiedApproval, ApprovalError> {
        context.validate(crypto)?;
        let expected_key_id = *certificate.approver_key_id();
        if self.approver_key_id != expected_key_id {
            return Err(ApprovalError::ApproverKeyMismatch {
                expected: expected_key_id,
                actual: self.approver_key_id,
            });
        }
        let signing_input = self.signing_input(context)?;
        let legacy_input =
            self.signing_input_with_domain(LEGACY_APPROVAL_SIGNATURE_DOMAIN, context)?;
        if !verify_ed25519_with_domains(
            crypto,
            certificate.admin_public_key(),
            &signing_input,
            &legacy_input,
            &self.signature,
        ) {
            return Err(ApprovalError::InvalidSignature {
                what: "approval decision",
            });
        }
        Ok(VerifiedApproval {
            decision: self.decision,
            approver_key_id: self.approver_key_id,
            org_id: context.org_id,
            request_id: context.request_id,
            host_key_hash: context.host_key_hash,
            session_nonce: context.session_nonce,
            extension_id: context.extension_id,
            params_hash: context.params_hash,
            expires_at: context.expires_at,
            admin_public_key: *certificate.admin_public_key(),
        })
    }
}

/// Approval decision verified against the certificate and host request.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct VerifiedApproval {
    decision: DecisionValue,
    approver_key_id: KeyId,
    org_id: OrgId,
    request_id: RequestId,
    host_key_hash: [u8; 32],
    session_nonce: [u8; 16],
    extension_id: u16,
    params_hash: [u8; 32],
    expires_at: u64,
    admin_public_key: PublicKey,
}

impl VerifiedApproval {
    /// Verified decision (approve or deny).
    pub const fn decision(&self) -> DecisionValue {
        self.decision
    }

    /// Approver key ID carried by the verified decision.
    pub const fn approver_key_id(&self) -> &KeyId {
        &self.approver_key_id
    }

    /// Organization matched against the request and certificate.
    pub const fn org_id(&self) -> &OrgId {
        &self.org_id
    }

    /// Request identifier matched against the host request.
    pub const fn request_id(&self) -> RequestId {
        self.request_id
    }

    /// Host device registration key hash matched against the request.
    pub const fn host_key_hash(&self) -> &[u8; 32] {
        &self.host_key_hash
    }

    /// Session nonce matched against the request.
    pub const fn session_nonce(&self) -> &[u8; 16] {
        &self.session_nonce
    }

    /// Module extension ID matched against the request.
    pub const fn extension_id(&self) -> u16 {
        self.extension_id
    }

    /// Parameter hash matched against the request.
    pub const fn params_hash(&self) -> &[u8; 32] {
        &self.params_hash
    }

    /// Expiry matched against the request.
    pub const fn expires_at(&self) -> u64 {
        self.expires_at
    }

    /// Administrator public key that verified the decision.
    pub const fn admin_public_key(&self) -> &PublicKey {
        &self.admin_public_key
    }
}
