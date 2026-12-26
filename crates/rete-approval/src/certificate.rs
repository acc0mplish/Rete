//! Administrator certificate type and verification (PRD-1 section 6).
//!
//! Wire format: canonical CBOR array
//! `[org ID bstr 16, approver key ID bstr 16, admin public key bstr 32,
//! expires u64, signature bstr 64]`.
//!
//! The organization key signs the canonical array of the first four elements
//! under domain `rete-admin-cert-v1` (legacy `airhand-admin-cert-v1` accepted
//! for one major). The approver key ID is the first 16
//! bytes of SHA-256 of the administrator public key and the certificate scope
//! is the whole organization.

use rete_audit::cbor::{Value, decode_canonical};
use rete_module::identity::{
    IdentityCrypto, KeyId, OrgId, OrgPin, PublicKey, Signature, derive_key_id,
};

use crate::codec::{
    decode_array_shape, encode_value, exact_bytes, signing_input_for_items, unsigned,
    verify_ed25519_with_domains,
};
use crate::error::ApprovalError;
use crate::{ADMIN_CERT_SIGNATURE_DOMAIN, LEGACY_ADMIN_CERT_SIGNATURE_DOMAIN};

/// Unverified administrator certificate decoded from the polling response.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AdminCertificate {
    org_id: OrgId,
    approver_key_id: KeyId,
    admin_public_key: PublicKey,
    expires_at: u64,
    signature: Signature,
}

impl AdminCertificate {
    /// Builds an unverified certificate from its wire fields.
    pub fn new(
        org_id: OrgId,
        approver_key_id: KeyId,
        admin_public_key: PublicKey,
        expires_at: u64,
        signature: Signature,
    ) -> Self {
        Self {
            org_id,
            approver_key_id,
            admin_public_key,
            expires_at,
            signature,
        }
    }

    /// Organization that owns the administrator key.
    pub const fn org_id(&self) -> &OrgId {
        &self.org_id
    }

    /// Approver key ID (SHA-256 of the admin public key, first 16 bytes).
    pub const fn approver_key_id(&self) -> &KeyId {
        &self.approver_key_id
    }

    /// Administrator Ed25519 public key.
    pub const fn admin_public_key(&self) -> &PublicKey {
        &self.admin_public_key
    }

    /// Certificate expiry instant in Unix seconds.
    pub const fn expires_at(&self) -> u64 {
        self.expires_at
    }

    /// Organization signature bytes.
    pub const fn signature(&self) -> &Signature {
        &self.signature
    }

    fn body_values(&self) -> Vec<Value> {
        vec![
            Value::Bytes(self.org_id.as_bytes().to_vec()),
            Value::Bytes(self.approver_key_id.as_bytes().to_vec()),
            Value::Bytes(self.admin_public_key.as_bytes().to_vec()),
            Value::Unsigned(self.expires_at),
        ]
    }

    /// Returns the exact signing input: domain `rete-admin-cert-v1`,
    /// `0x00`, u32 BE length, and the canonical four-element body array.
    pub fn signing_input(&self) -> Result<Vec<u8>, ApprovalError> {
        self.signing_input_with_domain(ADMIN_CERT_SIGNATURE_DOMAIN)
    }

    /// Returns the signing input using an explicit domain string.
    pub fn signing_input_with_domain(&self, domain: &str) -> Result<Vec<u8>, ApprovalError> {
        signing_input_for_items(domain, self.body_values())
    }

    pub(crate) fn to_value(&self) -> Value {
        let mut items = self.body_values();
        items.push(Value::Bytes(self.signature.as_bytes().to_vec()));
        Value::Array(items)
    }

    /// Encodes the full five-element certificate as canonical CBOR.
    pub fn to_cbor(&self) -> Result<Vec<u8>, ApprovalError> {
        encode_value(&self.to_value())
    }

