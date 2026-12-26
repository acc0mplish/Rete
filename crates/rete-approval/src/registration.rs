//! Approval request registration payload (PRD-1 section 6).
//!
//! Wire format: canonical CBOR array
//! `[request_id bstr 16, org ID bstr 16, host key hash bstr 32, session nonce
//! bstr 16, extension_id u16, params raw bstr, params_hash bstr 32, expires
//! u64, signature bstr 64]`.
//!
//! The host device registration key signs the canonical array of the first
//! eight elements under domain `rete-approval-register-v1` (legacy
//! `airhand-approval-register-v1` accepted for one major).

use rete_audit::cbor::{Value, decode_canonical};
use rete_module::identity::{IdentityCrypto, OrgId, PublicKey, Signature};

use crate::codec::{
    bytes_vec, decode_array_shape, encode_value, exact_bytes, request_id_field,
    signing_input_for_items, u16_value, unsigned, verify_ed25519_with_domains,
};
use crate::error::ApprovalError;
use crate::params::{is_terminal_extension_id, validate_params_hash, validate_terminal_params};
use crate::{
    APPROVAL_REGISTER_SIGNATURE_DOMAIN, ApprovalContext, DeviceKeySigner,
    LEGACY_APPROVAL_REGISTER_SIGNATURE_DOMAIN, RequestId,
};

/// Signed approval registration payload sent to the organization endpoint.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RegistrationPayload {
    request_id: RequestId,
    org_id: OrgId,
    host_key_hash: [u8; 32],
    session_nonce: [u8; 16],
    extension_id: u16,
    params_raw: Vec<u8>,
    params_hash: [u8; 32],
    expires_at: u64,
    signature: Signature,
}

impl RegistrationPayload {
    /// Builds and signs a registration payload for `context`.
    pub fn sign(
        context: &ApprovalContext,
        signer: &impl DeviceKeySigner,
        crypto: &impl IdentityCrypto,
    ) -> Result<Self, ApprovalError> {
        context.validate(crypto)?;
        let mut payload = Self {
            request_id: context.request_id,
            org_id: context.org_id,
            host_key_hash: context.host_key_hash,
            session_nonce: context.session_nonce,
            extension_id: context.extension_id,
            params_raw: context.params.clone(),
            params_hash: context.params_hash,
            expires_at: context.expires_at,
            signature: Signature::from_bytes([0u8; 64]),
        };
        let signing_input = payload.signing_input()?;
        payload.signature = signer.sign(&signing_input)?;
        Ok(payload)
    }

    /// Request identifier assigned by the host.
    pub const fn request_id(&self) -> RequestId {
        self.request_id
    }

    /// Organization identifier.
    pub const fn org_id(&self) -> &OrgId {
        &self.org_id
    }

    /// Host device registration key hash (SHA-256, 32 bytes).
    pub const fn host_key_hash(&self) -> &[u8; 32] {
        &self.host_key_hash
    }

    /// Host-generated session nonce.
    pub const fn session_nonce(&self) -> &[u8; 16] {
        &self.session_nonce
    }

    /// Module extension ID.
    pub const fn extension_id(&self) -> u16 {
        self.extension_id
    }

    /// Raw canonical parameter map bytes.
    pub fn params_raw(&self) -> &[u8] {
        &self.params_raw
    }

    /// SHA-256 of the parameter bytes.
    pub const fn params_hash(&self) -> &[u8; 32] {
        &self.params_hash
    }

    /// Grant expiry instant in Unix seconds.
    pub const fn expires_at(&self) -> u64 {
        self.expires_at
    }

    /// Host registration signature bytes.
    pub const fn signature(&self) -> &Signature {
        &self.signature
    }

    fn body_values(&self) -> Vec<Value> {
        vec![
            Value::Bytes(self.request_id.as_bytes().to_vec()),
            Value::Bytes(self.org_id.as_bytes().to_vec()),
            Value::Bytes(self.host_key_hash.to_vec()),
            Value::Bytes(self.session_nonce.to_vec()),
            Value::Unsigned(u64::from(self.extension_id)),
            Value::Bytes(self.params_raw.clone()),
            Value::Bytes(self.params_hash.to_vec()),
            Value::Unsigned(self.expires_at),
        ]
    }

