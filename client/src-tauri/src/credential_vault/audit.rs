use serde::Serialize;

use super::reference::{ConsumerId, Provider, VaultReference};

/// Secret-free outcome recorded for one vault request.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "outcome", rename_all = "snake_case")]
pub enum VaultAuditOutcome {
    /// A fresh ephemeral credential was issued at `generation`.
    Granted { generation: u64 },
    /// The request was refused with a stable reason code.
    Refused { reason: &'static str },
}

/// Secret-free audit record for one vault request.
///
/// Only provider/consumer/reference identifiers, rotation generation and a
/// closed refusal code are present. No credential bytes are stored.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultAuditRecord {
    pub provider: Provider,
    pub reference: VaultReference,
    pub consumer: ConsumerId,
    pub outcome: VaultAuditOutcome,
}

impl VaultAuditRecord {
    /// Renders the audit metadata for a log line without credential bytes.
    pub fn log_line(&self) -> String {
        match self.outcome {
            VaultAuditOutcome::Granted { generation } => format!(
                "credential_vault provider={} reference={} consumer={} granted generation={generation}",
                self.provider.as_str(),
                self.reference,
                self.consumer.as_str()
            ),
            VaultAuditOutcome::Refused { reason } => format!(
                "credential_vault provider={} reference={} consumer={} refused reason={reason}",
                self.provider.as_str(),
                self.reference,
                self.consumer.as_str()
            ),
        }
    }
}
