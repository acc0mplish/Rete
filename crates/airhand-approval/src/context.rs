//! Host-side approval request context.
//!
//! The context holds every field bound into the frozen registration payload
//! and approval decision signature, plus the two local fields used only by the
//! audit grant ledger (`module` and `peer_key_hash`). Those two fields are not
//! sent to the organization server.
//!
//! Context construction and validation enforce the frozen terminal parameter
//! schema automatically when the module name is `terminal` or the extension
//! ID is the terminal module's frozen ID.

use airhand_module::identity::{IdentityCrypto, OrgId, PublicKey};
use airhand_module::pending::RequestId;

use crate::error::ApprovalError;
use crate::params::{
    compute_params_hash, validate_params_hash, validate_terminal_schema_if_needed,
};

/// Approval request fields for registration, polling and grant consumption.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ApprovalContext {
    /// Session-unique 128-bit request identifier assigned by the host.
    pub request_id: RequestId,
    /// Organization that owns the approval channel.
    pub org_id: OrgId,
    /// SHA-256 of the host device registration public key (32 bytes).
    pub host_key_hash: [u8; 32],
    /// Host-generated 128-bit session nonce (the session ID in the signature).
    pub session_nonce: [u8; 16],
    /// Module `extension_id` bound to the request.
    pub extension_id: u16,
    /// Raw canonical CBOR parameter map bytes.
    pub params: Vec<u8>,
    /// SHA-256 of `params`.
    pub params_hash: [u8; 32],
    /// Grant expiry instant in Unix seconds.
    pub expires_at: u64,
    /// Module name bound into the local grant ledger record (not on the wire).
    pub module: String,
    /// Peer key hash bound into the local grant ledger record (not on the wire).
    pub peer_key_hash: [u8; 32],
}

impl ApprovalContext {
    /// Creates a context from the host registration public key and raw
    /// parameters, deriving `host_key_hash` and `params_hash`.
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        crypto: &impl IdentityCrypto,
        request_id: RequestId,
        org_id: OrgId,
        host_registration_public_key: &PublicKey,
        session_nonce: [u8; 16],
        extension_id: u16,
        params: Vec<u8>,
        expires_at: u64,
        module: impl Into<String>,
        peer_key_hash: [u8; 32],
    ) -> Result<Self, ApprovalError> {
        if request_id.is_zero() {
            return Err(ApprovalError::ZeroRequestId);
        }
        let module = module.into();
        let params_hash = compute_params_hash(crypto, &params)?;
        validate_terminal_schema_if_needed(&module, extension_id, &params)?;
        let host_key_hash = crypto.sha256(host_registration_public_key.as_bytes());
        Ok(Self {
            request_id,
            org_id,
            host_key_hash,
            session_nonce,
            extension_id,
            params,
            params_hash,
            expires_at,
            module,
            peer_key_hash,
        })
    }

    /// Validates the non-zero request ID, the canonical parameter bytes
    /// against the stored `params_hash`, and the frozen terminal parameter
    /// schema whenever the module name or extension ID identifies `terminal`.
    pub fn validate(&self, crypto: &impl IdentityCrypto) -> Result<(), ApprovalError> {
        if self.request_id.is_zero() {
            return Err(ApprovalError::ZeroRequestId);
        }
        validate_params_hash(crypto, &self.params, &self.params_hash)?;
        validate_terminal_schema_if_needed(&self.module, self.extension_id, &self.params)?;
        Ok(())
    }
}
