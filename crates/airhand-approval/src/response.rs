//! Polling response wire type (PRD-1 section 6).
//!
//! Wire format: canonical CBOR array
//! `[decision signature or null, admin certificate, revocation list]`. The
//! certificate and revocation list are carried on every poll, before a decision
//! exists; an unregistered request ID receives a null decision.

use airhand_audit::cbor::{Value, decode_canonical};

use crate::certificate::AdminCertificate;
use crate::codec::{decode_array_shape, encode_value};
use crate::decision::ApprovalDecisionSignature;
use crate::error::ApprovalError;
use crate::revocation::AdminRevocationList;

/// Polling response returned by the organization endpoint.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PollingResponse {
    decision: Option<ApprovalDecisionSignature>,
    certificate: AdminCertificate,
    revocation: AdminRevocationList,
}

impl PollingResponse {
    /// Builds a polling response from its three fields.
    pub fn new(
        decision: Option<ApprovalDecisionSignature>,
        certificate: AdminCertificate,
        revocation: AdminRevocationList,
    ) -> Self {
        Self {
            decision,
            certificate,
            revocation,
        }
    }

    /// Decision signature, or `None` while the request is still pending or
    /// unknown to the server.
    pub const fn decision(&self) -> Option<&ApprovalDecisionSignature> {
        self.decision.as_ref()
    }

    /// Administrator certificate carried by this response.
    pub const fn certificate(&self) -> &AdminCertificate {
        &self.certificate
    }

    /// Revocation list carried by this response.
    pub const fn revocation(&self) -> &AdminRevocationList {
        &self.revocation
    }

    /// Consumes the response into its three parts.
    pub fn into_parts(
        self,
    ) -> (
        Option<ApprovalDecisionSignature>,
        AdminCertificate,
        AdminRevocationList,
    ) {
        (self.decision, self.certificate, self.revocation)
    }

    /// Encodes the full three-element response as canonical CBOR.
    pub fn to_cbor(&self) -> Result<Vec<u8>, ApprovalError> {
        let decision = match &self.decision {
            Some(decision) => decision.to_value(),
            None => Value::Null,
        };
        encode_value(&Value::Array(vec![
            decision,
            self.certificate.to_value(),
            self.revocation.to_value(),
        ]))
    }

    /// Decodes a polling response from canonical CBOR bytes.
    pub fn from_cbor(bytes: &[u8]) -> Result<Self, ApprovalError> {
        let value = decode_canonical(bytes).map_err(ApprovalError::Cbor)?;
        let items = decode_array_shape(&value, 3, "polling response must be a 3-element array")?;
        let decision = match &items[0] {
            Value::Null => None,
            value => Some(ApprovalDecisionSignature::from_value(value)?),
        };
        let certificate = AdminCertificate::from_value(&items[1])?;
        let revocation = AdminRevocationList::from_value(&items[2])?;
        Ok(Self {
            decision,
            certificate,
            revocation,
        })
    }
}