    /// Decodes a certificate from a canonical CBOR value node.
    pub(crate) fn from_value(value: &Value) -> Result<Self, ApprovalError> {
        let items = decode_array_shape(value, 5, "admin certificate must be a 5-element array")?;
        let org_id = OrgId::from_bytes(exact_bytes::<16>(&items[0], "certificate org id")?);
        let approver_key_id =
            KeyId::from_bytes(exact_bytes::<16>(&items[1], "certificate approver key id")?);
        let admin_public_key = PublicKey::from_bytes(exact_bytes::<32>(
            &items[2],
            "certificate admin public key",
        )?);
        let expires_at = unsigned(&items[3], "certificate expiry")?;
        let signature =
            Signature::from_bytes(exact_bytes::<64>(&items[4], "certificate signature")?);
        Ok(Self {
            org_id,
            approver_key_id,
            admin_public_key,
            expires_at,
            signature,
        })
    }

    /// Decodes a certificate from canonical CBOR bytes.
    pub fn from_cbor(bytes: &[u8]) -> Result<Self, ApprovalError> {
        let value = decode_canonical(bytes).map_err(ApprovalError::Cbor)?;
        Self::from_value(&value)
    }

    /// Verifies the certificate under the pinned organization key.
    ///
    /// Checks that the certificate belongs to the pinned organization and the
    /// approval request organization, that `approver_key_id` is derived from
    /// `admin_public_key`, that the organization signature over
    /// `rete-admin-cert-v1` (or the legacy `airhand-admin-cert-v1` domain)
    /// verifies, and that the certificate has not
    /// expired at `now`.
    pub fn verify(
        &self,
        crypto: &impl IdentityCrypto,
        pin: &OrgPin,
        now: u64,
        expected_org_id: OrgId,
    ) -> Result<VerifiedAdminCertificate, ApprovalError> {
        if self.org_id != *pin.org_id() || self.org_id != expected_org_id {
            return Err(ApprovalError::CertificateOrgMismatch);
        }
        let derived_key_id = derive_key_id(crypto, &self.admin_public_key);
        if derived_key_id != self.approver_key_id {
            return Err(ApprovalError::CertificateKeyIdMismatch);
        }
        let signing_input = self.signing_input()?;
        let legacy_input = self.signing_input_with_domain(LEGACY_ADMIN_CERT_SIGNATURE_DOMAIN)?;
        if !verify_ed25519_with_domains(
            crypto,
            pin.public_key(),
            &signing_input,
            &legacy_input,
            &self.signature,
        ) {
            return Err(ApprovalError::InvalidSignature {
                what: "admin certificate",
            });
        }
        if now >= self.expires_at {
            return Err(ApprovalError::CertificateExpired {
                expires_at: self.expires_at,
                now,
            });
        }
        Ok(VerifiedAdminCertificate {
            certificate: self.clone(),
        })
    }
}

/// Administrator certificate verified under the pinned organization key.
///
/// Constructed only by [`AdminCertificate::verify`]; decision verification
/// takes this type so an unverified certificate cannot be used.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct VerifiedAdminCertificate {
    certificate: AdminCertificate,
}

impl VerifiedAdminCertificate {
    /// Underlying verified certificate.
    pub const fn certificate(&self) -> &AdminCertificate {
        &self.certificate
    }

    /// Organization that owns the administrator key.
    pub const fn org_id(&self) -> &OrgId {
        self.certificate.org_id()
    }

    /// Approver key ID (SHA-256 of the admin public key, first 16 bytes).
    pub const fn approver_key_id(&self) -> &KeyId {
        self.certificate.approver_key_id()
    }

    /// Administrator Ed25519 public key.
    pub const fn admin_public_key(&self) -> &PublicKey {
        self.certificate.admin_public_key()
    }

    /// Certificate expiry instant in Unix seconds.
    pub const fn expires_at(&self) -> u64 {
        self.certificate.expires_at()
    }
}