    /// Returns the exact signing input: domain
    /// `rete-approval-register-v1`, `0x00`, u32 BE length, and the canonical
    /// eight-element body array.
    pub fn signing_input(&self) -> Result<Vec<u8>, ApprovalError> {
        self.signing_input_with_domain(APPROVAL_REGISTER_SIGNATURE_DOMAIN)
    }

    /// Returns the signing input using an explicit domain string.
    pub fn signing_input_with_domain(&self, domain: &str) -> Result<Vec<u8>, ApprovalError> {
        signing_input_for_items(domain, self.body_values())
    }

    fn to_value(&self) -> Value {
        let mut items = self.body_values();
        items.push(Value::Bytes(self.signature.as_bytes().to_vec()));
        Value::Array(items)
    }

    /// Encodes the full nine-element payload as canonical CBOR.
    pub fn to_cbor(&self) -> Result<Vec<u8>, ApprovalError> {
        encode_value(&self.to_value())
    }

    /// Decodes a registration payload from canonical CBOR bytes.
    pub fn from_cbor(bytes: &[u8]) -> Result<Self, ApprovalError> {
        let value = decode_canonical(bytes).map_err(ApprovalError::Cbor)?;
        let items =
            decode_array_shape(&value, 9, "registration payload must be a 9-element array")?;
        let request_id = request_id_field(&items[0], "registration request id")?;
        let org_id = OrgId::from_bytes(exact_bytes::<16>(&items[1], "registration org id")?);
        let host_key_hash = exact_bytes::<32>(&items[2], "registration host key hash")?;
        let session_nonce = exact_bytes::<16>(&items[3], "registration session nonce")?;
        let extension_id = u16_value(&items[4], "registration extension id")?;
        let params_raw = bytes_vec(&items[5], "registration params")?;
        let params_hash = exact_bytes::<32>(&items[6], "registration params hash")?;
        let expires_at = unsigned(&items[7], "registration expiry")?;
        let signature =
            Signature::from_bytes(exact_bytes::<64>(&items[8], "registration signature")?);
        Ok(Self {
            request_id,
            org_id,
            host_key_hash,
            session_nonce,
            extension_id,
            params_raw,
            params_hash,
            expires_at,
            signature,
        })
    }

    /// Verifies a registration payload the way the fixture/server side will:
    /// organization matches `expected_org_id`, host key hash matches
    /// `host_registration_public_key`, parameters are canonical, match
    /// `params_hash` and satisfy the terminal schema when `extension_id` is
    /// the terminal module, the request is not expired, and the device
    /// registration signature over the first eight elements verifies.
    pub fn verify_for_server(
        &self,
        crypto: &impl IdentityCrypto,
        host_registration_public_key: &PublicKey,
        expected_org_id: OrgId,
        now: u64,
    ) -> Result<(), ApprovalError> {
        if self.org_id != expected_org_id {
            return Err(ApprovalError::RegistrationOrgMismatch);
        }
        let derived_hash = crypto.sha256(host_registration_public_key.as_bytes());
        if derived_hash != self.host_key_hash {
            return Err(ApprovalError::Field {
                field: "registration host key hash",
                reason: "does not match the host registration public key",
            });
        }
        validate_params_hash(crypto, &self.params_raw, &self.params_hash)?;
        if is_terminal_extension_id(self.extension_id) {
            validate_terminal_params(&self.params_raw)?;
        }
        if now >= self.expires_at {
            return Err(ApprovalError::RequestExpired {
                expires_at: self.expires_at,
                now,
            });
        }
        let signing_input = self.signing_input()?;
        let legacy_input =
            self.signing_input_with_domain(LEGACY_APPROVAL_REGISTER_SIGNATURE_DOMAIN)?;
        if !verify_ed25519_with_domains(
            crypto,
            host_registration_public_key,
            &signing_input,
            &legacy_input,
            &self.signature,
        ) {
            return Err(ApprovalError::InvalidSignature {
                what: "registration payload",
            });
        }
        Ok(())
    }
}
